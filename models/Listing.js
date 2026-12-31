import mongoose from "mongoose"

const listingSchema = new mongoose.Schema({
  seller: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  type: { type: String, enum: ["product", "rent", "service"], required: true },
  title: { type: String, required: true },
  desc: { type: String, required: true },
  category: { type: String, required: true },
  price: { type: Number },
  stockQuantity: { type: Number, min: 0, max: 100000, default: 1 },
  condition: { type: String },
  delivery: [{ type: String }],
  // Legacy primary image fields remain for existing cards and old records.
  image: { type: String, required: true },
  imagePublicId: { type: String },
  // New gallery supports up to five images. Existing records need no migration.
  images: [{
    url: { type: String, required: true },
    publicId: { type: String },
  }],

  // Rent specific
  dailyRate: { type: Number },
  maxDays: { type: Number },
  accountability: { type: Boolean, default: false },
  accountabilityPct: { type: Number },

  // Service specific
  serviceDelivery: { type: String, enum: ["online", "in-person"] },
  liveSession: { type: Boolean, default: false },
  contactMethod: { type: String },
  contactDetail: { type: String },
  contactNote: { type: String },

  status: { type: String, enum: ["Active", "Flagged", "Removed"], default: "Active" },
  rating: { type: Number, default: 0 },
  reviews: { type: Number, default: 0 },

  // Lightweight aggregate discovery signals. These are server-maintained only;
  // clients can submit events but cannot write counters directly.
  discoveryStats: {
    impressions: { type: Number, default: 0, min: 0 },
    detailViews: { type: Number, default: 0, min: 0 },
    saves: { type: Number, default: 0, min: 0 },
    addToCart: { type: Number, default: 0, min: 0 },
    // Only real, live product orders confirmed as fulfilled are counted here.
    // Testing/simulated orders never contribute.
    completedOrders: { type: Number, default: 0, min: 0 },
    lastCompletedOrderAt: { type: Date, default: null },
    updatedAt: { type: Date, default: null },
  },

  // Search: normalized campus key of the seller (e.g. "ucc"), copied from the
  // seller's university when the listing is created and re-synced at startup.
  // Lets search filter and boost by campus without a $lookup on every query.
  // Always derived via utils/university.js, never typed by users.
  universityKey: { type: String, default: "", index: false },
}, { timestamps: true })

// Search Phase 3: indexes supporting public catalogue filters and stable pagination.
listingSchema.index({ status: 1, type: 1, createdAt: -1 });
listingSchema.index({ status: 1, type: 1, category: 1, createdAt: -1 });
listingSchema.index({ status: 1, type: 1, price: 1 });
listingSchema.index({ status: 1, type: 1, dailyRate: 1 });

listingSchema.index({ status: 1, type: 1, 'discoveryStats.impressions': 1 });
listingSchema.index({ status: 1, type: 1, 'discoveryStats.completedOrders': -1, 'discoveryStats.lastCompletedOrderAt': -1 });

// Search Phase 4: campus filter used by the regex fallback path.
listingSchema.index({ status: 1, universityKey: 1, createdAt: -1 });

export default mongoose.model("Listing", listingSchema)

