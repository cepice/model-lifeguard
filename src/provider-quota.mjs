// Provider quota lookups.
//
// Providers do not share a quota API. Start with the ones that publish a simple,
// documented endpoint and keep a generic shape for self-hosted gateways.

import { assertSecureUrl, fetchWithTimeout } from "./http.mjs"

function number(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

export function normalizeQuota(raw) {
  if (!raw || typeof raw !== "object") return { ok: false, reason: "invalid-response" }
  const remaining = number(raw.remaining)
  const used = number(raw.used ?? raw.usage)
  const limit = number(raw.limit ?? raw.total)
  const resetAt = typeof raw.resetAt === "string" && Number.isFinite(Date.parse(raw.resetAt)) ? raw.resetAt : null
  return {
    ok: true,
    remaining: remaining ?? (limit !== undefined && used !== undefined ? Math.max(0, limit - used) : null),
    used: used ?? null,
    limit: limit ?? null,
    resetAt,
    retryAfterMs: number(raw.retryAfterMs) ?? null,
  }
}

export async function fetchOpenRouterQuota(key, { fetchImpl = fetch, timeoutMs = 15_000 } = {}) {
  if (!key) return { ok: false, reason: "missing-key" }
  const response = await fetchWithTimeout("https://openrouter.ai/api/v1/credits", {
    headers: { Authorization: `Bearer ${key}` },
  }, { timeoutMs, fetchImpl })
  if (!response.ok) return { ok: false, reason: `status-${response.status}` }
  const body = await response.json()
  const credits = body?.data?.credits ?? body?.credits ?? {}
  return normalizeQuota({
    remaining: credits.total_credits !== undefined && credits.total_usage !== undefined
      ? Math.max(0, Number(credits.total_credits) - Number(credits.total_usage))
      : credits.remaining,
    used: credits.total_usage,
    limit: credits.total_credits,
  })
}

export async function fetchGenericQuota({ endpoint, key, fetchImpl = fetch, timeoutMs = 15_000, allowInsecure = false } = {}) {
  if (!endpoint) return { ok: false, reason: "missing-endpoint" }
  assertSecureUrl(endpoint, { allowInsecure })
  const headers = { Accept: "application/json" }
  if (key) headers.Authorization = `Bearer ${key}`
  const response = await fetchWithTimeout(endpoint, { headers }, { timeoutMs, fetchImpl })
  if (!response.ok) return { ok: false, reason: `status-${response.status}` }
  return normalizeQuota(await response.json())
}

export async function fetchProviderQuota(provider, { key, endpoint, fetchImpl = fetch, timeoutMs = 15_000, allowInsecure = false } = {}) {
  if (provider === "openrouter") return fetchOpenRouterQuota(key, { fetchImpl, timeoutMs })
  return fetchGenericQuota({ endpoint, key, fetchImpl, timeoutMs, allowInsecure })
}
