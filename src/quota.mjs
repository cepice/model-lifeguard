// Quota and reset tracking.
//
// A 429 with a known reset is different from a model that is merely down: the
// right action is to wait until the provider says the quota returns, not to keep
// spending a request on it. This module normalises the several shapes providers
// use into one absolute `blockedUntil` timestamp.

const UNIT_MS = {
  ms: 1,
  s: 1_000,
  sec: 1_000,
  secs: 1_000,
  second: 1_000,
  seconds: 1_000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
}

function duration(value) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.ceil(value)
  if (typeof value !== "string") return undefined
  const text = value.trim()
  if (/^\d+$/.test(text)) return Number(text) * 1_000 // HTTP Retry-After is seconds.

  const match = text.match(/^(\d+(?:\.\d+)?)\s*(ms|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)$/i)
  if (!match) return undefined
  const unit = UNIT_MS[match[2].toLowerCase()]
  return unit ? Math.ceil(Number(match[1]) * unit) : undefined
}

function httpDate(value) {
  if (typeof value !== "string") return undefined
  const at = Date.parse(value)
  return Number.isFinite(at) ? at : undefined
}

/** Read a retry delay from an adapter result or a provider error object. */
export function retryAfterMs(result, now = Date.now()) {
  if (!result) return undefined

  for (const key of ["retryAfterMs", "retry_after_ms"]) {
    const value = duration(result[key])
    if (value !== undefined) return value
  }

  const headers = result.headers ?? result.responseHeaders ?? result.response?.headers
  if (headers && typeof headers === "object") {
    for (const [name, value] of Object.entries(headers)) {
      if (String(name).toLowerCase() !== "retry-after") continue
      const seconds = duration(value)
      if (seconds !== undefined) return seconds
      const at = httpDate(value)
      if (at !== undefined) return Math.max(0, at - now)
    }
  }

  const text = [result.message, result.detail, result.response?.body]
    .filter((part) => typeof part === "string")
    .join(" ")
  const match = text.match(/(?:retry|try again|available again)\s*(?:after|in)?\s*(\d+(?:\.\d+)?)\s*(ms|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)\b/i)
  if (match) return duration(`${match[1]}${match[2]}`)

  const http = text.match(/retry-after\s*[:=]\s*([^\s,]+(?:\s+[A-Z][a-z]{2},\s+\d{1,2}\s+[A-Z][a-z]{2}\s+\d{4}[^"]*)?)/i)
  if (http) {
    const seconds = duration(http[1])
    if (seconds !== undefined) return seconds
    const at = httpDate(http[1])
    if (at !== undefined) return Math.max(0, at - now)
  }

  return undefined
}

/** Absolute reset time, when the result or entry supplies one. */
export function blockedUntil(result, now = Date.now()) {
  if (!result) return undefined
  const explicit = result.blockedUntil ?? result.retryAt ?? result.resetAt
  if (typeof explicit === "string") {
    const at = Date.parse(explicit)
    if (Number.isFinite(at)) return new Date(Math.max(now, at)).toISOString()
  }
  if (typeof explicit === "number" && Number.isFinite(explicit)) {
    return new Date(Math.max(now, explicit)).toISOString()
  }
  const delay = retryAfterMs(result, now)
  if (delay !== undefined) return new Date(now + delay).toISOString()
  return undefined
}

export function quotaState(entry, now = Date.now()) {
  const until = entry?.quota?.blockedUntil ?? entry?.blockedUntil
  if (!until) return { blocked: false, until: null, remainingMs: 0 }
  const at = Date.parse(until)
  if (!Number.isFinite(at) || at <= now) return { blocked: false, until: null, remainingMs: 0 }
  return { blocked: true, until, remainingMs: at - now }
}

export function formatCountdown(milliseconds) {
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return "ready"
  const total = Math.ceil(milliseconds / 1_000)
  const hours = Math.floor(total / 3_600)
  const minutes = Math.floor((total % 3_600) / 60)
  const seconds = total % 60
  if (hours) return `${hours}h ${minutes}m`
  if (minutes) return `${minutes}m ${seconds}s`
  return `${seconds}s`
}
