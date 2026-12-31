import { assertRentalSettlementReady } from "../services/rentalSettlementGuard.js"
import { checkGroup } from "../lib/reconciliationChecks.mjs"
import express from "express"
import jwt from "jsonwebtoken"
import Delivery from "../models/Delivery.js"
import Rider from "../models/Rider.js"
import groupRiderFunding from "./groupRiderFunding.js"
import mongoose from "mongoose"
import crypto from "crypto"
import protect from "../middleware/auth.js"
import { requireAdminAuth, requirePermission, logAction } from "../middleware/adminAuth.js"
import CheckoutGroup from "../models/CheckoutGroup.js"
import Order from "../models/Order.js"
import GroupFulfillment from "../models/GroupFulfillment.js"
import GroupTransfer from "../models/GroupTransfer.js"
import RiderFundingChoice from "../models/RiderFundingChoice.js"
import GroupAuditEvent from "../models/GroupAuditEvent.js"
import Payment from "../models/Payment.js"
import { getEnvironmentMode } from "../models/Environment.js"
import { notifyDeliveryCode, notifyDeliveryConfirmed, notifyRiderLeft } from "../services/orderEvents.js"
import { autoSettleOrder } from "../services/autoSettlement.js"
const router = express.Router()
router.use("/rider-funding", groupRiderFunding)
const error = (message, status = 409) => Object.assign(new Error(message), { status })
const digest = value => crypto.createHash("sha256").update(value).digest("hex")
const money = n => Math.round(Number(n) * 100)
const isId = id => mongoose.isValidObjectId(id) && /^[a-f\d]{24}$/i.test(String(id))
const validEvidence = ({ externalReference, network, recipient, notes = "" }) =>
  typeof externalReference === "string" && /^[A-Za-z0-9_-]{6,120}$/.test(externalReference.trim()) &&
  typeof network === "string" && /^[A-Za-z0-9_-]{2,32}$/.test(network.trim()) &&
  typeof recipient === "string" && /^[+0-9]{8,18}$/.test(recipient.trim()) &&
  typeof notes === "string" && notes.length <= 2000
const claim = (req, group) => {
  const token = req.headers["x-checkout-token"]
  return typeof token === "string" && /^[0-9a-f]{64}$/.test(token) &&
    typeof group.claimTokenHash === "string" &&
    crypto.timingSafeEqual(Buffer.from(digest(token), "hex"), Buffer.from(group.claimTokenHash, "hex"))
}
// Delivery codes work in BOTH modes. A checkout is only ever confirmed in the mode it was created in,
// and Testing Mode orders must carry a simulated payment (live orders must not).
async function deliveryModeFor(group) {
  const mode = await getEnvironmentMode()
  return group && group.environment === mode && ["testing", "live"].includes(mode) ? mode : null
}
const orderModeFilter = mode => mode === "testing"
  ? { environment: "testing", isSimulatedPayment: true }
  : { environment: "live", isSimulatedPayment: { $ne: true } }

async function latestCountedPurchaseAt(listingId, session) {
  const latest = await Order.findOne({
    listing: listingId,
    type: "product",
    environment: "live",
    isSimulatedPayment: { $ne: true },
    fulfillmentStatus: "completed",
    discoveryPurchaseCountedAt: { $ne: null },
    discoveryPurchaseReversedAt: null,
  }).sort({ completedAt: -1 }).select("completedAt").session(session).lean()
  return latest?.completedAt || null
}

async function runTransaction(res, callback) {
  const session = await mongoose.startSession()
  try {
    let result
    await session.withTransaction(async () => { result = await callback(session) })
    // Post-commit side effects (notifications, automatic payout). They never block or fail the response.
    if (typeof res.locals?.after === "function") { try { res.locals.after(result) } catch (err) { console.error("after hook failed:", err.message) } }
    return res.json(result)
  } catch (e) {
    console.error("Group lifecycle operation failed:", e)
    return res.status(e.code === 11000 ? 409 : e.status || 500).json({ message: e.code === 11000 ? "This transfer or fulfillment record already exists." : e.status ? e.message : "Operation failed; check reconciliation before retrying." })
  } finally { await session.endSession() }
}
// Seller can view only their own grouped orders. Buyer claim tokens are never returned.
router.get("/seller/orders", protect, async (req,res)=>{
  try {
    const orders=await Order.find({
      seller:req.user.id,
      paymentStatus:{$in:["escrow_held","release_pending","released"]}
    }).select("_id seller listing amount sellerAmount paymentStatus fulfillmentStatus environment createdAt payerName payerPhone location landmark extraInfo deliveryMethod").populate("listing","title image images").sort({createdAt:-1}).limit(200).lean()
    if(!orders.length)return res.json({orders:[]})
    const groups=await CheckoutGroup.find({orderIds:{$in:orders.map(o=>o._id)}}).select("_id orderIds status environment").lean()
    const groupByOrder=new Map()
    for(const group of groups)for(const id of group.orderIds)if(!groupByOrder.has(String(id)))groupByOrder.set(String(id),group)
    const ids=orders.map(o=>o._id)
    const [fundings,deliveries]=await Promise.all([
      RiderFundingChoice.find({order:{$in:ids}}).select("order status quotedFee").lean(),
      Delivery.find({order:{$in:ids},status:{$ne:"cancelled"}}).sort({createdAt:-1}).select("order status deliveryFee rider pickedUpAt sellerIdentityVerifiedAt").populate("rider","name vehicle photoUrl phone").lean(),
    ])
    const fundingByOrder=new Map(fundings.map(f=>[String(f.order),f]))
    const deliveryByOrder=new Map();for(const d of deliveries)if(!deliveryByOrder.has(String(d.order)))deliveryByOrder.set(String(d.order),d)
    const results=orders.filter(o=>groupByOrder.has(String(o._id))).map(o=>{
      const f=fundingByOrder.get(String(o._id)),d=deliveryByOrder.get(String(o._id))
      return {
        orderId:String(o._id),checkoutId:groupByOrder.get(String(o._id))._id,
        listingId:String(o.listing?._id||o.listing),itemTitle:o.listing?.title||"Item",itemImage:o.listing?.image||o.listing?.images?.[0]||"",
        amount:o.amount,sellerAmount:o.sellerAmount,
        paymentStatus:o.paymentStatus,fulfillmentStatus:o.fulfillmentStatus,
        groupStatus:groupByOrder.get(String(o._id)).status,environment:o.environment,
        createdAt:o.createdAt,deliveryMethod:o.deliveryMethod,
        buyerName:o.payerName||"Buyer",buyerPhone:o.payerPhone||"",location:o.location||"",landmark:o.landmark||"",buyerNote:o.extraInfo||"",
        riderFunding:f?{status:f.status,quotedFee:f.quotedFee}:null,
        delivery:d?{id:String(d._id),status:d.status,fee:d.deliveryFee,identityVerified:Boolean(d.sellerIdentityVerifiedAt),rider:d.rider?{name:d.rider.name,vehicle:d.rider.vehicle,phone:d.rider.phone||"",photoUrl:d.rider.photoUrl||""}:null}:null,
      }
    })
    return res.json({orders:results})
  }catch(e){console.error("Seller grouped orders error",e);return res.status(500).json({message:"Unable to load grouped sales."})}
})

// Read-only checkout state for the buyer holding the checkout claim token.
router.get("/:checkoutId/orders", async (req, res) => {
  try {
    const group = await CheckoutGroup.findById(req.params.checkoutId).select("+claimTokenHash")
    if (!group || !claim(req, group)) return res.status(403).json({ message: "Not authorized." })
    const orders = await Order.find({ _id: { $in: group.orderIds } }).select("_id seller listing amount sellerAmount paymentStatus fulfillmentStatus").lean()
    if (orders.length !== group.orderIds.length) return res.status(409).json({ message: "Checkout requires reconciliation." })
    const payouts = await GroupTransfer.find({ checkoutId: group.id, direction: "seller_payout" }).select("order amount verifiedAt").lean()
    const paid = new Set(payouts.map(p => String(p.order)))
    return res.json({ checkoutId: group.id, status: group.status, orders: orders.map(o => ({ orderId: String(o._id), listingId: String(o.listing), sellerId: String(o.seller), amount: o.amount, paymentStatus: o.paymentStatus, fulfillmentStatus: o.fulfillmentStatus, payoutRecorded: paid.has(String(o._id)) })) })
  } catch (e) { return res.status(500).json({ message: "Unable to load checkout orders." }) }
})
// Finance worklist: read-only and permission protected. No transfer is initiated here.
router.get("/admin/settlement-queue", requireAdminAuth, requirePermission("manage_payments"), async (req, res) => {
  try {
    const groups = await CheckoutGroup.find({ status: { $in: ["verified", "refund_pending"] }, environment: "live" }).select("_id amount status orderIds").sort({ updatedAt: -1 }).limit(100).lean()
    const ids = groups.flatMap(g => g.orderIds)
    const orders = await Order.find({ _id: { $in: ids }, paymentStatus: { $in: ["release_pending", "refund_pending"] } }).select("_id seller sellerAmount amount paymentStatus fulfillmentStatus").lean()
    const byId = new Map(orders.map(o => [String(o._id), o]))
    return res.json({ groups: groups.map(g => ({ checkoutId: g._id, status: g.status, amount: g.amount, orders: g.orderIds.map(id => byId.get(String(id))).filter(Boolean).map(o => ({ orderId: String(o._id), sellerId: String(o.seller), sellerAmount: o.sellerAmount, amount: o.amount, paymentStatus: o.paymentStatus, fulfillmentStatus: o.fulfillmentStatus })) })).filter(g => g.orders.length) })
  } catch (e) { return res.status(500).json({ message: "Unable to load settlement queue." }) }
})
// Reconciliation is read-only. Never equate a recorded transfer with an actual bank/MoMo transfer.
router.get("/admin/reconciliation", requireAdminAuth, requirePermission("manage_payments"), async (req, res) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100)
    const groups = await CheckoutGroup.find({ environment: "live", status: { $in: ["verified", "refund_pending", "disputed", "refunded"] } })
      .select("_id status amount orderIds paymentMethod verifiedAt").sort({ updatedAt: -1 }).limit(limit).lean()
    const orderIds = groups.flatMap(g => g.orderIds)
    const [orders, payments, transfers] = await Promise.all([
      Order.find({ _id: { $in: orderIds } }).select("_id amount sellerAmount platformFee paymentStatus fulfillmentStatus environment").lean(),
      Payment.find({ order: { $in: orderIds } }).select("order amount status method").lean(),
      GroupTransfer.find({ checkoutId: { $in: groups.map(g => g._id) } }).select("checkoutId order direction amount externalReference verifiedAt").lean(),
    ])
    const results = groups.map(g => {
      const issues = checkGroup({group:g, orders, payments, transfers})
      const outgoing = transfers.filter(t=>String(t.checkoutId)===String(g._id))
      return { checkoutId:g._id, status:g.status, amount:g.amount, orderCount:g.orderIds.length,
        sellerPayoutsRecorded:outgoing.filter(t=>t.direction==="seller_payout").length,
        buyerRefundsRecorded:outgoing.filter(t=>t.direction==="buyer_refund").length,
        issues, requiresReview:issues.length>0 }
    })
    res.json({ groups:results, flagged:results.filter(g=>g.requiresReview).length, note:"Read-only database consistency checks; independently reconcile all transfers against external statements." })
  } catch (e) { console.error("Reconciliation error",e); res.status(500).json({ message:"Unable to generate reconciliation report." }) }
})
// Append-only dispute decision history; requires finance permissions.
router.get("/admin/dispute-audit", requireAdminAuth, requirePermission("manage_refunds"), async (req,res) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100)
    const events = await GroupAuditEvent.find({}).sort({createdAt:-1}).limit(limit).lean()
    return res.json({events})
  } catch(e) { console.error("Dispute audit read failed",e); return res.status(500).json({message:"Unable to load dispute audit."}) }
})
// Freeze a whole verified checkout during a dispute. Payouts are blocked by group.status.
// If any seller was already settled, the dispute is flagged for manual recovery,
// rather than pretending funds can be held or refunded automatically.
router.post("/:checkoutId/open-dispute", async (req, res) => {
  const reason = req.body?.reason
  if (typeof reason !== "string" || reason.trim().length < 10 || reason.length > 2000) return res.status(400).json({ message:"Explain the dispute in 10–2000 characters." })
  return runTransaction(res, async session => {
    const group = await CheckoutGroup.findById(req.params.checkoutId).select("+claimTokenHash").session(session)
    if (!group || !claim(req,group)) throw error("Not authorized.",403)
    if (group.environment !== "live" || await getEnvironmentMode() !== "live") throw error("Disputes for testing orders require the testing workflow.",403)
    if (group.status === "disputed") return { checkoutId:group.id,status:"disputed",message:"Dispute already open." }
    if (group.status !== "verified") throw error("This checkout cannot open a new dispute.")
    const orders = await Order.find({ _id: { $in: group.orderIds } }).select("+discoveryPurchaseCountedAt +discoveryPurchaseReversedAt").session(session)
    if (orders.length !== group.orderIds.length) throw error("Missing seller order; contact support.")
    if (orders.some(o => ["refunded", "refund_pending"].includes(o.paymentStatus))) throw error("Checkout is already in refund handling.")
    const settled = orders.filter(o => o.paymentStatus === "released")
    const now = new Date()
    // Remove disputed completed orders from discovery popularity until resolved.
    for (const order of orders) {
      if (order.paymentStatus === "released" || order.type !== "product" || !order.listing || !order.discoveryPurchaseCountedAt || order.discoveryPurchaseReversedAt) continue
      const marked = await Order.updateOne(
        { _id: order._id, discoveryPurchaseCountedAt: { $ne: null }, discoveryPurchaseReversedAt: null },
        { $set: { discoveryPurchaseReversedAt: now } },
        { session }
      )
      if (marked.modifiedCount === 1) {
        const lastPurchaseAt = await latestCountedPurchaseAt(order.listing, session)
        await Listing.updateOne(
          { _id: order.listing, type: "product", "discoveryStats.completedOrders": { $gt: 0 } },
          { $inc: { "discoveryStats.completedOrders": -1 }, $set: { "discoveryStats.lastCompletedOrderAt": lastPurchaseAt, "discoveryStats.updatedAt": now } },
          { session }
        )
      }
    }
    // Update only unreleased orders. A completed payout is never reversed by a database edit.
    await Order.updateMany({ _id: { $in: orders.filter(o => ["escrow_held", "release_pending"].includes(o.paymentStatus)).map(o => o._id) }, paymentStatus: { $in:["escrow_held", "release_pending"] } }, { $set: { paymentStatus:"disputed", status:"Disputed — Settlement Frozen" } }, { session })
    group.status = "disputed"; group.disputeOpenedAt = now; group.disputeReason = reason.trim()
    await group.save({ session })
    await GroupAuditEvent.create([{ checkoutId:group.id, action:"dispute_opened", actorType:"buyer_claim", actorId:"checkout_claim", previousStatus:"verified", nextStatus:"disputed", details:{ reason:reason.trim(), alreadySettledOrders:settled.length } }],{session})
    return { checkoutId:group.id,status:"disputed",alreadySettledOrders:settled.length,message:settled.length ? "Dispute opened. Some seller transfers were already recorded; support must investigate recovery." : "Dispute opened. Unreleased seller allocations frozen pending investigation." }
  })
})
// Admin may resolve a disputed checkout back to its prior eligible payment states.
// This does not execute transfers and must not overwrite already-released orders.
router.post("/:checkoutId/resolve-dispute", requireAdminAuth, requirePermission("manage_refunds"), async (req,res) => {
  const { decision, notes } = req.body || {}
  if (!["resume", "refund_review"].includes(decision) || typeof notes !== "string" || notes.trim().length < 10 || notes.length > 2000) return res.status(400).json({message:"Decision and investigation notes (10–2000 characters) required."})
  return runTransaction(res, async session => {
    const group = await CheckoutGroup.findById(req.params.checkoutId).session(session)
    if (!group || group.status !== "disputed" || group.environment !== "live" || await getEnvironmentMode() !== "live") throw error("Checkout is not in a resolvable dispute.")
    const orders = await Order.find({ _id: { $in:group.orderIds } }).select("+discoveryPurchaseCountedAt +discoveryPurchaseReversedAt").session(session)
    if (orders.length !== group.orderIds.length || orders.some(o => !["disputed","released"].includes(o.paymentStatus))) throw error("Financial state changed; manual reconciliation required.")
    if (decision === "refund_review" && orders.some(o => o.paymentStatus === "released")) throw error("One or more payouts already recorded; full refund cannot be marked pending without manual recovery.")
    for (const o of orders.filter(o=>o.paymentStatus === "disputed")) {
      const next = decision === "refund_review" ? "refund_pending" : o.fulfillmentStatus === "completed" ? "release_pending" : "escrow_held"
      const changed = await Order.updateOne({ _id:o._id,paymentStatus:"disputed" }, { $set:{ paymentStatus:next,status:decision === "refund_review" ? "Refund Review" : "Dispute Resolved" } }, {session})
      if (changed.modifiedCount !== 1) throw error("Concurrent order update detected.")
      if (decision === "resume" && o.type === "product" && o.listing && o.discoveryPurchaseCountedAt && o.discoveryPurchaseReversedAt) {
        const restored = await Order.updateOne(
          { _id: o._id, discoveryPurchaseCountedAt: { $ne: null }, discoveryPurchaseReversedAt: { $ne: null } },
          { $set: { discoveryPurchaseReversedAt: null } },
          { session }
        )
        if (restored.modifiedCount === 1) {
          const restoredAt = new Date()
          const lastPurchaseAt = await latestCountedPurchaseAt(o.listing, session)
          await Listing.updateOne(
            { _id: o.listing, type: "product" },
            { $inc: { "discoveryStats.completedOrders": 1 }, $set: { "discoveryStats.lastCompletedOrderAt": lastPurchaseAt, "discoveryStats.updatedAt": restoredAt } },
            { session }
          )
        }
      }
    }
    group.status = decision === "refund_review" ? "refund_pending" : "verified"
    if (decision === "refund_review") { group.refundRequestedAt = new Date();group.refundReason = `Admin dispute resolution: ${notes.trim()}` }
    group.verificationNotes = `${group.verificationNotes || ""}\nDispute resolution by ${req.adminUser.email}: ${decision} — ${notes.trim()}`.slice(-2000)
    await group.save({session})
    await GroupAuditEvent.create([{ checkoutId:group.id, action:"dispute_resolved", actorType:"admin", actorId:String(req.adminUser._id), previousStatus:"disputed", nextStatus:group.status, details:{ decision, notes:notes.trim() } }],{session})
    return { checkoutId:group.id,status:group.status,decision,message:"Dispute decision recorded; no funds transferred." }
  })
})
// Buyer generates a short-lived, order-specific delivery code. It is NEVER sent to the seller by this endpoint.
router.post("/:checkoutId/orders/:orderId/delivery-code", async (req, res) => {
  res.locals.after = r => { if (r?.orderId) notifyDeliveryCode(r.orderId) }
  if (!isId(req.params.orderId)) return res.status(400).json({ message: "Invalid order ID." })
  return runTransaction(res, async session => {
    const group = await CheckoutGroup.findById(req.params.checkoutId).select("+claimTokenHash").session(session)
    if (!group || !claim(req, group)) throw error("Not authorized.", 403)
    const mode = await deliveryModeFor(group)
    if (group.status !== "verified" || !mode) throw error("Delivery confirmation unavailable for this checkout.")
    const order = await Order.findOne({ _id: req.params.orderId, paymentStatus: "escrow_held", fulfillmentStatus: { $in: ["awaiting_delivery", "delivery_in_progress", "delivered_pending_otp"] }, ...orderModeFilter(mode) }).session(session)
    if (!order || !group.orderIds.some(id => String(id) === String(order._id))) throw error("Order is not eligible for delivery confirmation.")
    const otp = String(crypto.randomInt(100000, 1000000))
    const otpHash = digest(`${group.id}:${order.id}:${otp}`)
    const expiry = new Date(Date.now() + 10 * 60 * 1000)
    await GroupFulfillment.findOneAndUpdate({ order: order._id, confirmedAt: null }, { $set: { checkoutId: group.id, seller: order.seller, otpHash, otpExpiresAt: expiry, attempts: 0 } }, { upsert: true, new: true, session })
    return { orderId: order.id, deliveryCode: otp, expiresAt: expiry, message: "Give this code only to the seller or rider after you have received and inspected this order's items." }
  })
})
// Authenticated seller enters the buyer's code; this confirms only that seller's order.
router.post("/:checkoutId/orders/:orderId/confirm-delivery", protect, async (req, res) => {
  res.locals.after = r => { if (r?.verified) { notifyDeliveryConfirmed(r.orderId); autoSettleOrder(r.orderId) } }
  if (!isId(req.params.orderId) || !/^\d{6}$/.test(String(req.body?.deliveryCode || ""))) return res.status(400).json({ message: "Valid order ID and six-digit delivery code required." })
  return runTransaction(res, async session => {
    const group = await CheckoutGroup.findById(req.params.checkoutId).session(session)
    const mode = group ? await deliveryModeFor(group) : null
    if (!group || group.status !== "verified" || !mode) throw error("Checkout is not eligible.")
    const order = await Order.findOne({ _id: req.params.orderId, seller: req.user.id, paymentStatus: "escrow_held", ...orderModeFilter(mode), fulfillmentStatus: { $in: ["awaiting_delivery", "delivery_in_progress", "delivered_pending_otp"] } }).session(session)
    if (!order || !group.orderIds.some(id => String(id) === String(order.id))) throw error("Seller is not authorized for this order.", 403)
    if (await RiderFundingChoice.exists({order:order._id,status:"dispatched"}).session(session)) throw error("This order has an assigned rider. Use rider delivery confirmation instead.",403)
    const record = await GroupFulfillment.findOne({ order: order._id }).select("+otpHash").session(session)
    if (!record || record.confirmedAt || !record.otpHash || !record.otpExpiresAt || record.otpExpiresAt <= new Date() || record.attempts >= 5) throw error("Delivery code expired or locked. Ask the buyer to generate another.")
    if (!crypto.timingSafeEqual(Buffer.from(record.otpHash, "hex"), Buffer.from(digest(`${group.id}:${order.id}:${req.body.deliveryCode}`), "hex"))) {
      record.attempts += 1; await record.save({ session })
      // Commit the failed-attempt counter without changing order state.
      return { verified: false, attemptsRemaining: 5 - record.attempts, message: "Incorrect delivery code." }
    }
    const now = new Date()
    const countPurchase = order.environment === "live" && order.isSimulatedPayment !== true && order.type === "product" && Boolean(order.listing)
    const completionFilter = { _id: order._id, paymentStatus: "escrow_held", fulfillmentStatus: { $in: ["awaiting_delivery", "delivery_in_progress", "delivered_pending_otp"] } }
    const completionSet = { fulfillmentStatus: "completed", paymentStatus: "release_pending", completedAt: now, status: "Delivery Confirmed — Payout Pending" }
    if (countPurchase) { completionFilter.discoveryPurchaseCountedAt = null; completionSet.discoveryPurchaseCountedAt = now }
    const updated = await Order.updateOne(completionFilter, { $set: completionSet }, { session })
    if (updated.modifiedCount !== 1) throw error("Order changed during confirmation.")
    if (countPurchase) await Listing.updateOne(
      { _id: order.listing, type: "product" },
      { $inc: { "discoveryStats.completedOrders": 1 }, $set: { "discoveryStats.lastCompletedOrderAt": now, "discoveryStats.updatedAt": now } },
      { session }
    )
    record.confirmedAt = now; record.otpHash = null; await record.save({ session })
    return { verified: true, orderId: order.id, paymentStatus: "release_pending", message: "Delivery confirmed. The seller\u2019s payout is being released automatically." }
  })
})
// Rider-only lookup. Never return the buyer claim token or OTP.
router.get("/rider-delivery/:deliveryId/confirmation-context", async (req,res) => {
  const auth=String(req.headers.authorization||"")
  let riderId
  try { if (!auth.startsWith("Bearer ") || !process.env.JWT_SECRET) throw Error(); riderId=jwt.verify(auth.slice(7),process.env.JWT_SECRET)?.id }
  catch { return res.status(401).json({message:"Rider authentication required."}) }
  if (!isId(riderId) || !await Rider.exists({_id:riderId,isActive:true,isApproved:true})) return res.status(403).json({message:"Approved rider required."})
  if (!isId(req.params.deliveryId)) return res.status(400).json({message:"Invalid delivery."})
  const delivery=await Delivery.findOne({_id:req.params.deliveryId,rider:riderId}).select("order status").lean()
  if (!delivery?.order) return res.status(404).json({message:"Assigned delivery not found."})
  const funding=await RiderFundingChoice.findOne({order:delivery.order,deliveryId:delivery._id,status:{$in:["dispatched","delivery_confirmed","rider_paid"]}}).select("checkoutId order").lean()
  if (!funding) return res.json({grouped:false})
  return res.json({grouped:true,checkoutId:funding.checkoutId,orderId:String(delivery.order),status:delivery.status})
})

// Assigned rider confirms the buyer's per-order code. Rider JWTs are checked
// against the approved Rider collection; seller tokens cannot use this route.
const confirmRiderDelivery = async (req,res) => {
  if (!isId(req.params.orderId) || !/^\d{6}$/.test(String(req.body?.deliveryCode||""))) return res.status(400).json({message:"Order ID and six-digit buyer code required."})
  const auth = String(req.headers.authorization||"")
  let riderId
  try { if (!auth.startsWith("Bearer ") || !process.env.JWT_SECRET) throw Error(); riderId=jwt.verify(auth.slice(7),process.env.JWT_SECRET)?.id }
  catch { return res.status(401).json({message:"Rider authentication required."}) }
  if (!isId(riderId) || !await Rider.exists({_id:riderId,isActive:true,isApproved:true})) return res.status(403).json({message:"Approved rider required."})
  res.locals.after = r => { if (r?.verified) { notifyDeliveryConfirmed(r.orderId, riderId); autoSettleOrder(r.orderId) } }
  return runTransaction(res,async session=>{
    const group=await CheckoutGroup.findById(req.params.checkoutId).session(session)
    const mode = group ? await deliveryModeFor(group) : null
    if (!group || group.status!=="verified" || !mode) throw error("Checkout is not eligible.")
    const order=await Order.findOne({_id:req.params.orderId,paymentStatus:"escrow_held",fulfillmentStatus:"delivered_pending_otp",...orderModeFilter(mode)}).session(session)
    if (!order || !group.orderIds.some(id=>String(id)===String(order.id))) throw error("Order is not eligible.")
    const funding=await RiderFundingChoice.findOne({order:order._id,checkoutId:group.id,status:"dispatched"}).session(session)
    if (!funding?.deliveryId) throw error("No funded rider dispatch for this order.")
    const delivery=await Delivery.findOne({_id:funding.deliveryId,order:order._id,rider:riderId,status:"delivered"}).session(session)
    if (!delivery) throw error("Only the assigned rider may confirm this delivery.",403)
    const record=await GroupFulfillment.findOne({order:order._id}).select("+otpHash").session(session)
    if (!record || record.confirmedAt || !record.otpHash || !record.otpExpiresAt || record.otpExpiresAt<=new Date() || record.attempts>=5) throw error("Code expired or locked. Ask buyer for a new code.")
    const expected=digest(`${group.id}:${order.id}:${req.body.deliveryCode}`)
    if (!crypto.timingSafeEqual(Buffer.from(record.otpHash,"hex"),Buffer.from(expected,"hex"))) {
      record.attempts++;await record.save({session});return {verified:false,attemptsRemaining:5-record.attempts,message:"Incorrect delivery code."}
    }
    const now=new Date()
    const countPurchase = order.environment === "live" && order.isSimulatedPayment !== true && order.type === "product" && Boolean(order.listing)
    const completionFilter = {_id:order._id,paymentStatus:"escrow_held",fulfillmentStatus:"delivered_pending_otp"}
    const completionSet = {paymentStatus:"release_pending",fulfillmentStatus:"completed",completedAt:now,status:"Delivery Confirmed — Payout Pending"}
    if (countPurchase) { completionFilter.discoveryPurchaseCountedAt = null; completionSet.discoveryPurchaseCountedAt = now }
    const moved=await Order.updateOne(completionFilter,{$set:completionSet},{session})
    if(moved.modifiedCount!==1) throw error("Order changed during confirmation.")
    if (countPurchase) await Listing.updateOne(
      {_id:order.listing,type:"product"},
      {$inc:{"discoveryStats.completedOrders":1},$set:{"discoveryStats.lastCompletedOrderAt":now,"discoveryStats.updatedAt":now}},
      {session}
    )
    delivery.status="completed";delivery.otpVerified=true;delivery.completedAt=now;delivery.otp=null;await delivery.save({session})
    funding.status="delivery_confirmed";await funding.save({session})
    record.confirmedAt=now;record.otpHash=null;await record.save({session})
    return {verified:true,orderId:order.id,paymentStatus:"release_pending",riderFundingStatus:"delivery_confirmed",message:"Delivery confirmed. Seller and rider payouts are pending independent settlement."}
  })
}
router.post("/:checkoutId/orders/:orderId/confirm-rider-delivery", confirmRiderDelivery)

// Riders only know their delivery id, not the checkout. This resolves the order and checkout from the rider's OWN
// delivery, then runs exactly the same confirmation as above (same token check, same code check, same transaction).
const resolveRiderDelivery = async (req, res, next) => {
  try {
    const auth = String(req.headers.authorization || "")
    let riderId
    try { if (!auth.startsWith("Bearer ") || !process.env.JWT_SECRET) throw Error(); riderId = jwt.verify(auth.slice(7), process.env.JWT_SECRET)?.id } catch { return res.status(401).json({ message: "Rider authentication required." }) }
    if (!isId(req.params.deliveryId) || !isId(riderId)) return res.status(400).json({ message: "Valid delivery required." })
    const delivery = await Delivery.findOne({ _id: req.params.deliveryId, rider: riderId }).select("order").lean()
    if (!delivery?.order) return res.status(404).json({ message: "Delivery not found for this rider account.", code: "NOT_FOUND" })
    const group = await CheckoutGroup.findOne({ orderIds: delivery.order }).select("_id").lean()
    if (!group) return res.status(404).json({ message: "This delivery is not part of a grouped checkout.", code: "NOT_GROUPED" })
    req.params.orderId = String(delivery.order)
    req.params.checkoutId = String(group._id)
    return next()
  } catch (err) {
    console.error("resolveRiderDelivery failed:", err.message)
    return res.status(500).json({ message: "Could not look up this delivery." })
  }
}
router.post("/deliveries/:deliveryId/confirm-rider-delivery", resolveRiderDelivery, confirmRiderDelivery)

// A rider who reached the buyer but cannot finish (the code expired, the buyer is unreachable, something went wrong)
// can leave. They are NOT paid for this delivery. The order goes back to the seller, who can confirm it themselves
// with the buyer's code or request another rider. Before pickup, riders use the normal "cancel" instead.
const riderLeave = async (req, res) => {
  let riderId
  try { riderId = jwt.verify(String(req.headers.authorization || "").slice(7), process.env.JWT_SECRET)?.id } catch { return res.status(401).json({ message: "Rider authentication required." }) }
  const session = await mongoose.startSession()
  try {
    let result
    await session.withTransaction(async () => {
      const delivery = await Delivery.findOne({ _id: req.params.deliveryId, rider: riderId, status: "delivered" }).session(session)
      if (!delivery) throw error("You can only leave once you've arrived at the buyer. Before that, use Cancel delivery.")
      const order = await Order.findById(delivery.order).session(session)
      if (!order || order.paymentStatus !== "escrow_held" || order.fulfillmentStatus !== "delivered_pending_otp") throw error("This order is no longer waiting for the buyer's code.")
      const note = `[RIDER LEFT ${new Date().toISOString()}] The rider left before the buyer's code was entered. No rider payment was made.`
      const cancelled = await Delivery.updateOne({ _id: delivery._id, status: "delivered", rider: riderId }, { $set: { status: "cancelled", sellerIdentityVerifiedAt: null, sellerIdentityVerifiedBy: null, notes: [delivery.notes || "", note].filter(Boolean).join("\n").slice(-3000) } }, { session })
      if (cancelled.modifiedCount !== 1) throw error("This delivery changed. Refresh and try again.")
      await Rider.updateOne({ _id: riderId, activeDelivery: delivery._id }, { $set: { activeDelivery: null } }, { session })
      const moved = await Order.updateOne({ _id: order._id, fulfillmentStatus: "delivered_pending_otp" }, { $set: { fulfillmentStatus: "awaiting_delivery" } }, { session })
      if (moved.modifiedCount !== 1) throw error("The order changed. Refresh and try again.")
      await RiderFundingChoice.updateOne({ order: order._id, deliveryId: delivery._id, status: "dispatched" }, { $set: { status: "reserved", deliveryId: null } }, { session })
      result = { orderId: String(order._id) }
    })
    notifyRiderLeft(result.orderId)
    return res.json({ left: true, message: "You've left this delivery. You were not paid for it, and the seller has been told so they can sort it out." })
  } catch (err) {
    if (err.status) return res.status(err.status).json({ message: err.message })
    console.error("riderLeave failed:", err.message)
    return res.status(500).json({ message: "Couldn't leave this delivery. Please try again." })
  } finally { await session.endSession() }
}
router.post("/deliveries/:deliveryId/rider-leave", resolveRiderDelivery, riderLeave)

// Admin records a seller payout ONLY after independently confirming a real outgoing transfer.
router.post("/:checkoutId/orders/:orderId/record-payout", requireAdminAuth, requirePermission("manage_payments"), async (req, res) => {
  if (!isId(req.params.orderId) || !validEvidence(req.body || {}) || !Number.isFinite(Number(req.body?.confirmedAmount))) return res.status(400).json({ message: "Valid independent transfer evidence and confirmed amount required." })
  const result = await runTransaction(res, async session => {
    const group = await CheckoutGroup.findById(req.params.checkoutId).session(session)
    if (!group || group.status !== "verified" || group.environment !== "live" || await getEnvironmentMode() !== "live") throw error("Checkout cannot be settled.")
    const order = await Order.findOne({ _id: req.params.orderId, paymentStatus: "release_pending", fulfillmentStatus: "completed", environment: "live" }).session(session)
    if (!order || !group.orderIds.some(id => String(id) === String(order.id))) throw error("Seller order is not ready for payout.")
    await assertRentalSettlementReady(order, session)
    const verified = await Payment.findOne({ order: order.id, status: "verified", method: "manual_momo" }).session(session)
    if (!verified) throw error("Verified incoming payment record missing.")
    // A rider's reserved allocation is never included in a seller payout.
    // Until the rider's outgoing transfer is independently recorded, settlement is blocked.
    const riderFunding = await RiderFundingChoice.findOne({ order: order._id }).session(session)
    if (riderFunding && riderFunding.status !== "rider_paid") throw error("Rider settlement must be independently verified before seller payout.")
    const netSellerAmount = riderFunding?.fundingSource === "earnings"
      ? Math.round((order.sellerAmount - riderFunding.quotedFee) * 100) / 100
      : order.sellerAmount
    if (netSellerAmount < 0) throw error("Rider fee exceeds seller allocation.")
    if (money(req.body.confirmedAmount) !== money(netSellerAmount)) throw error("Payout amount must match the seller allocation after any rider fee.")
    const now = new Date()
    await GroupTransfer.create([{ checkoutId: group.id, order: order._id, direction: "seller_payout", amount: netSellerAmount, network: req.body.network.trim().toUpperCase(), recipient: req.body.recipient.trim(), externalReference: req.body.externalReference.trim().toUpperCase(), verifiedBy: req.adminUser.email, verifiedAt: now, notes: req.body.notes || "" }], { session })
    const updated = await Order.updateOne({ _id: order._id, paymentStatus: "release_pending", fulfillmentStatus: "completed" }, { $set: { paymentStatus: "released", releasedAt: now, status: "Settled" } }, { session })
    if (updated.modifiedCount !== 1) throw error("Order changed during payout recording.")
    return { orderId: order.id, paymentStatus: "released", recordedAmount: netSellerAmount, message: "Externally confirmed payout recorded. This endpoint does not initiate transfers." }
  })
  return result
})
// Group-wide refund is only recorded AFTER full verified external refund to buyer.
// Partial refunds are intentionally unsupported until an allocation-aware refund ledger exists.
router.post("/:checkoutId/record-refund", requireAdminAuth, requirePermission("manage_refunds"), async (req, res) => {
  if (!validEvidence(req.body || {}) || !Number.isFinite(Number(req.body?.confirmedAmount))) return res.status(400).json({ message: "Valid independent refund evidence and confirmed amount required." })
  return runTransaction(res, async session => {
    const group = await CheckoutGroup.findById(req.params.checkoutId).session(session)
    if (!group || group.status !== "refund_pending" || group.environment !== "live" || await getEnvironmentMode() !== "live") throw error("Checkout is not awaiting a refund.")
    const orders = await Order.find({ _id: { $in: group.orderIds } }).select("+discoveryPurchaseCountedAt +discoveryPurchaseReversedAt").session(session)
    if (orders.length !== group.orderIds.length || orders.some(o => o.paymentStatus !== "refund_pending" || o.environment !== "live" || o.releasedAt)) throw error("Order state conflict. Manual reconciliation required.")
    const riderCommitments = await RiderFundingChoice.find({ order: { $in: group.orderIds }, status: { $in: ["dispatched", "delivery_confirmed", "rider_paid"] } }).session(session)
    if (riderCommitments.length) throw error("Rider commitments exist. Finance must reconcile delivery obligations before recording a full refund.")
    if (money(req.body.confirmedAmount) !== money(group.amount) || money(orders.reduce((sum, o) => sum + o.amount, 0)) !== money(group.amount)) throw error("Full refund amount mismatch.")
    const now = new Date()
    for (const order of orders) {
      if (order.paymentStatus === "released" || order.type !== "product" || !order.listing || !order.discoveryPurchaseCountedAt || order.discoveryPurchaseReversedAt) continue
      const marked = await Order.updateOne(
        { _id: order._id, discoveryPurchaseCountedAt: { $ne: null }, discoveryPurchaseReversedAt: null },
        { $set: { discoveryPurchaseReversedAt: now } },
        { session }
      )
      if (marked.modifiedCount === 1) {
        const lastPurchaseAt = await latestCountedPurchaseAt(order.listing, session)
        await Listing.updateOne(
          { _id: order.listing, type: "product", "discoveryStats.completedOrders": { $gt: 0 } },
          { $inc: { "discoveryStats.completedOrders": -1 }, $set: { "discoveryStats.lastCompletedOrderAt": lastPurchaseAt, "discoveryStats.updatedAt": now } },
          { session }
        )
      }
    }
    await GroupTransfer.create([{ checkoutId: group.id, order: null, direction: "buyer_refund", amount: group.amount, network: req.body.network.trim().toUpperCase(), recipient: req.body.recipient.trim(), externalReference: req.body.externalReference.trim().toUpperCase(), verifiedBy: req.adminUser.email, verifiedAt: now, notes: req.body.notes || "" }], { session })
    const update = await Order.updateMany({ _id: { $in: group.orderIds }, paymentStatus: "refund_pending" }, { $set: { paymentStatus: "refunded", refundedAt: now, fulfillmentStatus: "cancelled", cancelled: true, cancelledAt: now, status: "Refunded" } }, { session })
    if (update.modifiedCount !== orders.length) throw error("Refund state changed; aborting.")
    const changedPayments = await Payment.updateMany({ order: { $in: group.orderIds }, status: "verified" }, { $set: { status: "refunded", refundedAt: now, refundReference: req.body.externalReference.trim().toUpperCase() } }, { session })
    if (changedPayments.modifiedCount !== orders.length) throw error("Incoming payment ledger mismatch; refund must be reconciled manually.")
    group.status = "refunded"; await group.save({ session })
    return { checkoutId: group.id, status: "refunded", amount: group.amount, message: "Externally confirmed full refund recorded. No transfer was initiated by this endpoint." }
  })
})

// Seller submits independent rider-funding payment evidence. Submission does not prove payment.
router.post("/rider-funding/:orderId/submit-payment", protect, async (req, res) => {
  const reference = req.body?.externalReference
  if (!isId(req.params.orderId) || typeof reference !== "string" || !/^[A-Za-z0-9_-]{6,120}$/.test(reference.trim())) return res.status(400).json({message:"A valid payment reference is required."})
  try {
    const choice = await RiderFundingChoice.findOneAndUpdate({order:req.params.orderId,seller:req.user.id,fundingSource:"separate",status:"awaiting_payment"}, {$set:{status:"payment_submitted",paymentReference:reference.trim().toUpperCase()}},{new:true})
    if (!choice) return res.status(409).json({message:"Separate rider payment is not awaiting submission."})
    return res.json({status:choice.status,message:"Payment reference submitted. Rider funding is not verified yet."})
  } catch(e) {return res.status(500).json({message:"Unable to submit rider payment."})}
})

// Admin records independently verified incoming separate rider funds.
router.post("/admin/rider-funding/:orderId/verify-payment", requireAdminAuth, requirePermission("manage_payments"), async (req,res) => {
  if (!isId(req.params.orderId) || !validEvidence(req.body||{}) || !Number.isFinite(Number(req.body?.confirmedAmount))) return res.status(400).json({message:"Verified payment evidence and amount are required."})
  return runTransaction(res, async session => {
    const choice = await RiderFundingChoice.findOne({order:req.params.orderId,fundingSource:"separate",status:"payment_submitted"}).session(session)
    if (!choice || choice.paymentReference !== req.body.externalReference.trim().toUpperCase()) throw error("Payment submission not found or reference differs.")
    const order = await Order.findOne({_id:choice.order,environment:"live",paymentStatus:"escrow_held"}).session(session)
    const group = await CheckoutGroup.findById(choice.checkoutId).session(session)
    if (!order || !group || group.status !== "verified" || await getEnvironmentMode() !== "live") throw error("Order is not eligible for rider funding.")
    if (money(req.body.confirmedAmount) !== money(choice.quotedFee)) throw error("Confirmed amount differs from quoted fee.")
    choice.status="funded";choice.paymentVerifiedAt=new Date();await choice.save({session})
    await GroupAuditEvent.create([{checkoutId:choice.checkoutId,action:"rider_separate_payment_verified",actorType:"admin",actorId:String(req.adminUser._id),details:{orderId:String(order._id),amount:choice.quotedFee,externalReference:choice.paymentReference}}],{session})
    return {status:"funded",message:"Independent rider payment verification recorded. No rider has been paid."}
  })
})

// Finance may record an independently confirmed rider payout after a real delivery.
// This is a ledger event only; it does not initiate a bank/MoMo transfer.
router.post("/admin/rider-funding/:orderId/record-rider-payout", requireAdminAuth, requirePermission("manage_payments"), async(req,res)=>{
  if (!isId(req.params.orderId) || !validEvidence(req.body||{}) || !Number.isFinite(Number(req.body?.confirmedAmount))) return res.status(400).json({message:"Verified outgoing rider transfer evidence is required."})
  return runTransaction(res, async session => {
    const choice=await RiderFundingChoice.findOne({order:req.params.orderId,status:"delivery_confirmed"}).session(session)
    if(!choice) throw error("Rider delivery has not been confirmed.")
    const order=await Order.findOne({_id:choice.order,paymentStatus:"release_pending",fulfillmentStatus:"completed",environment:"live"}).session(session)
    const group=await CheckoutGroup.findById(choice.checkoutId).session(session)
    if(!order || !group || group.status!=="verified" || await getEnvironmentMode()!=="live") throw error("Order not eligible for rider settlement.")
    await assertRentalSettlementReady(order, session)
    if(money(req.body.confirmedAmount)!==money(choice.quotedFee)) throw error("Rider payout must equal the reserved fee.")
    choice.status="rider_paid";choice.riderPaidAt=new Date();choice.riderPayoutReference=req.body.externalReference.trim().toUpperCase();await choice.save({session})
    await GroupAuditEvent.create([{checkoutId:choice.checkoutId,action:"rider_payout_recorded",actorType:"admin",actorId:String(req.adminUser._id),details:{orderId:String(order._id),amount:choice.quotedFee,externalReference:choice.riderPayoutReference}}],{session})
    return {status:"rider_paid",amount:choice.quotedFee,message:"Externally confirmed rider payout recorded; no transfer was initiated."}
  })
})

export default router
