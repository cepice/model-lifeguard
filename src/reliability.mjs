// Reliability is a property of a history, not of one "OK".
//
// A model that answered once can still be flaky. Every definite probe is kept as
// a small observation, and this module turns that history into a score, latency
// percentiles and a status a human can act on.

const DEFAULT_WINDOW_MS = 7 * 24 * 60 * 60_000
const MAX_OBSERVATIONS = 200

function percentile(values, p) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.max(0, Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1))
  return sorted[index]
}

/**
 * @param health   health file, version 1 or 2
 * @param key      provider/model
 * @param windowMs history window, default seven days
 */
export function reliability(health, key, windowMs = DEFAULT_WINDOW_MS) {
  const entry = health?.models?.[key]
  const now = Date.now()
  const observations = (entry?.observations ?? [])
    .filter((observation) => {
      const at = Date.parse(observation?.at ?? "")
      return Number.isFinite(at) && now - at <= windowMs && typeof observation?.ok === "boolean"
    })
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))

  if (!observations.length) {
    return {
      score: null,
      status: "unknown",
      samples: 0,
      successRate: null,
      p50Ms: null,
      p95Ms: null,
      consecutiveFailures: 0,
      lastSuccessAt: null,
      lastFailureAt: null,
      confidence: "none",
    }
  }

  const successes = observations.filter((observation) => observation.ok)
  const failures = observations.filter((observation) => !observation.ok)
  const latencies = successes
    .map((observation) => observation.latencyMs)
    .filter((latency) => Number.isFinite(latency) && latency >= 0)

  let consecutiveFailures = 0
  for (let i = observations.length - 1; i >= 0; i--) {
    if (observations[i].ok) break
    consecutiveFailures++
  }

  const successRate = successes.length / observations.length
  const rateLimitFailures = failures.filter((observation) =>
    /rate.?limit|status-429|quota|status-402|status-401|status-403/i.test(
      `${observation.reason ?? ""} ${observation.detail ?? ""}`,
    ),
  ).length
  const rateLimitRate = rateLimitFailures / observations.length

  // Start with the observed success rate, then punish an active failure streak
  // and frequent quota/rate-limit events. A model that works 80% of the time is
  // not a good first choice for an agent loop, even if it is technically alive.
  const score = Math.max(
    0,
    Math.min(
      100,
      Math.round(successRate * 100 - Math.min(30, consecutiveFailures * 10) - Math.min(20, rateLimitRate * 40)),
    ),
  )

  let status = "healthy"
  if (entry?.ok === false) status = "dead"
  else if (consecutiveFailures >= 2 || successRate < 0.8) status = "degraded"
  else if (observations.length < 3) status = "limited"

  return {
    score,
    status,
    samples: observations.length,
    successRate: Number(successRate.toFixed(3)),
    p50Ms: percentile(latencies, 0.5),
    p95Ms: percentile(latencies, 0.95),
    consecutiveFailures,
    lastSuccessAt: successes.at(-1)?.at ?? null,
    lastFailureAt: failures.at(-1)?.at ?? null,
    confidence: observations.length >= 10 ? "high" : observations.length >= 3 ? "medium" : "low",
  }
}

/** All models with enough history to be worth sorting by reliability. */
export function reliabilityReport(health, { windowMs = DEFAULT_WINDOW_MS, minSamples = 1 } = {}) {
  return Object.keys(health?.models ?? {})
    .map((key) => ({ key, ...reliability(health, key, windowMs) }))
    .filter((entry) => entry.samples >= minSamples)
    .sort((a, b) => {
      if (a.score === null && b.score === null) return a.key.localeCompare(b.key)
      if (a.score === null) return 1
      if (b.score === null) return -1
      return b.score - a.score || (a.p95Ms ?? Infinity) - (b.p95Ms ?? Infinity)
    })
}

/** Add one observation, retaining only the most recent bounded history. */
export function appendObservation(entry, result, at = new Date().toISOString()) {
  if (typeof result?.ok !== "boolean") return entry
  const observations = [...(entry?.observations ?? []), {
    ok: result.ok,
    reason: result.reason ?? null,
    at,
    ...(result.source ? { source: result.source } : {}),
    ...(Number.isFinite(result.latencyMs) ? { latencyMs: Math.max(0, Math.round(result.latencyMs)) } : {}),
  }]
  return { ...entry, observations: observations.slice(-MAX_OBSERVATIONS) }
}
