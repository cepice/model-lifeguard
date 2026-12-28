// Bounded in-memory per-client rate limiting for the small HTTP servers.

export function createRateLimiter({ limit = 60, windowMs = 60_000, maxBuckets = 10_000 } = {}) {
  if (!Number.isSafeInteger(maxBuckets) || maxBuckets < 1) {
    throw new RangeError("maxBuckets must be a positive safe integer")
  }
  const buckets = new Map()
  let lastSweep = 0

  const sweep = (now) => {
    if (now - lastSweep < windowMs) return
    for (const [key, bucket] of buckets) {
      if (bucket.resetAt <= now) buckets.delete(key)
    }
    while (buckets.size > maxBuckets) buckets.delete(buckets.keys().next().value)
    lastSweep = now
  }

  return {
    check(key, now = Date.now()) {
      sweep(now)
      if (limit <= 0) return false
      const current = buckets.get(key)
      if (!current || current.resetAt <= now) {
        buckets.set(key, { count: 1, resetAt: now + windowMs })
        while (buckets.size > maxBuckets) buckets.delete(buckets.keys().next().value)
        return false
      }
      current.count++
      return current.count > limit
    },
    size: () => buckets.size,
  }
}
