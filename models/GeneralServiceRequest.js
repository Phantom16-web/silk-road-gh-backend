import mongoose from "mongoose"

const responseSchema = new mongoose.Schema({
  provider: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  introduction: { type: String, required: true, trim: true, maxlength: 1000 },
  quoteGhs: { type: Number, min: 0, default: null },
  message: { type: String, trim: true, maxlength: 1500, default: "" },
  status: { type: String, enum: ["submitted", "in_discussion", "accepted", "not_selected", "withdrawn"], default: "submitted" },
  termsAcceptedAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
})

const reportSchema = new mongoose.Schema({
  reporter: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  reason: { type: String, enum: ["spam", "scam", "inappropriate", "personal_information", "other"], required: true },
  details: { type: String, maxlength: 1000, default: "" },
  createdAt: { type: Date, default: Date.now },
}, { _id: true })

const schema = new mongoose.Schema({
  requester: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
  title: { type: String, required: true, trim: true, maxlength: 120 },
  description: { type: String, required: true, trim: true, maxlength: 2000 },
  category: { type: String, required: true, trim: true, maxlength: 80, index: true },
  location: { type: String, trim: true, maxlength: 160, default: "" },
  budgetMin: { type: Number, min: 0, default: null },
  budgetMax: { type: Number, min: 0, default: null },
  status: { type: String, enum: ["open", "responses_received", "in_discussion", "filled", "cancelled", "expired"], default: "open", index: true },
  expiresAt: { type: Date, required: true, index: true },
  responses: { type: [responseSchema], default: [] },
  chosenResponseId: { type: mongoose.Schema.Types.ObjectId, default: null },
  agreedTerms: {
    quoteGhs: { type: Number, default: null },
    message: { type: String, default: "" },
    acceptedAt: { type: Date, default: null },
  },
  hiddenBy: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
  reports: { type: [reportSchema], default: [] },
}, { timestamps: true })

schema.index({ status: 1, createdAt: -1 })
schema.index({ category: 1, status: 1, createdAt: -1 })
schema.index({ requester: 1, createdAt: -1 })
schema.index({ hiddenBy: 1, updatedAt: -1 })
schema.index({ "responses.provider": 1, updatedAt: -1 })

export default mongoose.models.GeneralServiceRequest ||
  mongoose.model("GeneralServiceRequest", schema)
