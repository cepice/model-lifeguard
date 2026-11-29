// Small HTTP client helpers shared by feed, sync, notifications and quota APIs.

export async function fetchWithTimeout(url, options = {}, { timeoutMs = 15_000, fetchImpl = fetch } = {}) {
  return fetchImpl(url, { ...options, signal: AbortSignal.timeout(timeoutMs) })
}

export function assertSecureUrl(url, { allowInsecure = false } = {}) {
  const parsed = new URL(url)
  if (parsed.protocol === "https:") return parsed
  const loopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1"
  if (loopback || allowInsecure) return parsed
  throw new Error("refusing to send credentials over plaintext HTTP; use HTTPS or --allow-insecure")
}
