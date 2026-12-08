// Pure rules for reviews, kept apart from the database so they can be tested on their own.
export const REVIEW_TAGS = {
  seller: ["Item as described", "Great communication", "Quick to respond", "Well packaged", "Not as described", "Slow to respond"],
  rider: ["On time", "Polite and professional", "Careful with the item", "Easy to find me", "Late", "Hard to reach"],
}
export const REVIEW_WINDOW_DAYS = 30

// Returns { ok:true, value } with clean values, or { ok:false, message }.
export function validateReview(body = {}) {
  const target = body.target
  if (!["seller", "rider"].includes(target)) return { ok: false, message: "Choose whether you are rating the seller or the rider." }
  const rating = Number(body.rating)
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) return { ok: false, message: "Pick a rating from 1 to 5 stars." }
  const comment = typeof body.comment === "string" ? body.comment.replace(/\s+/g, " ").trim() : ""
  if (comment.length > 600) return { ok: false, message: "Keep your comment under 600 characters." }
  const allowed = new Set(REVIEW_TAGS[target])
  const tags = Array.isArray(body.tags) ? [...new Set(body.tags.filter(t => typeof t === "string" && allowed.has(t)))].slice(0, 4) : []
  return { ok: true, value: { target, rating, comment, tags } }
}

// Running average without re-reading every review.
export function nextAggregate(average, count, rating) {
  const total = Number(average || 0) * Number(count || 0) + Number(rating)
  const n = Number(count || 0) + 1
  return { average: Math.round((total / n) * 100) / 100, count: n }
}

export const withinWindow = (date, now = Date.now()) => now - new Date(date).getTime() <= REVIEW_WINDOW_DAYS * 86400000
