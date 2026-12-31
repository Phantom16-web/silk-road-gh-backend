import express from "express"
import Order from "../models/Order.js"
import Payment from "../models/Payment.js"
import CheckoutGroup from "../models/CheckoutGroup.js"
import GroupTransfer from "../models/GroupTransfer.js"
import PayoutIntent from "../models/PayoutIntent.js"
import { requireAdminAuth, requirePermission, logAction } from "../middleware/adminAuth.js"

const router = express.Router()
router.use(requireAdminAuth)

const MAX_EXPORT_ORDERS = 25000
const REAL_ORDER_FILTER = {
  environment: { $ne: "testing" },
  isSimulatedPayment: { $ne: true },
}
const money = value => Math.round((Number(value) || 0) * 100) / 100
const moneyText = value => money(value).toFixed(2)

function parsePeriod(query) {
  const result = {}
  const parseDate = (value, end = false) => {
    if (typeof value !== "string" || !value.trim()) return null
    const raw = value.trim()
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      const date = new Date(`${raw}T00:00:00.000Z`)
      if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== raw) throw new Error(`Invalid date: ${raw}`)
      if (end) date.setUTCDate(date.getUTCDate() + 1)
      return date
    }
    const date = new Date(raw)
    if (!Number.isFinite(date.getTime())) throw new Error(`Invalid date: ${raw}`)
    return date
  }
  const from = parseDate(query.from)
  const toExclusive = parseDate(query.to, true)
  if (from && toExclusive && from >= toExclusive) throw new Error("The start date must be on or before the end date.")
  if (from || toExclusive) {
    result.createdAt = {}
    if (from) result.createdAt.$gte = from
    if (toExclusive) result.createdAt.$lt = toExclusive
  }
  return { match: result, from: query.from || "all time", to: query.to || "now" }
}

function liveMatch(periodMatch) {
  return { ...REAL_ORDER_FILTER, ...periodMatch }
}

async function makeReport(period) {
  const match = liveMatch(period.match)
  const releasedMatch = { ...match, paymentStatus: "released" }
  const [summaryRows, byMethod, topSellers, testRows, liveOrderCount] = await Promise.all([
    Order.aggregate([
      { $match: releasedMatch },
      { $group: { _id: null, totalRevenue: { $sum: "$platformFee" }, totalVolume: { $sum: "$amount" }, totalSellerAllocation: { $sum: "$sellerAmount" }, totalOrders: { $sum: 1 }, avgOrderValue: { $avg: "$amount" } } },
    ]),
    Order.aggregate([
      { $match: releasedMatch },
      { $group: { _id: "$paymentMethod", count: { $sum: 1 }, total: { $sum: "$amount" }, commission: { $sum: "$platformFee" } } },
      { $sort: { total: -1 } },
    ]),
    Order.aggregate([
      { $match: releasedMatch },
      { $group: { _id: "$seller", totalSales: { $sum: "$amount" }, orderCount: { $sum: 1 }, totalEarnings: { $sum: "$sellerAmount" } } },
      { $sort: { totalSales: -1 } },
      { $limit: 10 },
      { $lookup: { from: "users", localField: "_id", foreignField: "_id", as: "seller" } },
      { $unwind: { path: "$seller", preserveNullAndEmptyArrays: true } },
      { $project: { sellerName: "$seller.name", sellerEmail: "$seller.email", totalSales: 1, orderCount: 1, totalEarnings: 1 } },
    ]),
    Order.aggregate([
      { $match: { ...period.match, $or: [{ environment: "testing" }, { isSimulatedPayment: true }] } },
      { $group: { _id: null, count: { $sum: 1 }, amount: { $sum: "$amount" } } },
    ]),
    Order.countDocuments(match),
  ])
  const summary = summaryRows[0] || { totalRevenue: 0, totalVolume: 0, totalSellerAllocation: 0, totalOrders: 0, avgOrderValue: 0 }
  return {
    summary: {
      totalRevenue: money(summary.totalRevenue),
      totalVolume: money(summary.totalVolume),
      totalSellerAllocation: money(summary.totalSellerAllocation),
      totalOrders: summary.totalOrders || 0,
      avgOrderValue: money(summary.avgOrderValue),
    },
    byMethod: byMethod.map(row => ({ ...row, total: money(row.total), commission: money(row.commission) })),
    topSellers: topSellers.map(row => ({ ...row, totalSales: money(row.totalSales), totalEarnings: money(row.totalEarnings) })),
    excludedTest: { count: testRows[0]?.count || 0, amount: money(testRows[0]?.amount || 0) },
    liveOrderCount,
    period: { from: period.from, to: period.to, dateField: "Order.createdAt (UTC)" },
    accountingNotes: [
      "GMV and commission revenue in this report include only released live orders.",
      "Seller allocation is shown separately from platform commission; it is not platform revenue.",
      "Provider collection fees are not inferred. Reconcile actual fees against Paystack and bank/MoMo statements.",
      "No VAT, NHIL, GETFund, withholding-tax or income-tax liability is calculated in this report. Tax configuration requires confirmed GRA treatment.",
    ],
  }
}

router.get("/report", requirePermission("view_financial_reports"), async (req, res) => {
  try {
    const period = parsePeriod(req.query)
    const report = await makeReport(period)
    res.set("Cache-Control", "no-store")
    return res.json(report)
  } catch (error) {
    return res.status(400).json({ message: error.message || "Unable to build financial report." })
  }
})

router.get("/export", requirePermission("view_financial_reports"), async (req, res) => {
  try {
    const period = parsePeriod(req.query)
    const match = liveMatch(period.match)
    const count = await Order.countDocuments(match)
    if (count > MAX_EXPORT_ORDERS) {
      return res.status(413).json({ message: `This period contains ${count} live orders. Narrow the date range; the safe export limit is ${MAX_EXPORT_ORDERS} orders.` })
    }

    const orders = await Order.find(match)
      .select("_id localOrderId seller amount platformFee sellerAmount discount paymentMethod paymentStatus fulfillmentStatus environment isSimulatedPayment createdAt completedAt releasedAt refundedAt paystackRef")
      .populate("seller", "name email")
      .sort({ createdAt: 1, _id: 1 })
      .lean()

    const orderIds = orders.map(order => order._id)
    const groups = await CheckoutGroup.find({ orderIds: { $in: orderIds } }).select("_id orderIds paymentReference paymentMethod environment status amount").lean()
    const groupByOrder = new Map()
    for (const group of groups) for (const id of group.orderIds || []) groupByOrder.set(String(id), group)
    const checkoutIds = [...new Set(groups.map(group => group._id))]

    const [payments, payoutIntents, groupTransfers, testRows] = await Promise.all([
      Payment.find({ order: { $in: orderIds } }).select("order method provider status amount currency providerReference refundReference refundedAt verifiedAt").lean(),
      PayoutIntent.find({ order: { $in: orderIds }, environment: "live" }).select("order beneficiary role amountMinor currency provider reference state approvedAt submittedAt settledAt lastReconciledAt").lean(),
      GroupTransfer.find({ $or: [{ order: { $in: orderIds } }, { checkoutId: { $in: checkoutIds } }] }).select("checkoutId order direction amount currency network recipient externalReference verifiedBy verifiedAt notes createdAt").lean(),
      Order.aggregate([
        { $match: { ...period.match, $or: [{ environment: "testing" }, { isSimulatedPayment: true }] } },
        { $group: { _id: null, count: { $sum: 1 }, amount: { $sum: "$amount" } } },
      ]),
    ])

    const paymentByOrder = new Map()
    for (const payment of payments) {
      const key = String(payment.order)
      if (!paymentByOrder.has(key)) paymentByOrder.set(key, [])
      paymentByOrder.get(key).push(payment)
    }
    const lines = [
      "SILK ROAD GH — FINANCIAL TRANSACTION EXPORT",
      `Generated (UTC): ${new Date().toISOString()}`,
      `Period (Order.createdAt, UTC): ${period.from} to ${period.to}`,
      "Business structure: Sole proprietorship (owner-provided classification; verify current registration details).",
      "Accounting basis: seller-controlled marketplace price; seller proceeds and platform commission are displayed separately.",
      "IMPORTANT: This is an operational source-record export, not a filed tax return, tax opinion, or proof of bank settlement.",
      "No tax rate or tax liability is calculated. VAT/levy and income-tax treatment must be confirmed with GRA or a Ghana tax practitioner.",
      "",
      "1. SUMMARY — LIVE ORDERS ONLY",
      `Live orders in period: ${orders.length}`,
      `Released live GMV (GHS): ${moneyText(orders.filter(o => o.paymentStatus === "released").reduce((s, o) => s + Number(o.amount || 0), 0))}`,
      `Released platform commission recorded (GHS): ${moneyText(orders.filter(o => o.paymentStatus === "released").reduce((s, o) => s + Number(o.platformFee || 0), 0))}`,
      `Released seller allocation recorded (GHS): ${moneyText(orders.filter(o => o.paymentStatus === "released").reduce((s, o) => s + Number(o.sellerAmount || 0), 0))}`,
      `Unreleased seller allocation on escrow_held/release_pending orders (GHS): ${moneyText(orders.filter(o => ["escrow_held", "release_pending"].includes(o.paymentStatus)).reduce((s, o) => s + Number(o.sellerAmount || 0), 0))}`,
      `Refunded-status order amount (GHS; reconcile actual refund evidence): ${moneyText(orders.filter(o => o.paymentStatus === "refunded").reduce((s, o) => s + Number(o.amount || 0), 0))}`,
      `Excluded test/simulated records: ${testRows[0]?.count || 0} (simulated amount GHS ${moneyText(testRows[0]?.amount || 0)}; excluded from live totals)`,
      "",
      "2. ORDER-LEVEL RECORDS",
      "order_id | public_order_id | created_utc | seller_id | seller_name | seller_email | payment_method | payment_status | fulfillment_status | amount_ghs | commission_ghs | seller_allocation_ghs | discount_ghs | checkout_id | checkout_status | provider_reference",
    ]

    for (const order of orders) {
      const group = groupByOrder.get(String(order._id))
      const orderPayments = paymentByOrder.get(String(order._id)) || []
      const providerRefs = [...new Set([order.paystackRef, ...orderPayments.map(p => p.providerReference)].filter(Boolean))].join(",") || "NOT_RECORDED"
      const fields = [
        order._id, order.localOrderId || "", order.createdAt?.toISOString?.() || "", order.seller?._id || order.seller || "",
        order.seller?.name || "", order.seller?.email || "", order.paymentMethod || "", order.paymentStatus || "", order.fulfillmentStatus || "",
        moneyText(order.amount), moneyText(order.platformFee), moneyText(order.sellerAmount), moneyText(order.discount), group?._id || "", group?.status || "", providerRefs,
      ]
      lines.push(fields.map(value => String(value).replace(/[\r\n|]/g, " ")).join(" | "))
    }

    lines.push("", "3. PAYOUT INTENTS — LIVE ORDERS")
    lines.push("order_id | role | beneficiary_id | provider | amount_ghs | state | reference | approved_utc | submitted_utc | settled_utc | last_reconciled_utc")
    for (const payout of payoutIntents) {
      lines.push([
        payout.order, payout.role, payout.beneficiary, payout.provider, moneyText(Number(payout.amountMinor || 0) / 100), payout.state, payout.reference,
        payout.approvedAt?.toISOString?.() || "", payout.submittedAt?.toISOString?.() || "", payout.settledAt?.toISOString?.() || "", payout.lastReconciledAt?.toISOString?.() || "",
      ].join(" | "))
    }
    if (!payoutIntents.length) lines.push("No live Paystack payout intents found for the selected orders.")

    lines.push("", "4. MANUAL TRANSFER EVIDENCE")
    lines.push("checkout_id | order_id | direction | amount_ghs | network | recipient | external_reference | verified_by | verified_utc | notes")
    for (const transfer of groupTransfers) {
      lines.push([
        transfer.checkoutId, transfer.order || "", transfer.direction, moneyText(transfer.amount), transfer.network, transfer.recipient,
        transfer.externalReference, transfer.verifiedBy, transfer.verifiedAt?.toISOString?.() || "", (transfer.notes || "").replace(/[\r\n|]/g, " "),
      ].join(" | "))
    }
    if (!groupTransfers.length) lines.push("No manual transfer evidence records found for the selected orders.")

    lines.push("", "5. PAYMENT AND REFUND REFERENCES")
    lines.push("order_id | provider | method | status | amount_ghs | provider_reference | refund_reference | verified_utc | refunded_utc")
    for (const payment of payments) {
      lines.push([
        payment.order, payment.provider, payment.method, payment.status, moneyText(payment.amount), payment.providerReference || "", payment.refundReference || "",
        payment.verifiedAt?.toISOString?.() || "", payment.refundedAt?.toISOString?.() || "",
      ].join(" | "))
    }
    if (!payments.length) lines.push("No Payment records found for the selected orders.")

    lines.push(
      "",
      "6. RECONCILIATION AND MISSING-DATA WARNINGS",
      "- Paystack collection fees: not stored as verified per-transaction amounts in the source records queried; reconcile against provider statements.",
      "- Bank/MoMo settlement receipts: not connected to this export; attach bank/MoMo statements and match external references.",
      "- VAT, NHIL and GETFund: no tax status/rate is assumed or calculated here.",
      "- Withholding tax: no withholding is assumed; record only where the applicable law and seller status require it.",
      "- Tax invoice numbers and GRA e-VAT document references: not present in the queried order/payment records.",
      "- This export does not prove a payout succeeded unless the provider/manual evidence record independently confirms it.",
      "- Review duplicate, unmatched, reversed, failed and needs_reconciliation payout records before filing.",
      "",
      "END OF EXPORT",
    )

    await logAction(req, "financial_export_generated", "financial_report", null, { from: period.from, to: period.to, orderCount: orders.length })
    const filename = `silk-road-gh-financial-${String(period.from).replace(/[^0-9-]/g, "")}-${String(period.to).replace(/[^0-9-]/g, "")}.txt`
    res.set({ "Content-Type": "text/plain; charset=utf-8", "Content-Disposition": `attachment; filename="${filename}"`, "Cache-Control": "no-store" })
    return res.send(lines.join("\n"))
  } catch (error) {
    console.error("Financial export failed:", error)
    return res.status(400).json({ message: error.message || "Unable to generate financial export." })
  }
})

export default router
