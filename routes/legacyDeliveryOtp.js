import express from "express"
import jwt from "jsonwebtoken"
import crypto from "crypto"
import bcrypt from "bcryptjs"
import mongoose from "mongoose"

import Delivery from "../models/Delivery.js"
import Rider from "../models/Rider.js"
import Order from "../models/Order.js"
import CheckoutGroup from "../models/CheckoutGroup.js"
import { getEnvironmentMode } from "../models/Environment.js"
import { notify } from "../services/notify.js"

const router = express.Router()
const asyncRoute = handler => (req, res, next) =>
  Promise.resolve(handler(req, res, next)).catch(err => {
    console.error("Legacy delivery OTP route error:", err)
    if (!res.headersSent) return res.status(500).json({ message: "An internal server error occurred." })
    return next(err)
  })
const MAX_OTP_ATTEMPTS = 5
const OTP_TTL_MS = 30 * 60 * 1000
const OTP_ENCRYPTION_CONTEXT = "silk-road-gh:legacy-delivery-otp:v1"

function authenticatedId(req) {
  try {
    const header = req.headers.authorization
    if (!header?.startsWith("Bearer ") || !process.env.JWT_SECRET) return null
    const token = header.slice(7).trim()
    if (!token) return null
    const decoded = jwt.verify(token, process.env.JWT_SECRET)
    return decoded?.id ? String(decoded.id) : null
  } catch {
    return null
  }
}

function isObjectId(value) {
  return mongoose.isValidObjectId(value)
}

async function approvedRider(riderId) {
  if (!isObjectId(riderId)) return null
  return Rider.findOne({
    _id: riderId,
    isActive: true,
    isApproved: true,
    photoReviewStatus: "approved",
    photoUrl: { $type: "string", $ne: "" },
  })
}

async function paymentIsCleared(order) {
  if (!order || order.paymentStatus !== "escrow_held") return false
  const mode = await getEnvironmentMode()
  if (order.environment === "testing") {
    return mode === "testing" && order.isSimulatedPayment === true
  }
  return mode === "live" && order.isSimulatedPayment !== true
}

function makeOtp() {
  return crypto.randomInt(100000, 1000000).toString()
}

function encryptionKey() {
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    throw new Error("JWT_SECRET must contain at least 32 characters to protect delivery OTPs.")
  }
  return crypto.scryptSync(process.env.JWT_SECRET, OTP_ENCRYPTION_CONTEXT, 32)
}

function encryptOtp(otp) {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv)
  const ciphertext = Buffer.concat([cipher.update(otp, "utf8"), cipher.final()])
  const tag = cipher.getAuthTag()
  return [iv, tag, ciphertext].map(part => part.toString("base64url")).join(".")
}

function decryptOtp(value) {
  const parts = String(value || "").split(".")
  if (parts.length !== 3) throw new Error("Invalid encrypted OTP payload.")
  const [iv, tag, ciphertext] = parts.map(part => Buffer.from(part, "base64url"))
  const decipher = crypto.createDecipheriv("aes-256-gcm", encryptionKey(), iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8")
}

function safeDelivery(delivery) {
  const value = delivery?.toObject ? delivery.toObject() : { ...delivery }
  delete value.otp
  delete value.otpHash
  delete value.otpEncrypted
  delete value.otpExpiresAt
  delete value.otpAttempts
  delete value.otpLocked
  return value
}

function notifyBuyer(req, delivery, otp) {
  if (!delivery.buyer) return
  notify(req.app, {
    recipient: String(delivery.buyer),
    recipientModel: "User",
    type: "delivery_otp_ready",
    title: "Your delivery code is ready",
    message: "Your delivery code is ready. Only give it to the rider once you have your item.",
    deliveryId: String(delivery._id),
    data: {
      deliveryId: String(delivery._id),
      localOrderId: delivery.localOrderId,
      itemTitle: delivery.itemTitle,
    },
    live: { otp },
    aliases: ["delivery_otp"],
    dedupeKey: `delivery_otp_ready:${delivery._id}`,
  })
}

// This router is mounted immediately before the existing deliveries router.
// Calling next() for grouped orders deliberately leaves their established
// GroupFulfillment workflow untouched.
router.put("/:id/delivered", asyncRoute(async (req, res, next) => {
  const riderId = authenticatedId(req)
  if (!riderId) return res.status(401).json({ message: "Not authorized." })

  const rider = await approvedRider(riderId)
  if (!rider) return res.status(403).json({ message: "An approved, active rider account is required." })

  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Delivery not found." })

  const delivery = await Delivery.findById(req.params.id)
  if (!delivery) return res.status(404).json({ message: "Delivery not found." })
  if (String(delivery.rider) !== riderId) return res.status(403).json({ message: "Not your delivery." })
  if (delivery.status !== "picked_up") {
    return res.status(409).json({ message: `Delivery status is ${delivery.status}; it must be picked_up.` })
  }

  // A delivery without a real Order reference must not advance a financial order.
  if (!delivery.order) return res.status(409).json({ message: "This delivery has no valid linked order. Contact support." })
  const order = await Order.findById(delivery.order)
  if (!order) return res.status(409).json({ message: "Associated order not found." })

  if (await CheckoutGroup.exists({ orderIds: delivery.order })) return next()
  if (!(await paymentIsCleared(order))) {
    return res.status(409).json({ message: "This order is not in a valid escrow-held state." })
  }

  const otp = makeOtp()
  const expiresAt = new Date(Date.now() + OTP_TTL_MS)
  const otpHash = await bcrypt.hash(otp, 10)
  const otpEncrypted = encryptOtp(otp)
  const session = await mongoose.startSession()
  let updatedDelivery
  try {
    await session.withTransaction(async () => {
      updatedDelivery = await Delivery.findOneAndUpdate(
        {
          _id: delivery._id,
          rider: riderId,
          status: "picked_up",
          otpHash: null,
        },
        {
          $set: {
            status: "delivered",
            deliveredAt: new Date(),
            otp: null,
            otpHash,
            otpEncrypted,
            otpExpiresAt: expiresAt,
            otpAttempts: 0,
            otpLocked: false,
            otpVerified: false,
          },
        },
        { new: true, session }
      )
      if (!updatedDelivery) throw Object.assign(new Error("Delivery state changed. Refresh and try again."), { statusCode: 409 })

      const updatedOrder = await Order.findOneAndUpdate(
        {
          _id: order._id,
          paymentStatus: "escrow_held",
          fulfillmentStatus: { $nin: ["completed", "cancelled", "disputed"] },
        },
        { $set: { fulfillmentStatus: "delivered_pending_otp" } },
        { new: true, session }
      )
      if (!updatedOrder) throw Object.assign(new Error("Order state changed. Delivery was not advanced."), { statusCode: 409 })
    })
  } catch (err) {
    console.error("Legacy delivery-at-door transaction failed:", err)
    return res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : "Could not safely mark delivery as delivered." })
  } finally {
    await session.endSession()
  }

  notify(req.app, {
    recipient: String(updatedDelivery.seller),
    recipientModel: "User",
    type: "delivery_at_door",
    title: "Package at the door",
    message: "Package delivered. Waiting for buyer OTP confirmation.",
    deliveryId: String(updatedDelivery._id),
    data: { deliveryId: String(updatedDelivery._id), localOrderId: updatedDelivery.localOrderId },
    dedupeKey: `delivery_at_door:${updatedDelivery._id}`,
  })
  notifyBuyer(req, updatedDelivery, otp)

  return res.json({
    delivery: safeDelivery(updatedDelivery),
    localOrderId: updatedDelivery.localOrderId,
    message: "Delivery marked at door. Buyer OTP is now required.",
  })
}))

// Buyer-only OTP recovery. The code is encrypted at rest and is never returned
// to the seller, rider, public delivery response, or stored notification.
router.get("/otp-for-order/:localOrderId", asyncRoute(async (req, res) => {
  const buyerId = authenticatedId(req)
  if (!buyerId) return res.status(401).json({ message: "Buyer authentication required." })

  const order = await Order.findOne({ localOrderId: req.params.localOrderId })
  if (!order) return res.status(404).json({ message: "Order not found." })
  if (!order.buyer || String(order.buyer) !== buyerId) {
    return res.status(403).json({ message: "You are not authorized to view this delivery OTP." })
  }

  const delivery = await Delivery.findOne({
    order: order._id,
    status: "delivered",
    otpEncrypted: { $type: "string", $ne: "" },
    otpExpiresAt: { $gt: new Date() },
    otpLocked: false,
  }).select("+otpEncrypted +otpExpiresAt")

  if (!delivery) return res.json({ otp: null })
  try {
    return res.json({
      otp: decryptOtp(delivery.otpEncrypted),
      expiresAt: delivery.otpExpiresAt,
      deliveryId: String(delivery._id),
      itemTitle: delivery.itemTitle,
    })
  } catch (err) {
    console.error("Delivery OTP decryption failed:", err)
    return res.status(503).json({ message: "Delivery code is temporarily unavailable. Contact support." })
  }
}))

router.put("/:id/confirm-otp", asyncRoute(async (req, res, next) => {
  const riderId = authenticatedId(req)
  if (!riderId) return res.status(401).json({ message: "Not authorized." })

  const suppliedOtp = String(req.body?.otp || "").trim()
  if (!/^\d{6}$/.test(suppliedOtp)) return res.status(400).json({ message: "Enter the six-digit buyer delivery code." })

  const rider = await approvedRider(riderId)
  if (!rider) return res.status(403).json({ message: "An approved, active rider account is required." })
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Delivery not found." })

  const delivery = await Delivery.findById(req.params.id).select("+otpHash")
  if (!delivery) return res.status(404).json({ message: "Delivery not found." })
  if (String(delivery.rider) !== riderId) return res.status(403).json({ message: "Not your delivery." })
  if (delivery.order && await CheckoutGroup.exists({ orderIds: delivery.order })) return next()

  if (delivery.status === "completed") return res.status(409).json({ message: "This delivery has already been completed." })
  if (delivery.status !== "delivered") return res.status(409).json({ message: "Delivery must first be marked delivered." })
  if (delivery.otpLocked || Number(delivery.otpAttempts || 0) >= MAX_OTP_ATTEMPTS) {
    return res.status(429).json({ message: "OTP verification is locked after too many incorrect attempts. Contact support." })
  }
  if (!delivery.otpHash || !delivery.otpExpiresAt || delivery.otpExpiresAt <= new Date()) {
    return res.status(400).json({ message: "No active delivery code exists or the code has expired." })
  }

  // Reserve one attempt atomically before comparing. Parallel guesses cannot
  // bypass the five-attempt cap.
  const attempt = await Delivery.findOneAndUpdate(
    {
      _id: delivery._id,
      rider: riderId,
      status: "delivered",
      otpLocked: false,
      otpAttempts: { $lt: MAX_OTP_ATTEMPTS },
      otpExpiresAt: { $gt: new Date() },
      otpHash: delivery.otpHash,
    },
    { $inc: { otpAttempts: 1 } },
    { new: true }
  ).select("+otpHash")

  if (!attempt) return res.status(409).json({ message: "Delivery code state changed. Refresh and try again." })

  const valid = await bcrypt.compare(suppliedOtp, attempt.otpHash)
  if (!valid) {
    const locked = attempt.otpAttempts >= MAX_OTP_ATTEMPTS
    if (locked) {
      await Delivery.updateOne(
        { _id: attempt._id, status: "delivered", otpHash: attempt.otpHash },
        { $set: { otpLocked: true } }
      )
    }
    return res.status(locked ? 429 : 400).json({
      message: locked ? "OTP verification is locked after too many incorrect attempts. Contact support." : "Incorrect delivery code.",
      attemptsRemaining: Math.max(0, MAX_OTP_ATTEMPTS - attempt.otpAttempts),
    })
  }

  if (!attempt.order) return res.status(409).json({ message: "This delivery has no valid linked order. Contact support." })
  const order = await Order.findById(attempt.order)
  if (!order) return res.status(409).json({ message: "Associated order not found." })
  if (!(await paymentIsCleared(order))) return res.status(409).json({ message: "The order is not in a valid escrow-held state." })

  const completedAt = new Date()
  const session = await mongoose.startSession()
  let completedDelivery
  let completedOrder
  try {
    await session.withTransaction(async () => {
      completedDelivery = await Delivery.findOneAndUpdate(
        {
          _id: attempt._id,
          rider: riderId,
          order: order._id,
          status: "delivered",
          otpHash: attempt.otpHash,
          otpLocked: false,
          otpExpiresAt: { $gt: completedAt },
        },
        {
          $set: {
            status: "completed",
            otpVerified: true,
            completedAt,
            otp: null,
            otpHash: null,
            otpEncrypted: null,
            otpExpiresAt: null,
            otpAttempts: 0,
            otpLocked: false,
          },
        },
        { new: true, session }
      )
      if (!completedDelivery) throw Object.assign(new Error("Delivery code was already used or the delivery changed."), { statusCode: 409 })

      const countPurchase = order.environment === "live" && order.isSimulatedPayment !== true && order.type === "product" && Boolean(order.listing)
      const completionFilter = {
        _id: order._id,
        paymentStatus: "escrow_held",
        fulfillmentStatus: "delivered_pending_otp",
      }
      const completionSet = {
        fulfillmentStatus: "completed",
        completedAt,
        paymentStatus: "release_pending",
        status: "Completed",
      }
      if (countPurchase) {
        completionFilter.discoveryPurchaseCountedAt = null
        completionSet.discoveryPurchaseCountedAt = completedAt
      }
      completedOrder = await Order.findOneAndUpdate(
        completionFilter,
        { $set: completionSet },
        { new: true, session }
      )
      if (!completedOrder) throw Object.assign(new Error("Order state changed; completion was cancelled safely."), { statusCode: 409 })

      if (countPurchase) {
        await Listing.updateOne(
          { _id: order.listing, type: "product" },
          {
            $inc: { "discoveryStats.completedOrders": 1 },
            $set: { "discoveryStats.lastCompletedOrderAt": completedAt, "discoveryStats.updatedAt": completedAt },
          },
          { session }
        )
      }

      await Rider.updateOne(
        { _id: riderId, activeDelivery: attempt._id },
        { $set: { activeDelivery: null } },
        { session }
      )
    })
  } catch (err) {
    console.error("Legacy OTP completion transaction failed:", err)
    return res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : "Could not safely complete this delivery." })
  } finally {
    await session.endSession()
  }

  const orderAmount = Number(completedOrder.amount || 0)
  const platformFee = Number(completedOrder.platformFee || 0)
  const sellerAmount = Number(completedOrder.sellerAmount ?? (orderAmount - platformFee))

  notify(req.app, {
    recipient: String(completedOrder.seller),
    recipientModel: "User",
    type: "sale_completed",
    title: "Sale complete",
    message: "Delivery confirmed. Seller funds are now pending release.",
    deliveryId: String(completedDelivery._id),
    data: {
      deliveryId: String(completedDelivery._id),
      localOrderId: completedOrder.localOrderId,
      itemTitle: completedDelivery.itemTitle,
      deliveryFee: completedDelivery.deliveryFee,
      orderAmount,
      platformFee,
      sellerAmount,
      paymentStatus: "release_pending",
    },
    dedupeKey: `sale_completed:${completedDelivery._id}`,
  })
  notify(req.app, {
    recipient: String(completedOrder.seller),
    recipientModel: "User",
    type: "delivery_completed",
    title: "Delivery confirmed",
    message: "Delivery confirmed via OTP.",
    deliveryId: String(completedDelivery._id),
    data: { deliveryId: String(completedDelivery._id), deliveryFee: completedDelivery.deliveryFee, orderAmount, sellerAmount, paymentStatus: "release_pending" },
    dedupeKey: `delivery_completed:${completedDelivery._id}`,
  })
  notify(req.app, {
    recipient: riderId,
    recipientModel: "Rider",
    type: "delivery_completed",
    title: "Delivery confirmed",
    message: "The buyer confirmed delivery. Thank you!",
    deliveryId: String(completedDelivery._id),
    data: { deliveryId: String(completedDelivery._id), itemTitle: completedDelivery.itemTitle, deliveryFee: completedDelivery.deliveryFee },
    dedupeKey: `delivery_completed:${completedDelivery._id}`,
  })
  if (completedOrder.buyer) {
    notify(req.app, {
      recipient: String(completedOrder.buyer),
      recipientModel: "User",
      type: "delivery_completed",
      title: "Delivery confirmed",
      message: "Delivery confirmed successfully.",
      deliveryId: String(completedDelivery._id),
      data: { deliveryId: String(completedDelivery._id), localOrderId: completedOrder.localOrderId, itemTitle: completedDelivery.itemTitle, orderAmount, paymentStatus: "release_pending" },
      dedupeKey: `buyer_delivery_completed:${completedDelivery._id}`,
    })
  }

  return res.json({
    delivery: safeDelivery(completedDelivery),
    order: completedOrder,
    message: "Delivery confirmed. The order is complete and funds are pending release.",
  })
}))

export default router

