import mongoose from "mongoose"
import RentalReservation from "../models/RentalReservation.js";
import { reclaimExpiredReservation } from "../services/rentalReservation.js";

import express from "express"
import jwt from "jsonwebtoken"

import Order from "../models/Order.js"
import RentalItemLock from "../models/RentalItemLock.js"
import { getEnvironmentMode } from "../models/Environment.js"
import { getPaymentMode } from "../models/PaymentSettings.js"
import Listing from "../models/Listing.js"
import protect from "../middleware/auth.js"
import {
  requireAdminAuth,
  requirePermission,
} from "../middleware/adminAuth.js"

const router = express.Router()

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────

function pushToSeller(req, sellerId, data) {
  try {
    const io = req.app.get("io")
    const sellerSockets = req.app.get("sellerSockets")
    const queueNotif = req.app.get("queueNotification")

    if (!io || !sellerSockets || !sellerId) return

    const sockets = sellerSockets.get(String(sellerId))

    if (!sockets || sockets.size === 0) {
      if (queueNotif) {
        queueNotif(String(sellerId), "new_order", data)
      }
      return
    }

    sockets.forEach((socketId) => {
      io.to(socketId).emit("new_order", data)
    })
  } catch (err) {
    console.error("pushToSeller error:", err.message)
  }
}

function getOptionalBuyerId(req) {
  try {
    const header = req.headers.authorization

    if (!header?.startsWith("Bearer ")) return null

    const token = header.split(" ")[1]
    const decoded = jwt.verify(token, process.env.JWT_SECRET)

    return decoded.id || null
  } catch {
    return null
  }
}

function isMongoId(value) {
  return value && /^[a-f\d]{24}$/i.test(String(value))
}

function amountsMatch(a, b) {
  return (
    Math.round(Number(a || 0) * 100) ===
    Math.round(Number(b || 0) * 100)
  )
}

function calculateListingAmount(listing, rentalDays) {
  if (!listing) return null

  if (listing.type === "rent") {
    const days = Number(rentalDays)

    if (!Number.isFinite(days) || days <= 0) return null
    if (listing.maxDays && days > Number(listing.maxDays)) return null

    const dailyRate = Number(listing.dailyRate)

    if (!Number.isFinite(dailyRate) || dailyRate < 0) return null

    return dailyRate * days
  }

  const price = Number(listing.price)

  if (!Number.isFinite(price) || price < 0) return null

  return price
}

function calculatePlatformFee(amount) {
  return Math.round(Number(amount || 0) * 0.08)
}

function canCancelOrder(order) {
  if (!order || order.cancelled) return false

  if (
    order.fulfillmentStatus === "completed" ||
    order.paymentStatus === "released" ||
    order.paymentStatus === "refunded" ||
    order.paymentStatus === "release_pending" ||
    order.paymentStatus === "refund_pending" ||
    order.paymentStatus === "disputed" ||
    order.fulfillmentStatus === "disputed"
  ) {
    return false
  }

  return true
}

// ─────────────────────────────────────────────────────────────────────────────
// CREATE ORDER
// POST /api/orders
// Creating an order does not mean payment happened.
// ─────────────────────────────────────────────────────────────────────────────

router.post("/", async (req, res) => {
  try {
    const {
      listingId,
      sellerId: suppliedSellerId,
      localOrderId,
      type,
      amount: clientAmount,
      location,
      landmark,
      extraInfo,
      contactInfo,
      payerName,
      payerPhone,
      promoCode,
      discount,
      deliveryMethod,
      rentalDays,
      reservationId,
    } = req.body


    if (!listingId || !isMongoId(listingId)) {
      return res.status(400).json({
        message: "A valid listing is required to create an order.",
      })
    }

    const listing = await Listing.findById(listingId).select(
      "seller title image type price dailyRate maxDays status"
    )

    if (!listing) {
      return res.status(404).json({ message: "Listing not found." })
    }

    if (listing.status !== "Active") {
      return res.status(400).json({
        message: "This listing is no longer available.",
      })
    }

    // Services must be booked and accepted before any order can exist.
    // The authenticated service-request route creates these orders instead.
    if (listing.type === "service") {
      return res.status(409).json({message:"Use an accepted service request to begin checkout."})
    }

    const resolvedSellerId = String(listing.seller)

    if (
      suppliedSellerId &&
      String(suppliedSellerId) !== resolvedSellerId
    ) {
      return res.status(400).json({
        message: "The selected seller does not match the listing.",
      })
    }

    const authoritativeAmount = calculateListingAmount(listing, rentalDays)

    if (authoritativeAmount === null) {
      return res.status(400).json({
        message:
          listing.type === "rent"
            ? "Valid rental days are required."
            : "This listing does not currently have a valid price.",
      })
    }

    if (
      clientAmount !== undefined &&
      clientAmount !== null &&
      !amountsMatch(clientAmount, authoritativeAmount)
    ) {
      return res.status(400).json({
        message: "The order amount does not match the listing price.",
        expectedAmount: authoritativeAmount,
      })
    }

    let requestedDiscount = Number(discount || 0)

    if (!Number.isFinite(requestedDiscount) || requestedDiscount < 0) {
      requestedDiscount = 0
    }

    requestedDiscount = Math.min(requestedDiscount, authoritativeAmount)

    const finalPayableAmount = authoritativeAmount - requestedDiscount
    const platformFee = calculatePlatformFee(finalPayableAmount)
    const sellerAmount = finalPayableAmount - platformFee
    const buyerId = getOptionalBuyerId(req)

    // Assign the mode on the server; never trust a client-supplied environment.
    // A database lookup failure stops order creation rather than guessing.
    const environment = await getEnvironmentMode()
    const ownerPaymentMode = await getPaymentMode()
    const selectedPaymentMethod = ownerPaymentMode === "paystack" ? "paystack" : "manual_momo"

    if (selectedPaymentMethod === "paystack") {
      const key = process.env.PAYSTACK_SECRET_KEY || ""
      const keyMatchesMode = environment === "testing" ? key.startsWith("sk_test_") : key.startsWith("sk_live_")
      if (process.env.ENABLE_HYBRID_PAYSTACK !== "true" || !keyMatchesMode) {
        return res.status(503).json({ message: "Paystack key environment does not match the marketplace environment. Ask the Owner to correct the payment configuration." })
      }
    }

    // Match grouped product checkout: Paystack Testing Mode is a server-side
    // simulation, not a real charge and not an Owner-reviewed payment.
    const simulateRentalPayment =
      listing.type === "rent" &&
      environment === "testing" &&
      selectedPaymentMethod === "paystack"
    const simulatedAt = simulateRentalPayment ? new Date() : null

    const orderData = {
      environment,
      buyer: buyerId || null,
      seller: resolvedSellerId,
      listing: listing._id,
      localOrderId: localOrderId || null,
      type: type || listing.type || "product",
      amount: finalPayableAmount,
      platformFee,
      sellerAmount,
      discount: requestedDiscount,
      location: location || null,
      landmark: landmark || null,
      extraInfo: extraInfo || null,
      contactInfo: contactInfo || null,
      payerName: payerName || null,
      payerPhone: payerPhone || null,
      promoCode: promoCode || null,
      deliveryMethod: deliveryMethod || "pickup",
      paymentMethod: selectedPaymentMethod,
      paymentStatus: simulateRentalPayment ? "escrow_held" : "pending",
      fulfillmentStatus: simulateRentalPayment ? "awaiting_delivery" : "pending_payment",
      status: simulateRentalPayment ? "In Test Escrow" : "Pending Confirmation",
      isSimulatedPayment: simulateRentalPayment,
      ...(simulateRentalPayment ? { simulatedPaymentAt: simulatedAt, paymentVerifiedAt: null } : {}),
      rentalDays: listing.type === "rent" ? Number(rentalDays) : null,
    }
    let order;
    if (listing.type === "rent") {
      if (!buyerId || !isMongoId(reservationId)) return res.status(400).json({message:"Sign in and reserve this rental before checkout."});
      // All three operations are committed together. A crash cannot strand a claimed reservation.
      const session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          const reservation = await RentalReservation.findOne({
            _id: reservationId, listing: listing._id, renter: buyerId,
            environment, state: "reserved", order: null, expiresAt: { $gt: new Date() }
          }).session(session);
          if (!reservation) throw Object.assign(new Error("Reservation unavailable or expired."), {status:409});
          if (await RentalItemLock.exists({listing:listing._id}).session(session)) throw Object.assign(new Error("Item is already rented."), {status:409});
          const created = await Order.create([orderData], {session});
          order = created[0];
          const updated = await RentalReservation.updateOne({
            _id: reservation._id, state:"reserved", order:null, expiresAt:{$gt:new Date()}
          }, {$set:{state:"payment_pending",order:order._id}}, {session});
          if (updated.modifiedCount !== 1) throw Object.assign(new Error("Reservation already claimed."), {status:409});
        });
      } finally { await session.endSession(); }
    } else {
      order = await Order.create(orderData);
    }

    pushToSeller(req, resolvedSellerId, {
      orderId: localOrderId || String(order._id),
      databaseOrderId: String(order._id),
      itemTitle: listing.title || "Item",
      itemImage: listing.image || null,
      amount: finalPayableAmount,
      buyerName: payerName || "A buyer",
      buyerContact: contactInfo || payerPhone || "",
      location: location || null,
      landmark: landmark || null,
      paymentMethod: selectedPaymentMethod,
      paymentStatus: order.paymentStatus,
      environment,
      orderStatus: order.status,
      deliveryMethod: deliveryMethod || "pickup",
      discount: requestedDiscount,
      promoCode: promoCode || null,
    })

    console.log(
      `Order ${order._id} created | amount ₵${finalPayableAmount} | ` +
      `payment ${selectedPaymentMethod} | state ${order.paymentStatus}${order.isSimulatedPayment ? " (simulated)" : ""}`
    )

    return res.status(201).json({
      orderId: String(order._id),
      paymentRequired: order.paymentStatus === "pending",
      simulatedPayment: order.isSimulatedPayment === true,
      paymentStatus: order.paymentStatus,
      environment: order.environment,
      fulfillmentStatus: order.fulfillmentStatus,
      order,
    })
  } catch (err) {
    console.error("Create order error:", err)

    return res.status(err.status || (err.code === 11000 ? 409 : 500)).json({
      message: err.status ? err.message : err.code === 11000 ? "Reservation conflict; retry safely." : "Unable to create order.",
    })
  }
})

// ─────────────────────────────────────────────────────────────────────────────
// AUTOMATIC TEST RENTAL SETTLEMENT
// POST /api/orders/:id/simulate-test-rental
// Buyer-triggered but strictly server-authorized: testing mode + own Paystack
// rental order only. No provider call and no real Payment record are created.
// ─────────────────────────────────────────────────────────────────────────────
router.post("/:id/simulate-test-rental", protect, async (req, res) => {
  try {
    if (!isMongoId(req.params.id)) return res.status(400).json({ message: "Invalid rental order." })
    const mode = await getEnvironmentMode()
    if (mode !== "testing") return res.status(409).json({ message: "Automatic simulation is available only in Testing Mode." })

    const filter = {
      _id: req.params.id,
      buyer: req.user.id,
      type: "rent",
      environment: "testing",
      paymentMethod: "paystack",
      paymentStatus: "pending",
      isSimulatedPayment: { $ne: true },
      cancelled: { $ne: true },
    }
    const now = new Date()
    const updated = await Order.findOneAndUpdate(filter, {
      $set: {
        isSimulatedPayment: true,
        simulatedPaymentAt: now,
        paymentStatus: "escrow_held",
        fulfillmentStatus: "awaiting_delivery",
        status: "In Test Escrow",
        paymentVerifiedAt: null,
      },
    }, { new: true })

    if (updated) return res.json({ simulated: true, paymentStatus: updated.paymentStatus, order: updated })

    const existing = await Order.findOne({ _id: req.params.id, buyer: req.user.id, type: "rent" })
    if (!existing) return res.status(404).json({ message: "Rental order not found." })
    if (existing.environment === "testing" && existing.paymentMethod === "paystack" && existing.paymentStatus === "escrow_held" && existing.isSimulatedPayment === true && !existing.cancelled) {
      return res.json({ simulated: true, alreadySimulated: true, paymentStatus: existing.paymentStatus, order: existing })
    }
    return res.status(409).json({ message: "This rental order is not eligible for automatic test settlement." })
  } catch (err) {
    console.error("Automatic test rental settlement failed:", err)
    return res.status(503).json({ message: "Could not complete the test payment simulation. Please retry shortly." })
  }
})

// ─────────────────────────────────────────────────────────────────────────────
// GET MY ORDERS
// GET /api/orders/my
// ─────────────────────────────────────────────────────────────────────────────

router.get("/my", protect, async (req, res) => {
  try {
    const orders = await Order.find({ buyer: req.user.id })
      .populate("listing", "title image type price dailyRate")
      .populate("seller", "name")
      .sort({ createdAt: -1 })

    return res.json(orders)
  } catch (err) {
    console.error("Get buyer orders error:", err)

    return res.status(500).json({
      message: "Unable to retrieve orders.",
    })
  }
})

// ─────────────────────────────────────────────────────────────────────────────
// GET SELLING ORDERS
// GET /api/orders/selling
// ─────────────────────────────────────────────────────────────────────────────

router.get("/selling", protect, async (req, res) => {
  try {
    const orders = await Order.find({ seller: req.user.id })
      .populate("listing", "title image type price dailyRate")
      .populate("buyer", "name phone")
      .sort({ createdAt: -1 })

    return res.json(orders)
  } catch (err) {
    console.error("Get seller orders error:", err)

    return res.status(500).json({
      message: "Unable to retrieve selling orders.",
    })
  }
})

// ─────────────────────────────────────────────────────────────────────────────
// SELLER ABANDONED-ORDER CLEANUP
// Soft-dismiss only. Financial and audit records are never hard-deleted.
// Includes terminal failed/cancelled orders and unfinished TEST checkouts.
// A pending checkout is eligible only while it is explicitly in the testing
// environment, still pending_payment, and has no verified payment. Live
// pending payments, active fulfilment, escrow, refunds, payouts and disputes
// are protected. If a dismissed test checkout later verifies, its payment and
// fulfilment state can advance normally and the active order can reappear.
// ─────────────────────────────────────────────────────────────────────────────

const abandonedSellerOrderFilter = sellerId => ({
  seller: sellerId,
  sellerDismissedAt: null,
  $or: [
    {
      paymentStatus: "failed",
      fulfillmentStatus: { $nin: ["paid", "awaiting_delivery", "delivery_in_progress", "delivered_pending_otp", "completed", "disputed"] },
    },
    {
      paymentStatus: "refunded",
      $or: [{ cancelled: true }, { fulfillmentStatus: "cancelled" }],
      fulfillmentStatus: { $nin: ["paid", "awaiting_delivery", "delivery_in_progress", "delivered_pending_otp", "completed", "disputed"] },
    },
    {
      environment: "testing",
      paymentStatus: "pending",
      fulfillmentStatus: "pending_payment",
      paymentVerifiedAt: null,
      isSimulatedPayment: { $ne: true },
      cancelled: { $ne: true },
    },
  ],
})

router.post("/:id/dismiss-abandoned", protect, async (req, res) => {
  try {
    if (!isMongoId(req.params.id)) return res.status(400).json({ message: "Invalid order." })
    const order = await Order.findOne(abandonedSellerOrderFilter(req.user.id)).where("_id").equals(req.params.id)
    if (!order) return res.status(409).json({ message: "This order is not eligible for seller cleanup. Live pending payments, active fulfilment, escrow, refunds in progress, payouts, and disputes are protected." })
    order.sellerDismissedAt = new Date()
    order.sellerDismissedBy = req.user.id
    await order.save()
    return res.json({ dismissed: true, orderId: String(order._id), message: "Order cleared from your workspace. The transaction record remains intact." })
  } catch (err) {
    console.error("Dismiss abandoned seller order error:", err)
    return res.status(500).json({ message: "Unable to clear this order." })
  }
})

router.post("/dismiss-abandoned", protect, async (req, res) => {
  try {
    const result = await Order.updateMany(abandonedSellerOrderFilter(req.user.id), {
      $set: { sellerDismissedAt: new Date(), sellerDismissedBy: req.user.id },
    })
    return res.json({ dismissedCount: result.modifiedCount || 0, message: "Eligible abandoned orders cleared from your workspace. Financial records were preserved." })
  } catch (err) {
    console.error("Bulk dismiss abandoned seller orders error:", err)
    return res.status(500).json({ message: "Unable to clear abandoned orders." })
  }
})

// ─────────────────────────────────────────────────────────────────────────────
// GET ALL ORDERS
// GET /api/orders/all
// Admin only; requires view_orders permission.
// ─────────────────────────────────────────────────────────────────────────────

router.get(
  "/all",
  requireAdminAuth,
  requirePermission("view_orders"),
  async (req, res) => {
    try {
      const orders = await Order.find()
        .populate("listing", "title image type")
        .populate("buyer", "name email")
        .populate("seller", "name email")
        .sort({ createdAt: -1 })
        .lean()

      return res.json(orders)
    } catch (err) {
      console.error("Get all orders error:", err.message)

      return res.status(500).json({
        message: "Unable to retrieve orders.",
      })
    }
  }
)

// ─────────────────────────────────────────────────────────────────────────────
// GET ORDER BY LOCAL ID
// GET /api/orders/by-local-id/:localOrderId
// ─────────────────────────────────────────────────────────────────────────────

router.get("/by-local-id/:localOrderId", async (req, res) => {
  try {
    const { localOrderId } = req.params

    if (!localOrderId) {
      return res.status(400).json({ message: "ID required." })
    }

    const order = await Order.findOne({ localOrderId })
      .populate("listing", "title image")
      .populate("seller", "name")

    if (!order) {
      return res.status(404).json({ message: "Order not found." })
    }

    // Keep public tracking useful without exposing private delivery details.
    const requesterId = getOptionalBuyerId(req)
    const isBuyer =
      requesterId &&
      order.buyer &&
      String(order.buyer) === String(requesterId)
    const isSeller =
      requesterId &&
      order.seller &&
      String(order.seller._id || order.seller) === String(requesterId)

    const response = {
      _id: order._id.toString(),
      localOrderId: order.localOrderId,
      amount: order.amount,
      status: order.status,
      paymentStatus: order.paymentStatus,
      fulfillmentStatus: order.fulfillmentStatus,
      paymentMethod: order.paymentMethod,
      environment: order.environment || "live",
      deliveryMethod: order.deliveryMethod,
      createdAt: order.createdAt,
      listing: order.listing,
      seller: order.seller,
    }

    if (isBuyer || isSeller) {
      response.location = order.location
      response.landmark = order.landmark
      response.payerName = order.payerName
    }

    return res.json(response)
  } catch (err) {
    console.error("Get order by local ID error:", err)

    return res.status(500).json({
      message: "Unable to retrieve order.",
    })
  }
})

// ─────────────────────────────────────────────────────────────────────────────
// LEGACY PAYMENT CONFIRMATION — RETIRED
// ─────────────────────────────────────────────────────────────────────────────

router.put("/confirm-by-ref", protect, async (req, res) => {
  return res.status(410).json({
    message:
      "This confirmation method has been retired. Payment must be verified through the payment system.",
    code: "PAYMENT_CONFIRMATION_MOVED",
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// LEGACY DIRECT DELIVERY CONFIRMATION — RETIRED
// ─────────────────────────────────────────────────────────────────────────────

router.put("/:id/confirm-delivery", protect, async (req, res) => {
  return res.status(410).json({
    message:
      "Direct order completion has been retired. Delivery must be confirmed through the delivery OTP process.",
    code: "DIRECT_DELIVERY_CONFIRMATION_MOVED",
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// CANCEL ORDER
// Pending payment → failed
// Escrow held → refund_pending
// Released/refund pending/disputed → cannot cancel here
// ─────────────────────────────────────────────────────────────────────────────

router.put("/:id/cancel", protect, async (req, res) => {
  try {
    const order = await Order.findById(req.params.id)

    if (!order) {
      return res.status(404).json({ message: "Order not found." })
    }

    const userId = String(req.user.id)
    const isBuyer = order.buyer && String(order.buyer) === userId
    const isSeller = order.seller && String(order.seller) === userId

    if (!isBuyer && !isSeller) {
      return res.status(403).json({
        message: "You are not authorized to cancel this order.",
      })
    }

    if (!canCancelOrder(order)) {
      return res.status(400).json({
        message: "This order can no longer be cancelled.",
      })
    }

    if (order.paymentStatus === "pending") {
      order.paymentStatus = "failed"
    }

    if (order.paymentStatus === "escrow_held") {
      order.paymentStatus = "refund_pending"
    }

    order.status = "Cancelled"
    order.fulfillmentStatus = "cancelled"
    order.cancelled = true
    order.cancelledAt = new Date()

    await order.save()

    return res.json({
      message:
        order.paymentStatus === "refund_pending"
          ? (order.environment === "testing" ? "Test order cancelled. No real refund is due." : "Order cancelled. Refund processing is pending.")
          : "Order cancelled.",
      order,
    })
  } catch (err) {
    console.error("Cancel order error:", err)

    return res.status(500).json({
      message: "Unable to cancel order.",
    })
  }
})

// ─────────────────────────────────────────────────────────────────────────────
// CONFIRM RENTAL RETURN
// PUT /api/orders/:id/confirm-return
// Completing a return does not automatically release money.
// ─────────────────────────────────────────────────────────────────────────────

router.put("/:id/confirm-return", protect, async (req, res) => {
  try {
    const order = await Order.findById(req.params.id)

    if (!order) {
      return res.status(404).json({ message: "Order not found." })
    }

    const userId = String(req.user.id)
    const isBuyer = order.buyer && String(order.buyer) === userId
    const isSeller = order.seller && String(order.seller) === userId

    if (!isBuyer && !isSeller) {
      return res.status(403).json({
        message: "You are not authorized to confirm this return.",
      })
    }

    if (
      order.cancelled ||
      order.fulfillmentStatus === "cancelled" ||
      order.paymentStatus === "refunded" ||
      order.paymentStatus === "disputed" ||
      order.fulfillmentStatus === "disputed"
    ) {
      return res.status(400).json({
        message:
          "This transaction cannot accept a return confirmation.",
      })
    }

    const { role } = req.body

    if (role === "renter" && isBuyer) {
      order.renterConfirmed = true
    } else if (role === "lender" && isSeller) {
      order.lenderConfirmed = true
    } else {
      return res.status(403).json({
        message: "Invalid return confirmation role.",
      })
    }

    if (order.renterConfirmed && order.lenderConfirmed) {
      order.fulfillmentStatus = "completed"
      order.completedAt = new Date()

      // Keep fulfillment and financial settlement separate.
      if (order.paymentStatus === "escrow_held") {
        order.paymentStatus = "release_pending"
      }
    }

    await order.save()

    return res.json(order)
  } catch (err) {
    console.error("Confirm return error:", err)

    return res.status(500).json({
      message: "Unable to confirm return.",
    })
  }
})

export default router
