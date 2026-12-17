// Helpers for returning a session to the model it used before a fallback.
// Kept dependency-free so the plugin and the tests share the same rules.

/**
 * Milliseconds until a provider says the request may be retried.
 * Understands retryAfterMs, an HTTP Retry-After header (seconds or a date)
 * and x-ratelimit-reset (epoch seconds, or milliseconds when the value is
 * large enough). Returns undefined when the error carries no reset info.
 */
export function retryAfterMs(error, now = Date.now()) {
  const direct = Number(error?.retryAfterMs)
  if (Number.isFinite(direct) && direct >= 0) return direct
  const headers = error?.response?.headers ?? error?.headers
  const header = (name) => {
    if (!headers) return undefined
    if (typeof headers.get === "function") return headers.get(name) ?? undefined
    const key = Object.keys(headers).find((entry) => entry.toLowerCase() === name)
    return key ? headers[key] : undefined
  }
  const retryAfter = header("retry-after")
  if (retryAfter !== undefined) {
    const seconds = Number(retryAfter)
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
    const date = Date.parse(String(retryAfter))
    if (Number.isFinite(date)) return Math.max(0, date - now)
  }
  const reset = Number(header("x-ratelimit-reset"))
  if (Number.isFinite(reset) && reset > 0) {
    const ms = reset > 1e12 ? reset : reset * 1000
    return Math.max(0, ms - now)
  }
  return undefined
}

/**
 * Decide what to do with a remembered preferred model.
 *
 * action "forget": the entry is stale, the user changed the model, or we are
 * already on the preferred one.
 * action "wait": still blocked, try again later.
 * action "restore": switch back now.
 */
export function restoreDecision({
  preferred,
  current,
  switchedTo,
  blockedUntil = 0,
  busy = false,
  unavailable = false,
  dead = false,
  freeBlocked = false,
  listed = true,
  now = Date.now(),
} = {}) {
  if (!preferred || !switchedTo) return { action: "forget", reason: "incomplete" }
  if (current === preferred) return { action: "forget", reason: "already-preferred" }
  if (current !== switchedTo) return { action: "forget", reason: "user-changed" }
  if (busy) return { action: "wait", reason: "busy" }
  if (dead) return { action: "wait", reason: "dead" }
  if (unavailable) return { action: "wait", reason: "unavailable" }
  if (blockedUntil > now) return { action: "wait", reason: "cooling" }
  if (freeBlocked) return { action: "wait", reason: "free-blocked" }
  if (!listed) return { action: "wait", reason: "not-listed" }
  return { action: "restore", reason: "ready" }
}
