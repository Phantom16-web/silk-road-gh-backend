import express from "express"
import mongoose from "mongoose"
import GeneralServiceRequest from "../models/GeneralServiceRequest.js"
import protect from "../middleware/auth.js"

const router = express.Router()
router.use(protect)

const text = (value, max) => typeof value === "string" && value.trim().length > 0 && value.trim().length <= max
const numberOrNull = value => value === "" || value === null || value === undefined ? null : Number(value)
const safeUser = user => user ? {
  _id: user._id, name: user.name, university: user.university || "",
  profileImage: user.profileImage || null, bio: user.bio || "",
  sellerRating: Number(user.sellerRating || 0),
  sellerReviewCount: Number(user.sellerReviewCount || 0),
} : null

function publicRequest(doc) {
  const value = doc.toObject ? doc.toObject() : doc
  return {
    ...value,
    requester: safeUser(value.requester),
    responses: (value.responses || []).map(r => ({ ...r, provider: safeUser(r.provider) })),
    hiddenBy: undefined,
    reports: undefined,
  }
}

async function expireOldRequests() {
  await GeneralServiceRequest.updateMany(
    { status: { $in: ["open", "responses_received", "in_discussion"] }, expiresAt: { $lte: new Date() } },
    { $set: { status: "expired" } }
  )
}

// GET /api/general-requests — authenticated discovery feed, paginated.
router.get("/", async (req, res) => {
  try {
    await expireOldRequests()
    const page = Math.max(1, Math.min(1000, Number.parseInt(req.query.page, 10) || 1))
    const limit = Math.max(1, Math.min(15, Number.parseInt(req.query.limit, 10) || 12))
    const filter = {
      status: { $in: ["open", "responses_received", "in_discussion"] },
      requester: { $ne: req.user.id },
      hiddenBy: { $ne: req.user.id },
      expiresAt: { $gt: new Date() },
    }
    if (req.query.category && req.query.category !== "All") filter.category = String(req.query.category).slice(0, 80)
    const requests = await GeneralServiceRequest.find(filter)
      .populate("requester", "name university profileImage bio sellerRating sellerReviewCount")
      .populate("responses.provider", "name university profileImage bio sellerRating sellerReviewCount")
      .select("-reports -hiddenBy")
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean()
    res.json({ requests: requests.map(request => ({
      ...publicRequest(request),
      viewerHasResponded: (request.responses || []).some(response => String(response.provider?._id || response.provider) === String(req.user.id)),
    })), page, limit, hasMore: requests.length === limit })
  } catch (error) {
    console.error("General request feed failed:", error)
    res.status(500).json({ message: "Could not load general requests." })
  }
})

// GET /api/general-requests/mine?role=requester|respondent|hidden
router.get("/mine", async (req, res) => {
  try {
    await expireOldRequests()
    const role = ["requester", "respondent", "hidden"].includes(req.query.role) ? req.query.role : "requester"
    const filter = role === "requester" ? { requester: req.user.id }
      : role === "hidden" ? { hiddenBy: req.user.id }
      : { "responses.provider": req.user.id }
    const requests = await GeneralServiceRequest.find(filter)
      .populate("requester", "name university profileImage bio sellerRating sellerReviewCount")
      .populate("responses.provider", "name university profileImage bio sellerRating sellerReviewCount")
      .select("-reports -hiddenBy")
      .sort({ updatedAt: -1 })
      .limit(50)
      .lean()
    const scoped = role === "respondent"
      ? requests.map(request => ({ ...request, responses: (request.responses || []).filter(response => String(response.provider?._id || response.provider) === String(req.user.id)) }))
      : requests
    res.json({ requests: scoped.map(publicRequest) })
  } catch (error) {
    res.status(500).json({ message: "Could not load your general requests." })
  }
})

// POST /api/general-requests — seven-day request; no automatic renewal.
router.post("/", async (req, res) => {
  try {
    const { title, description, category, location = "", budgetMin, budgetMax } = req.body || {}
    if (!text(title, 120) || !text(description, 2000) || !text(category, 80))
      return res.status(400).json({ message: "Add a title, a clear description, and a category." })
    const min = numberOrNull(budgetMin), max = numberOrNull(budgetMax)
    if ((min !== null && (!Number.isFinite(min) || min < 0)) || (max !== null && (!Number.isFinite(max) || max < 0)) || (min !== null && max !== null && max < min))
      return res.status(400).json({ message: "Enter a valid budget range." })
    if (typeof location !== "string" || location.length > 160) return res.status(400).json({ message: "Location is too long." })
    const request = await GeneralServiceRequest.create({
      requester: req.user.id, title: title.trim(), description: description.trim(),
      category: category.trim(), location: location.trim(), budgetMin: min, budgetMax: max,
      expiresAt: new Date(Date.now() + 7 * 86400000),
    })
    const populated = await request.populate("requester", "name university profileImage bio sellerRating sellerReviewCount")
    res.status(201).json({ request: publicRequest(populated) })
  } catch (error) {
    console.error("General request creation failed:", error)
    res.status(500).json({ message: "Could not publish your request." })
  }
})

// POST /:id/respond — every authenticated account may respond except the requester.
router.post("/:id/respond", async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "Request not found." })
    const { introduction, quoteGhs, message = "" } = req.body || {}
    const quote = numberOrNull(quoteGhs)
    if (!text(introduction, 1000) || (quote !== null && (!Number.isFinite(quote) || quote < 0)) || typeof message !== "string" || message.length > 1500)
      return res.status(400).json({ message: "Add a short introduction and a valid optional quote." })
    const request = await GeneralServiceRequest.findById(req.params.id).select("requester expiresAt status")
    if (!request || request.expiresAt <= new Date() || !["open", "responses_received", "in_discussion"].includes(request.status))
      return res.status(404).json({ message: "This request is no longer accepting responses." })
    if (String(request.requester) === req.user.id) return res.status(403).json({ message: "You cannot respond to your own request." })
    const updated = await GeneralServiceRequest.findOneAndUpdate(
      { _id: request._id, expiresAt: { $gt: new Date() }, status: { $in: ["open", "responses_received", "in_discussion"] }, "responses.provider": { $ne: req.user.id } },
      { $push: { responses: { provider: req.user.id, introduction: introduction.trim(), quoteGhs: quote, message: message.trim() } }, $set: { status: "responses_received" } },
      { new: true }
    )
    if (!updated) return res.status(409).json({ message: "You have already responded or this request is no longer open." })
    res.status(201).json({ message: "Your response has been sent. The requester can review it and discuss the terms." })
  } catch (error) {
    res.status(500).json({ message: "Could not send your response." })
  }
})

// PATCH /:id/responses/:responseId — requester and respondent may negotiate before acceptance.
router.patch("/:id/responses/:responseId", async (req, res) => {
  try {
    if (![req.params.id, req.params.responseId].every(mongoose.isValidObjectId)) return res.status(404).json({ message: "Response not found." })
    const request = await GeneralServiceRequest.findById(req.params.id)
    if (!request || request.expiresAt <= new Date() || request.status === "filled" || request.status === "cancelled" || request.status === "expired")
      return res.status(409).json({ message: "This request is no longer open for negotiation." })
    const response = request.responses.id(req.params.responseId)
    if (!response) return res.status(404).json({ message: "Response not found." })
    const isRequester = String(request.requester) === req.user.id
    const isProvider = String(response.provider) === req.user.id
    if (!isRequester && !isProvider) return res.status(403).json({ message: "Not authorized." })
    if (req.body?.quoteGhs !== undefined) {
      const quote = numberOrNull(req.body.quoteGhs)
      if (quote !== null && (!Number.isFinite(quote) || quote < 0)) return res.status(400).json({ message: "Enter a valid quote." })
      response.quoteGhs = quote
    }
    if (req.body?.message !== undefined) {
      if (typeof req.body.message !== "string" || req.body.message.length > 1500) return res.status(400).json({ message: "Message is too long." })
      response.message = req.body.message.trim()
    }
    response.status = "in_discussion"
    response.updatedAt = new Date()
    request.status = "in_discussion"
    await request.save()
    res.json({ message: "Discussion updated. The latest terms are not locked until the requester accepts them." })
  } catch (error) {
    res.status(500).json({ message: "Could not update the discussion." })
  }
})

// POST /:id/accept/:responseId — locks the last quoted terms and closes other responses.
router.post("/:id/accept/:responseId", async (req, res) => {
  try {
    if (![req.params.id, req.params.responseId].every(mongoose.isValidObjectId)) return res.status(404).json({ message: "Response not found." })
    const request = await GeneralServiceRequest.findById(req.params.id)
    if (!request || String(request.requester) !== req.user.id) return res.status(404).json({ message: "Request not found." })
    if (!["open", "responses_received", "in_discussion"].includes(request.status) || request.expiresAt <= new Date()) return res.status(409).json({ message: "This request can no longer be filled." })
    const response = request.responses.id(req.params.responseId)
    if (!response || !["submitted", "in_discussion"].includes(response.status)) return res.status(404).json({ message: "Available response not found." })
    response.status = "accepted"
    response.termsAcceptedAt = new Date()
    request.chosenResponseId = response._id
    request.agreedTerms = { quoteGhs: response.quoteGhs, message: response.message || response.introduction, acceptedAt: new Date() }
    request.status = "filled"
    request.responses.forEach(item => { if (String(item._id) !== String(response._id) && item.status !== "withdrawn") item.status = "not_selected" })
    await request.save()
    res.json({ message: "Provider selected and the quoted terms are now locked. This records an agreement only; it does not create a paid booking or escrow protection." })
  } catch (error) {
    res.status(500).json({ message: "Could not accept this response." })
  }
})

// POST /:id/close — requester may close early.
router.post("/:id/close", async (req, res) => {
  try {
    const request = await GeneralServiceRequest.findById(req.params.id)
    if (!request || String(request.requester) !== req.user.id) return res.status(404).json({ message: "Request not found." })
    if (["filled", "cancelled", "expired"].includes(request.status)) return res.status(409).json({ message: "This request is already closed." })
    request.status = "cancelled"
    await request.save()
    res.json({ message: "Request closed." })
  } catch (error) {
    res.status(500).json({ message: "Could not close this request." })
  }
})

// POST /:id/hide — persistent per-user feed preference.
router.post("/:id/hide", async (req, res) => {
  try {
    const request = await GeneralServiceRequest.findById(req.params.id)
    if (!request) return res.status(404).json({ message: "Request not found." })
    if (String(request.requester) === req.user.id) return res.status(400).json({ message: "You cannot hide your own request." })
    await GeneralServiceRequest.updateOne({ _id: request._id }, { $addToSet: { hiddenBy: req.user.id } })
    res.json({ message: "Request hidden from your feed." })
  } catch (error) {
    res.status(500).json({ message: "Could not hide this request." })
  }
})

router.post("/:id/unhide", async (req, res) => {
  try {
    await GeneralServiceRequest.updateOne({ _id: req.params.id }, { $pull: { hiddenBy: req.user.id } })
    res.json({ message: "Request restored to your feed." })
  } catch (error) {
    res.status(500).json({ message: "Could not restore this request." })
  }
})

// POST /:id/report — records a moderation report and hides it for the reporter.
router.post("/:id/report", async (req, res) => {
  try {
    const request = await GeneralServiceRequest.findById(req.params.id)
    if (!request) return res.status(404).json({ message: "Request not found." })
    if (String(request.requester) === req.user.id) return res.status(400).json({ message: "You cannot report your own request." })
    const allowed = ["spam", "scam", "inappropriate", "personal_information", "other"]
    if (!allowed.includes(req.body?.reason)) return res.status(400).json({ message: "Choose a report reason." })
    if (request.reports.some(r => String(r.reporter) === req.user.id)) return res.status(409).json({ message: "You have already reported this request." })
    request.reports.push({ reporter: req.user.id, reason: req.body.reason, details: typeof req.body.details === "string" ? req.body.details.slice(0, 1000) : "" })
    request.hiddenBy.addToSet(req.user.id)
    await request.save()
    res.status(201).json({ message: "Report submitted. This request is hidden from your feed while it is reviewed." })
  } catch (error) {
    res.status(500).json({ message: "Could not submit the report." })
  }
})

export default router
