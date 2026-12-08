import express from "express"
import mongoose from "mongoose"
import protect from "../middleware/auth.js"
import Review from "../models/Review.js"
import Order from "../models/Order.js"
import User from "../models/User.js"
import Rider from "../models/Rider.js"
import Delivery from "../models/Delivery.js"
import { validateReview, nextAggregate, withinWindow, REVIEW_TAGS } from "../services/reviewRules.js"
import { notify } from "../services/notify.js"

const router = express.Router()
const isId = v => mongoose.isValidObjectId(v)
const firstName = n => String(n || "A buyer").trim().split(/\s+/)[0]
const COMPLETED = { paymentStatus: { $in: ["release_pending", "released"] }, fulfillmentStatus: "completed", cancelled: { $ne: true } }

// The rider (if any) who completed this order's delivery.
async function riderFor(orderId) {
  const d = await Delivery.findOne({ order: orderId, status: "completed", rider: { $ne: null } }).select("rider").populate("rider", "name").lean()
  return d?.rider ? { id: String(d.rider._id), name: d.rider.name } : null
}

// Orders the signed-in buyer can still rate (last 30 days, completed, something left to rate).
router.get("/pending", protect, async (req, res) => {
  try {
    const since = new Date(Date.now() - 30 * 86400000)
    const orders = await Order.find({ buyer: req.user.id, ...COMPLETED, updatedAt: { $gte: since } })
      .sort({ updatedAt: -1 }).limit(20).select("seller listing environment updatedAt").populate("listing", "title image").populate("seller", "name").lean()
    if (!orders.length) return res.json({ orders: [], tags: REVIEW_TAGS })
    const done = await Review.find({ order: { $in: orders.map(o => o._id) }, reviewer: req.user.id }).select("order subjectType").lean()
    const doneSet = new Set(done.map(r => `${r.order}:${r.subjectType}`))
    const out = []
    for (const o of orders) {
      const rider = await riderFor(o._id)
      const sellerDone = doneSet.has(`${o._id}:seller`) || String(o.seller?._id) === String(req.user.id)
      const riderDone = !rider || doneSet.has(`${o._id}:rider`)
      if (sellerDone && riderDone) continue
      out.push({
        orderId: String(o._id), itemTitle: o.listing?.title || "Your order", itemImage: o.listing?.image || "", environment: o.environment, completedAt: o.updatedAt,
        seller: sellerDone ? null : { id: String(o.seller._id), name: o.seller.name }, rider: riderDone ? null : rider,
      })
    }
    res.json({ orders: out, tags: REVIEW_TAGS })
  } catch (err) { console.error("Pending reviews error", err); res.status(500).json({ message: "Unable to load your orders to rate." }) }
})

// Rate the seller or the rider of one of your completed orders.
router.post("/", protect, async (req, res) => {
  try {
    if (!isId(req.body?.orderId)) return res.status(400).json({ message: "Choose the order you are rating." })
    const checked = validateReview(req.body)
    if (!checked.ok) return res.status(400).json({ message: checked.message })
    const { target, rating, comment, tags } = checked.value

    const order = await Order.findOne({ _id: req.body.orderId, buyer: req.user.id }).select("seller buyer paymentStatus fulfillmentStatus cancelled environment updatedAt")
    if (!order) return res.status(404).json({ message: "We couldn't find that order on your account." })
    if (!(["release_pending", "released"].includes(order.paymentStatus) && order.fulfillmentStatus === "completed") || order.cancelled) return res.status(409).json({ message: "You can rate an order once delivery is confirmed." })
    if (!withinWindow(order.updatedAt)) return res.status(409).json({ message: "Ratings close 30 days after delivery." })

    let subjectId
    if (target === "seller") {
      if (String(order.seller) === String(req.user.id)) return res.status(409).json({ message: "You can't rate yourself." })
      subjectId = order.seller
    } else {
      const rider = await riderFor(order._id)
      if (!rider) return res.status(409).json({ message: "A rider didn't deliver this order." })
      subjectId = rider.id
    }

    let review
    try { review = await Review.create({ order: order._id, reviewer: req.user.id, subjectType: target, subject: subjectId, rating, comment, tags, environment: order.environment === "testing" ? "testing" : "live" }) }
    catch (err) { if (err.code === 11000) return res.status(409).json({ message: "You already rated this order." }); throw err }

    // Only real (live) reviews move a public reputation.
    if (review.environment === "live") {
      if (target === "seller") {
        const u = await User.findById(subjectId).select("sellerRating sellerReviewCount")
        if (u) { const a = nextAggregate(u.sellerRating, u.sellerReviewCount, rating); await User.updateOne({ _id: u._id }, { $set: { sellerRating: a.average, sellerReviewCount: a.count } }) }
      } else {
        const r = await Rider.findById(subjectId).select("rating ratingCount")
        if (r) { const a = nextAggregate(r.rating, r.ratingCount, rating); await Rider.updateOne({ _id: r._id }, { $set: { rating: a.average, ratingCount: a.count } }) }
      }
    }
    const buyer = await User.findById(req.user.id).select("name").lean()
    notify(req.app, { recipient: subjectId, recipientModel: target === "rider" ? "Rider" : "User", type: "review_received", title: `New ${rating}-star review`,
      message: `${firstName(buyer?.name)} rated you ${"★".repeat(rating)}${"☆".repeat(5 - rating)}${comment ? `: “${comment.slice(0, 90)}${comment.length > 90 ? "…" : ""}”` : "."}`,
      orderId: order._id, data: { orderId: String(order._id), rating }, dedupeKey: `review_received:${review._id}` })
    res.status(201).json({ saved: true, message: "Thanks, your rating helps everyone buy and sell with confidence." })
  } catch (err) { console.error("Create review error", err); res.status(500).json({ message: "We couldn't save your rating. Please try again." }) }
})

// Public: what buyers say about a seller. First names only; Testing Mode reviews are labelled and not counted.
router.get("/seller/:sellerId", async (req, res) => {
  try {
    if (!isId(req.params.sellerId)) return res.status(400).json({ message: "Invalid seller." })
    const [seller, reviews] = await Promise.all([
      User.findById(req.params.sellerId).select("sellerRating sellerReviewCount").lean(),
      Review.find({ subjectType: "seller", subject: req.params.sellerId }).sort({ createdAt: -1 }).limit(20).select("rating comment tags environment createdAt reviewer").populate("reviewer", "name").lean(),
    ])
    res.json({
      average: seller?.sellerRating || 0, count: seller?.sellerReviewCount || 0,
      reviews: reviews.map(r => ({ rating: r.rating, comment: r.comment, tags: r.tags, test: r.environment === "testing", reviewer: firstName(r.reviewer?.name), createdAt: r.createdAt })),
    })
  } catch (err) { console.error("Seller reviews error", err); res.status(500).json({ message: "Unable to load reviews." }) }
})

export default router
