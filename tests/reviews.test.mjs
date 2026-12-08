import test from "node:test"
import assert from "node:assert/strict"
import { validateReview, nextAggregate, withinWindow, REVIEW_TAGS } from "../services/reviewRules.js"

test("a valid seller review is cleaned up", () => {
  const r = validateReview({ target: "seller", rating: 5, comment: "  Great   seller!  ", tags: ["Item as described", "Item as described", "Made up tag"] })
  assert.equal(r.ok, true)
  assert.deepEqual(r.value, { target: "seller", rating: 5, comment: "Great seller!", tags: ["Item as described"] })
})

test("ratings must be whole numbers from 1 to 5", () => {
  for (const rating of [0, 6, 3.5, "abc", null, undefined]) assert.equal(validateReview({ target: "seller", rating }).ok, false, String(rating))
  assert.equal(validateReview({ target: "rider", rating: "4" }).ok, true)
})

test("only the seller or the rider can be rated", () => {
  assert.equal(validateReview({ target: "admin", rating: 5 }).ok, false)
  assert.equal(validateReview({ rating: 5 }).ok, false)
})

test("tags must belong to the person being rated, and at most four are kept", () => {
  const seller = validateReview({ target: "seller", rating: 4, tags: REVIEW_TAGS.rider })
  assert.deepEqual(seller.value.tags, [])
  const many = validateReview({ target: "seller", rating: 4, tags: REVIEW_TAGS.seller })
  assert.equal(many.value.tags.length, 4)
})

test("comments are limited to 600 characters", () => {
  assert.equal(validateReview({ target: "seller", rating: 5, comment: "x".repeat(601) }).ok, false)
  assert.equal(validateReview({ target: "seller", rating: 5, comment: "x".repeat(600) }).ok, true)
})

test("running average", () => {
  assert.deepEqual(nextAggregate(0, 0, 5), { average: 5, count: 1 })
  assert.deepEqual(nextAggregate(5, 1, 4), { average: 4.5, count: 2 })
  assert.deepEqual(nextAggregate(4.5, 2, 3), { average: 4, count: 3 })
})

test("ratings close after 30 days", () => {
  const now = Date.parse("2026-12-06T12:00:00Z")
  assert.equal(withinWindow("2026-11-20T12:00:00Z", now), true)
  assert.equal(withinWindow("2026-10-20T12:00:00Z", now), false)
})
