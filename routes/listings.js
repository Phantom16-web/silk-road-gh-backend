import express from "express"
import mongoose from "mongoose"
import crypto from "crypto"
import DiscoveryEvent from "../models/DiscoveryEvent.js"
import Listing from "../models/Listing.js"
import User from "../models/User.js"
import protect from "../middleware/auth.js"
import upload from "../middleware/upload.js"
import cloudinary from "../config/cloudinary.js"
import { universityKey } from "../utils/university.js"

const router = express.Router()

const TYPES = new Set(["product", "rent", "service"])
const eventWindowMs = { impression: 30 * 60 * 1000, detail: 5 * 60 * 1000, save: 2 * 60 * 1000, cart: 2 * 60 * 1000 }

// Never sent on public endpoints: a provider's contact details would let buyers bypass
// the platform (and its commission), and the Cloudinary id is internal.
const PRIVATE_FIELDS = "-contactMethod -contactDetail -contactNote -imagePublicId -images.publicId"
const PUBLIC_SELLER_FIELDS = "name university profileImage bio sellerRating sellerReviewCount"

const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const clampInt = (value, fallback, min, max) => {
  const n = Math.floor(Number(value))
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback
}
const isPositiveNumber = value => typeof value === "number" && Number.isFinite(value) && value > 0
const isText = (value, max) => typeof value === "string" && value.trim().length > 0 && value.trim().length <= max
const destroyImage = async publicId => {
  if (!publicId) return
  try { await cloudinary.uploader.destroy(publicId) } catch (err) { console.error("Cloudinary cleanup failed:", err.message) }
}

// Fields a client may set when creating a listing. Everything else (status, rating,
// reviews, seller, universityKey, image ids) is decided by the server, never the client.
const COMMON_FIELDS = ["type", "title", "desc", "category"]
const TYPE_FIELDS = {
  product: ["price", "condition", "delivery", "stockQuantity"],
  rent: ["dailyRate", "maxDays", "condition", "accountability", "accountabilityPct"],
  service: ["price", "serviceDelivery", "liveSession", "contactMethod", "contactDetail", "contactNote"],
}

// Returns { clean } or { error }.
function validateNewListing(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return { error: "Invalid listing data" }
  if (!TYPES.has(data.type)) return { error: "Invalid listing type" }
  const clean = {}
  for (const key of [...COMMON_FIELDS, ...TYPE_FIELDS[data.type]]) if (data[key] !== undefined) clean[key] = data[key]

  if (!isText(clean.title, 120)) return { error: "Title is required (max 120 characters)" }
  if (!isText(clean.desc, 3000)) return { error: "Description is required (max 3000 characters)" }
  if (!isText(clean.category, 80)) return { error: "Category is required" }
  clean.title = clean.title.trim(); clean.desc = clean.desc.trim(); clean.category = clean.category.trim()

  if (clean.condition !== undefined) {
    if (typeof clean.condition !== "string" || clean.condition.length > 40) return { error: "Invalid condition" }
    clean.condition = clean.condition.trim()
  }
  if (data.type === "product") {
    if (!isPositiveNumber(clean.price)) return { error: "Price must be a positive number" }
    if (clean.stockQuantity === undefined) clean.stockQuantity = 1
    if (!Number.isInteger(clean.stockQuantity) || clean.stockQuantity < 1 || clean.stockQuantity > 100000) return { error: "Stock quantity must be a whole number from 1 to 100,000" }
    if (clean.delivery !== undefined) {
      const list = typeof clean.delivery === "string" ? [clean.delivery] : clean.delivery
      if (!Array.isArray(list) || list.length > 8 || list.some(d => typeof d !== "string" || !d.trim() || d.length > 40)) return { error: "Invalid delivery options" }
      clean.delivery = list.map(d => d.trim())
    }
  }
  if (data.type === "rent") {
    if (!isPositiveNumber(clean.dailyRate)) return { error: "Daily rate must be a positive number" }
    if (!isPositiveNumber(clean.maxDays) || !Number.isInteger(clean.maxDays) || clean.maxDays > 365) return { error: "Maximum days must be a whole number up to 365" }
    clean.accountability = clean.accountability === true
    if (clean.accountability) {
      if (typeof clean.accountabilityPct !== "number" || !Number.isFinite(clean.accountabilityPct) || clean.accountabilityPct < 0 || clean.accountabilityPct > 1000) return { error: "Invalid accountability value" }
    } else clean.accountabilityPct = 0
  }
  if (data.type === "service") {
    if (!isPositiveNumber(clean.price)) return { error: "Price must be a positive number" }
    if (!["online", "in-person"].includes(clean.serviceDelivery)) return { error: "Service delivery must be online or in-person" }
    clean.liveSession = clean.liveSession === true
    if (!isText(clean.contactMethod, 40)) return { error: "Contact method is required" }
    if (!isText(clean.contactDetail, 200)) return { error: "Contact detail is required" }
    clean.contactMethod = clean.contactMethod.trim(); clean.contactDetail = clean.contactDetail.trim()
    if (clean.contactNote !== undefined) {
      if (typeof clean.contactNote !== "string" || clean.contactNote.length > 300) return { error: "Contact note is too long" }
      clean.contactNote = clean.contactNote.trim()
    }
  }
  return { clean }
}

// @route GET /api/listings — public marketplace (ACTIVE listings only, paginated)
router.get("/", async (req, res) => {
  try {
    const { type, category, search, seller } = req.query
    const filter = { status: "Active" } // the public API never serves Flagged or Removed listings
    if (type !== undefined && type !== "") {
      if (!TYPES.has(String(type))) return res.status(400).json({ message: "Invalid listing type" })
      filter.type = String(type)
    }
    if (category) filter.category = String(category).slice(0, 80)
    if (seller) {
      if (!mongoose.isValidObjectId(String(seller))) return res.status(400).json({ message: "Invalid seller" })
      filter.seller = String(seller)
    }
    if (search) {
      const text = escapeRegex(String(search).trim().slice(0, 100))
      if (text) filter.$or = [
        { title: { $regex: text, $options: "i" } },
        { desc: { $regex: text, $options: "i" } },
        { category: { $regex: text, $options: "i" } },
      ]
    }
    const page = clampInt(req.query.page, 1, 1, 1000)
    const limit = clampInt(req.query.limit, 16, 1, 100)
    const discovery = req.query.sort !== "newest" && !seller
    // Product discovery uses balanced candidate sources so an arbitrary first 500
    // database rows cannot permanently exclude good listings from ranking.
    let candidates
    if (discovery && filter.type === "product") {
      const query = () => Listing.find(filter).select(PRIVATE_FIELDS).lean()
      const [recentPool, engagedPool, purchasePool, lowExposurePool, explorationPool] = await Promise.all([
        query().sort({ createdAt: -1, _id: 1 }).limit(250),
        query().sort({ "discoveryStats.updatedAt": -1, "discoveryStats.addToCart": -1, _id: 1 }).limit(250),
        query().sort({ "discoveryStats.completedOrders": -1, "discoveryStats.lastCompletedOrderAt": -1, _id: 1 }).limit(250),
        query().sort({ "discoveryStats.impressions": 1, createdAt: -1, _id: 1 }).limit(250),
        Listing.aggregate([{ $match: filter }, { $sample: { size: 200 } }, { $project: { _id: 1 } }])
          .then(rows => rows.length
            ? Listing.find({ _id: { $in: rows.map(row => row._id) }, ...filter }).select(PRIVATE_FIELDS).lean()
            : []),
      ])
      const byId = new Map()
      for (const item of [...recentPool, ...engagedPool, ...purchasePool, ...lowExposurePool, ...explorationPool]) byId.set(String(item._id), item)
      candidates = [...byId.values()]
      await Listing.populate(candidates, { path: "seller", select: PUBLIC_SELLER_FIELDS })
    } else {
      candidates = await Listing.find(filter)
        .select(PRIVATE_FIELDS)
        .populate("seller", PUBLIC_SELLER_FIELDS)
        .limit(discovery ? 500 : Math.min(500, page * limit))
        .lean()
    }

    const bayes = (rating, reviews) => ((Math.max(0, Number(rating) || 0) * Math.max(0, Number(reviews) || 0)) + 10.5) / (Math.max(0, Number(reviews) || 0) + 3)
    const scoreListing = item => {
      const stats = item.discoveryStats || {}
      const impressions = Math.max(0, Number(stats.impressions) || 0)
      const clicks = Math.max(0, Number(stats.detailViews) || 0)
      const saves = Math.max(0, Number(stats.saves) || 0)
      const carts = Math.max(0, Number(stats.addToCart) || 0)
      const completedOrders = Math.max(0, Number(stats.completedOrders) || 0)
      const purchaseAt = stats.lastCompletedOrderAt ? new Date(stats.lastCompletedOrderAt).getTime() : 0
      const purchaseAgeDays = purchaseAt > 0 && Number.isFinite(purchaseAt) ? Math.max(0, (Date.now() - purchaseAt) / 86400000) : Infinity
      const recentPurchases = Number.isFinite(purchaseAgeDays) ? completedOrders * Math.pow(0.5, purchaseAgeDays / 30) : 0
      const ctr = (clicks + 2) / (impressions + 20)
      const saveRate = (saves + 1) / (clicks + 10)
      const cartRate = (carts + 1) / (clicks + 10)
      const listingRep = bayes(item.rating, item.reviews)
      const sellerRep = bayes(item.seller?.sellerRating, item.seller?.sellerReviewCount)
      const desc = Math.min(1, String(item.desc || "").trim().length / 300)
      const images = Array.isArray(item.images) ? item.images.length : (item.image ? 1 : 0)
      const imageQuality = Math.min(1, images / 3)
      const stock = item.type === "product" ? (Number(item.stockQuantity ?? 1) > 0 ? 1 : 0.15) : 1
      const quality = (desc * 1.6) + (imageQuality * 1.2) + (Math.max(0, listingRep - 2.5) * 0.65) + (Math.max(0, sellerRep - 2.5) * 0.8)
      const engagement = Math.min(2.4, ctr * 3 + saveRate * 2 + cartRate * 3)
      // Exposure correction is based on impressions, not publication date. It gives
      // unseen listings a small test opportunity without automatically boosting newness.
      const exploration = Math.min(1.1, 1.1 / Math.sqrt(impressions + 1))
      const popularity = Math.min(1.2, Math.log1p(clicks + saves * 2 + carts * 3 + recentPurchases * 8) * 0.18)
      const purchaseQuality = Math.min(0.8, Math.log1p(recentPurchases) * 0.2)
      return (quality + engagement + popularity + exploration + purchaseQuality) * stock
    }

    let ranked = candidates.map(item => ({ ...item, _discoveryScore: scoreListing(item) }))
    if (discovery) {
      ranked.sort((a, b) => b._discoveryScore - a._discoveryScore || String(a._id).localeCompare(String(b._id)))
      // Avoid a single seller filling the first page when there are alternatives.
      const reordered = []
      // Apply seller diversity within each page-sized window, not across the
      // entire catalogue. Strong sellers can still rank repeatedly over time.
      for (let offset = 0; offset < ranked.length; offset += limit) {
        const remaining = ranked.slice(offset, offset + limit)
        const pageRows = []
        const counts = new Map()
        while (remaining.length) {
          let index = remaining.findIndex(item => (counts.get(String(item.seller?._id || item.seller)) || 0) < 2)
          if (index < 0) index = 0
          const [item] = remaining.splice(index, 1)
          const sellerId = String(item.seller?._id || item.seller || "unknown")
          counts.set(sellerId, (counts.get(sellerId) || 0) + 1)
          pageRows.push(item)
        }
        reordered.push(...pageRows)
      }
      ranked = reordered
    } else {
      ranked.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
    }
    const listings = ranked.slice((page - 1) * limit, page * limit).map(({ _discoveryScore, ...item }) => item)
    res.set("X-Discovery-Engine", discovery ? "quality-engagement-v3-purchases-balanced-pool" : "newest")
    res.json(listings)
  } catch (err) {
    console.error("Listings fetch failed:", err)
    res.status(500).json({ message: "Could not load listings" })
  }
})

// @route GET /api/listings/my — ONLY this seller's listings (private, includes contact details)
router.get("/my", protect, async (req, res) => {
  try {
    const listings = await Listing.find({ seller: req.user.id }).sort({ createdAt: -1 })
    res.json(listings)
  } catch (err) {
    console.error("My listings fetch failed:", err)
    res.status(500).json({ message: "Could not load your listings" })
  }
})

// @route POST /api/listings/:id/engagement — bounded, allow-listed discovery signals.
router.post("/:id/engagement", async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(204).end()
    const event = String(req.body?.event || "")
    const fieldByEvent = {
      impression: "discoveryStats.impressions",
      detail: "discoveryStats.detailViews",
      save: "discoveryStats.saves",
      cart: "discoveryStats.addToCart",
    }
    const field = fieldByEvent[event]
    if (!field) return res.status(400).json({ message: "Unsupported engagement event" })

    const sessionId = typeof req.body?.sessionId === "string" && /^[A-Za-z0-9-]{16,80}$/.test(req.body.sessionId)
      ? req.body.sessionId
      : String(req.ip || "unknown").slice(0, 100)
    const windowMs = eventWindowMs[event]
    const bucket = Math.floor(Date.now() / windowMs)
    const ipPart = String(req.ip || "unknown").slice(0, 100)
    const eventKey = crypto.createHash("sha256")
      .update(`${sessionId}:${ipPart}:${req.params.id}:${event}:${bucket}`)
      .digest("hex")

    try {
      await DiscoveryEvent.create({ eventKey, expiresAt: new Date((bucket + 2) * windowMs) })
    } catch (err) {
      if (err?.code === 11000) return res.status(204).end()
      throw err
    }

    await Listing.updateOne(
      { _id: req.params.id, status: "Active", type: "product" },
      { $inc: { [field]: 1 }, $set: { "discoveryStats.updatedAt": new Date() } }
    )
    return res.status(204).end()
  } catch (err) {
    console.error("Discovery event failed:", err?.message || err)
    return res.status(204).end()
  }
})

// @route GET /api/listings/discovery — four independently ranked homepage shelves.
// Engagement is time-decayed and treated as a discovery signal, never as proof of a sale.
router.get("/discovery", async (req, res) => {
  try {
    const limit = clampInt(req.query.limit, 16, 8, 16)
    const base = {
      status: "Active",
      type: "product",
      $or: [{ stockQuantity: { $gt: 0 } }, { stockQuantity: { $exists: false } }],
    }
    const query = () => Listing.find(base)
      .select(PRIVATE_FIELDS)
      .lean()

    // Combine recent, recently-engaged and low-exposure pools so one sort order
    // cannot decide which listings are even eligible for the four shelves.
    const [recentPool, engagedPool, purchasePool, lowExposurePool, explorationPool] = await Promise.all([
      query().sort({ createdAt: -1, _id: 1 }).limit(250),
      query().sort({ "discoveryStats.updatedAt": -1, "discoveryStats.addToCart": -1, _id: 1 }).limit(250),
      query().sort({ "discoveryStats.completedOrders": -1, "discoveryStats.lastCompletedOrderAt": -1, _id: 1 }).limit(250),
      query().sort({ "discoveryStats.impressions": 1, createdAt: -1, _id: 1 }).limit(250),
      Listing.aggregate([{ $match: base }, { $sample: { size: 200 } }, { $project: { _id: 1 } }])
        .then(rows => rows.length
          ? Listing.find({ _id: { $in: rows.map(row => row._id) }, ...base }).select(PRIVATE_FIELDS).lean()
          : []),
    ])
    const byId = new Map()
    for (const item of [...recentPool, ...engagedPool, ...purchasePool, ...lowExposurePool, ...explorationPool]) byId.set(String(item._id), item)
    const candidates = [...byId.values()]
    await Listing.populate(candidates, { path: "seller", select: PUBLIC_SELLER_FIELDS })
    const now = Date.now()
    const bayes = (rating, reviews) => {
      const count = Math.max(0, Number(reviews) || 0)
      return ((Math.max(0, Number(rating) || 0) * count) + 10.5) / (count + 3)
    }
    const metrics = item => {
      const stats = item.discoveryStats || {}
      const impressions = Math.max(0, Number(stats.impressions) || 0)
      const clicks = Math.max(0, Number(stats.detailViews) || 0)
      const saves = Math.max(0, Number(stats.saves) || 0)
      const carts = Math.max(0, Number(stats.addToCart) || 0)
      // Aggregate counters do not retain per-event timestamps. This is a
      // freshness-weighted aggregate, not a precise rolling 30-day event count.
      const signalAt = stats.updatedAt || item.createdAt || now
      const signalTime = new Date(signalAt).getTime()
      const ageDays = Number.isFinite(signalTime) ? Math.max(0, (now - signalTime) / 86400000) : 0
      const decay = Math.pow(0.5, ageDays / 30) // 30-day half-life
      const recentClicks = clicks * decay
      const recentSaves = saves * decay
      const recentCarts = carts * decay
      const completedOrders = Math.max(0, Number(stats.completedOrders) || 0)
      const purchaseAt = stats.lastCompletedOrderAt ? new Date(stats.lastCompletedOrderAt).getTime() : 0
      const purchaseAgeDays = purchaseAt > 0 && Number.isFinite(purchaseAt) ? Math.max(0, (now - purchaseAt) / 86400000) : Infinity
      const purchaseDecay = Number.isFinite(purchaseAgeDays) ? Math.pow(0.5, purchaseAgeDays / 30) : 0
      const recentPurchases = completedOrders * purchaseDecay
      const seller = item.seller || {}
      const listingRep = bayes(item.rating, item.reviews)
      const sellerRep = bayes(seller.sellerRating, seller.sellerReviewCount)
      const desc = Math.min(1, String(item.desc || "").trim().length / 300)
      const imageCount = Array.isArray(item.images) ? item.images.length : (item.image ? 1 : 0)
      const imageQuality = Math.min(1, imageCount / 3)
      const stock = Number(item.stockQuantity ?? 1) > 0 ? 1 : 0.15
      const quality = (desc * 1.6) + (imageQuality * 1.2) + (Math.max(0, listingRep - 2.5) * 0.65) + (Math.max(0, sellerRep - 2.5) * 0.8)
      const ctr = (recentClicks + 1) / (impressions * decay + 20)
      const saveRate = (recentSaves + 1) / (recentClicks + 10)
      const cartRate = (recentCarts + 1) / (recentClicks + 10)
      const engagement = Math.min(2.4, ctr * 3 + saveRate * 2 + cartRate * 3)
      const exposure = Math.max(0, impressions * decay)
      const exploration = Math.min(1.1, 1.1 / Math.sqrt(exposure + 1))
      const createdTime = new Date(item.createdAt || now).getTime()
      const ageSinceCreated = Number.isFinite(createdTime) ? Math.max(0, (now - createdTime) / 86400000) : 0
      return {
        quality: quality * stock,
        engagement,
        exploration,
        exposure,
        ageSinceCreated,
        recentActivity: recentClicks + recentSaves * 2 + recentCarts * 3 + recentPurchases * 5,
        popularity: recentClicks + recentSaves * 2 + recentCarts * 4 + recentPurchases * 8,
        recentPurchases,
        promising: (quality * stock) + (engagement * 0.9) + (exploration * 0.25) + (Math.log1p(recentPurchases) * 0.8),
        recommended: (quality * stock) + (engagement * 0.65) + (Math.log1p(recentClicks + recentSaves * 2 + recentCarts * 3) * 0.35) + (Math.log1p(recentPurchases) * 0.7) + (exploration * 0.3),
        discover: (quality * stock) + (exploration * 0.75) + (1 / Math.sqrt(exposure + 1)) * 0.5,
      }
    }
    const scored = candidates.map(item => ({ item, score: metrics(item) }))
    const used = new Set()
    // Share a small catalogue across shelves instead of letting the first shelf
    // consume every available product. With a large catalogue each shelf can
    // still receive the full requested limit.
    const shelfLimit = Math.min(limit, Math.max(1, Math.ceil(candidates.length / 4)))
    const fallbacks = { popular: false, promising: false, discover: false }
    const pick = (eligible, scoreKey, fallbackScoreKey = scoreKey) => {
      const sortBy = key => (a, b) => b.score[key] - a.score[key]
        || new Date(b.item.createdAt || 0) - new Date(a.item.createdAt || 0)
        || String(a.item._id).localeCompare(String(b.item._id))
      const selected = []
      const sellerCounts = new Map()
      const addRows = rows => {
        for (const row of rows) {
          if (selected.length >= shelfLimit) break
          const id = String(row.item._id)
          if (used.has(id)) continue
          const sellerId = String(row.item.seller?._id || row.item.seller || "unknown")
          if ((sellerCounts.get(sellerId) || 0) >= 2) continue
          selected.push(row.item)
          used.add(id)
          sellerCounts.set(sellerId, (sellerCounts.get(sellerId) || 0) + 1)
        }
      }
      addRows(scored.filter(row => eligible(row) && !used.has(String(row.item._id))).sort(sortBy(scoreKey)))
      const usedPrimaryCount = selected.length
      if (selected.length < limit) {
        addRows(scored.filter(row => !used.has(String(row.item._id))).sort(sortBy(fallbackScoreKey)))
      }
      return { items: selected, usedFallback: selected.length > usedPrimaryCount }
    }
    const recommended = pick(() => true, "recommended").items
    const popularPick = pick(row => row.score.recentActivity >= 1, "popularity", "recommended")
    const promisingPick = pick(row => row.score.ageSinceCreated <= 30, "promising", "recommended")
    const discoverPick = pick(row => row.score.exposure <= 20, "discover", "recommended")
    fallbacks.popular = popularPick.usedFallback
    fallbacks.promising = promisingPick.usedFallback
    fallbacks.discover = discoverPick.usedFallback
    res.set("X-Discovery-Engine", "homepage-shelves-v2-fallback")
    res.json({
      recommended,
      popular: popularPick.items,
      promising: promisingPick.items,
      discover: discoverPick.items,
      fallbacks,
    })
  } catch (err) {
    console.error("Homepage discovery fetch failed:", err)
    res.status(500).json({ message: "Could not load homepage discovery shelves" })
  }
})

// @route GET /api/listings/:id — open a single listing (public: ACTIVE listings only)
router.get("/:id", async (req, res) => {
  try {
    const unavailable = () => res.status(404).json({ message: "Listing not found", code: "LISTING_UNAVAILABLE" })
    if (!mongoose.isValidObjectId(req.params.id)) return unavailable()
    const listing = await Listing.findOne({ _id: req.params.id, status: "Active" })
      .select(PRIVATE_FIELDS)
      .populate("seller", PUBLIC_SELLER_FIELDS)
      .lean()
    if (!listing) return unavailable()
    res.json(listing)
  } catch (err) {
    console.error("Listing fetch failed:", err)
    res.status(500).json({ message: "Could not load listing" })
  }
})

// @route POST /api/listings — create listing (seller only)
router.post("/", protect, upload.array("images", 5), async (req, res) => {
  const files = Array.isArray(req.files) ? req.files : []
  const reject = async (status, message) => {
    await Promise.all(files.map(file => destroyImage(file.filename)))
    return res.status(status).json({ message })
  }
  try {
    let data
    try { data = JSON.parse(req.body?.data) } catch { return reject(400, "Invalid listing data") }
    const { clean, error } = validateNewListing(data)
    if (error) return reject(400, error)
    if (!files.length) return reject(400, "At least one listing photo is required")
    if (files.length > 5) return reject(400, "A listing may contain up to five photos")

    const seller = await User.findById(req.user.id).select("university").lean()
    const listing = await Listing.create({
      ...clean,
      seller: req.user.id,
      image: files[0].path,
      imagePublicId: files[0].filename || "",
      images: files.map(file => ({ url: file.path, publicId: file.filename || "" })),
      universityKey: universityKey(seller?.university),
    })
    const populated = await listing.populate("seller", PUBLIC_SELLER_FIELDS)
    const response = populated.toObject()
    delete response.imagePublicId
    response.images = (response.images || []).map(({ url }) => ({ url }))
    res.status(201).json(response)
  } catch (err) {
    console.error("Listing creation failed:", err)
    await Promise.all(files.map(file => destroyImage(file.filename)))
    res.status(500).json({ message: "Could not create listing" })
  }
})

// @route PUT /api/listings/:id — edit (owner only, protected fields)
router.put("/:id", protect, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "Listing not found" })
    const listing = await Listing.findById(req.params.id)
    if (!listing) return res.status(404).json({ message: "Listing not found" })
    if (listing.seller.toString() !== req.user.id)
      return res.status(403).json({ message: "Not authorized" })

    const allowed = ["title", "desc", "category"]
    if (listing.type === "rent") allowed.push("dailyRate", "maxDays")
    if (listing.type === "product") allowed.push("price", "condition", "stockQuantity")
    if (listing.type === "service") allowed.push("price", "contactDetail", "contactNote")
    const incoming = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {}
    const fields = Object.keys(incoming)
    if (!fields.length) return res.status(400).json({ message: "No changes supplied" })
    const disallowed = fields.filter(key => !allowed.includes(key))
    if (disallowed.length) return res.status(400).json({ message: "Fields cannot be edited: " + disallowed.join(", ") })

    const maxLength = { title: 120, desc: 3000, category: 80, condition: 40, contactDetail: 200, contactNote: 300 }
    for (const key of fields) {
      const value = incoming[key]
      if (["title", "desc", "category"].includes(key)) {
        if (typeof value !== "string" || !value.trim())
          return res.status(400).json({ message: key + " is required" })
        if (value.trim().length > maxLength[key]) return res.status(400).json({ message: key + " is too long" })
        listing[key] = value.trim()
      } else if (["price", "dailyRate", "maxDays", "stockQuantity"].includes(key)) {
        if (typeof value !== "number" || !Number.isFinite(value) || (value <= 0 && key !== "stockQuantity") || (key === "maxDays" && (!Number.isInteger(value) || value > 365)) || (key === "stockQuantity" && (!Number.isInteger(value) || value < 0 || value > 100000)))
          return res.status(400).json({ message: key + " must be a positive number" })
        listing[key] = value
      } else {
        if (typeof value !== "string")
          return res.status(400).json({ message: key + " must be text" })
        if (value.length > maxLength[key]) return res.status(400).json({ message: key + " is too long" })
        listing[key] = value
      }
    }
    const updated = await listing.save()
    res.json(updated)
  } catch (err) {
    console.error("Listing update failed:", err)
    res.status(500).json({ message: "Could not update listing" })
  }
})

// @route DELETE /api/listings/:id — delete (owner only)
router.delete("/:id", protect, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "Listing not found" })
    const listing = await Listing.findById(req.params.id)
    if (!listing) return res.status(404).json({ message: "Listing not found" })
    if (listing.seller.toString() !== req.user.id)
      return res.status(403).json({ message: "Not authorized" })
    const imageIds = [...new Set([listing.imagePublicId, ...(listing.images || []).map(item => item.publicId)].filter(Boolean))]
    await listing.deleteOne()
    await Promise.all(imageIds.map(destroyImage)) // cleanup never blocks the delete
    res.json({ message: "Listing removed" })
  } catch (err) {
    console.error("Listing delete failed:", err)
    res.status(500).json({ message: "Could not remove listing" })
  }
})

export { validateNewListing }
export default router
