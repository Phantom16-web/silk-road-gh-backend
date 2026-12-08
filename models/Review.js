import mongoose from "mongoose"

// A buyer's rating of the seller or the rider after a completed delivery. One per order per person rated.
const reviewSchema = new mongoose.Schema({
  order: { type: mongoose.Schema.Types.ObjectId, ref: "Order", required: true },
  reviewer: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  subjectType: { type: String, enum: ["seller", "rider"], required: true },
  subject: { type: mongoose.Schema.Types.ObjectId, required: true },
  rating: { type: Number, required: true, min: 1, max: 5 },
  comment: { type: String, default: "", maxlength: 600 },
  tags: { type: [String], default: [] },
  // Reviews of Testing Mode orders are saved and shown (labelled), but never counted in real reputations.
  environment: { type: String, enum: ["live", "testing"], default: "live" },
}, { timestamps: true })

reviewSchema.index({ order: 1, subjectType: 1 }, { unique: true })
reviewSchema.index({ subjectType: 1, subject: 1, createdAt: -1 })

export default mongoose.models.Review || mongoose.model("Review", reviewSchema)
