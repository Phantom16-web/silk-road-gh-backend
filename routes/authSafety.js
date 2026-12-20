import express from "express"
import crypto from "crypto"
import protect from "../middleware/auth.js"
import User from "../models/User.js"
import Listing from "../models/Listing.js"

const router = express.Router()

// Self-service account closure. We immediately revoke access, remove public
// listings, and scrub the user's login/profile identity. We deliberately keep
// the anonymized User tombstone so existing Order, Payment, Delivery, dispute,
// and payout records retain valid references and their audit trail.
// This route must not block closure merely because an account was used in
// Testing Mode. Financial/transaction records are handled under their own
// retention requirements and are not silently rewritten or discarded here.
router.delete("/delete", protect, async (req, res) => {
  try {
    const userId = String(req.user?.id || "")
    if (!userId) return res.status(401).json({ message: "Not authorized." })

    const user = await User.findById(userId)
    if (!user) return res.status(404).json({ message: "User not found." })

    // First remove every public listing. If this fails, leave the account
    // unchanged so the user can retry instead of ending up half-closed.
    await Listing.updateMany(
      { seller: user._id, status: { $ne: "Removed" } },
      { $set: { status: "Removed" } }
    )

    // Preserve the database identity only as an anonymized tombstone. This
    // keeps historical transaction references intact while removing the
    // credentials and profile details needed to identify or sign in as them.
    const nonce = crypto.randomBytes(16).toString("hex")
    user.name = "Deleted account"
    user.email = `deleted-${user._id}-${nonce}@account.invalid`
    user.password = crypto.randomBytes(48).toString("hex")
    user.university = ""
    user.phone = ""
    user.status = "Suspended"
    user.sellerRating = 0
    user.sellerReviewCount = 0
    await user.save()

    return res.json({
      message: "Account deleted successfully.",
      details: "Your sign-in access and profile details have been removed, and your public listings have been taken down. Minimal transaction, payment, delivery, dispute, and payout records may be retained where needed for financial, legal, security, or audit purposes.",
    })
  } catch (err) {
    console.error("Self-service account closure failed:", err)
    return res.status(500).json({ message: "We couldn't complete account deletion. Please try again." })
  }
})

// Legacy /me performs a JWT-only lookup. Check live account status first.
router.get("/me", protect, (req, res, next) => next())

export default router
