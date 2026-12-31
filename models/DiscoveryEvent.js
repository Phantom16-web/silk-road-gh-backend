import mongoose from "mongoose"

const schema = new mongoose.Schema({
  eventKey: { type: String, required: true, unique: true },
  expiresAt: { type: Date, required: true },
}, { timestamps: true })

schema.index({ eventKey: 1 }, { unique: true })
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })

export default mongoose.models.DiscoveryEvent || mongoose.model("DiscoveryEvent", schema)
