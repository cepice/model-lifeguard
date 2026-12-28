import test from "node:test"
import assert from "node:assert/strict"
import { createRateLimiter } from "../src/rate-limit.mjs"

test("reject invalid capacities before eviction", () => {
  for (const maxBuckets of [-1, 0, NaN, 1.5, Infinity, "3"]) {
    assert.throws(() => createRateLimiter({ maxBuckets }), RangeError)
  }
  const limiter = createRateLimiter({ maxBuckets: 1 })
  limiter.check("a")
  limiter.check("b")
  assert.equal(limiter.size(), 1)
})
