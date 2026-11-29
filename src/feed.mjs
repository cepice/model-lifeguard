// Opt-in community health feed.
//
// Disabled by default. A feed contains public model identifiers and coarse health
// signals only: no prompts, answers, API keys, session IDs, project names, exact
// latency or raw provider error bodies.

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { quotaState } from "./quota.mjs"
import { atomicWrite } from "./fs.mjs"
import { assertSecureUrl, fetchWithTimeout } from "./http.mjs"

const FEED_VERSION = 1
const SCHEMA = "model-lifeguard.feed/v1"

function baseDir() {
  return process.env.LIFEGUARD_HOME ?? join(homedir(), ".model-lifeguard")
}

export function feedConfigPath() {
  return join(baseDir(), "feed.json")
}

export function defaultFeedConfig() {
  return {
    version: FEED_VERSION,
    enabled: false,
    includeLatency: true,
    includeCapabilities: false,
    maxAgeHours: 48,
    region: null,
  }
}

export function loadFeedConfig(path = feedConfigPath()) {
  if (!existsSync(path)) return defaultFeedConfig()
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"))
    return { ...defaultFeedConfig(), ...raw, version: FEED_VERSION }
  } catch {
    return defaultFeedConfig()
  }
}

export function saveFeedConfig(config, path = feedConfigPath()) {
  const next = {
    ...defaultFeedConfig(),
    ...config,
    version: FEED_VERSION,
    enabled: config.enabled === true,
    region: safeRegion(config.region),
  }
  atomicWrite(path, JSON.stringify(next, null, 2))
  return next
}

export function feedEnabled() {
  return loadFeedConfig().enabled === true
}

function roundHour(value) {
  const at = typeof value === "number" ? value : Date.parse(value ?? "")
  if (!Number.isFinite(at)) return null
  return new Date(Math.floor(at / 3_600_000) * 3_600_000).toISOString()
}

function latencyBucket(milliseconds) {
  if (!Number.isFinite(milliseconds)) return null
  if (milliseconds < 1_000) return "lt-1s"
  if (milliseconds < 3_000) return "1-3s"
  if (milliseconds < 10_000) return "3-10s"
  return "gte-10s"
}

export function reasonCategory(reason) {
  const value = String(reason ?? "").toLowerCase()
  const known = new Set(["rate_limit", "quota", "auth", "gone", "server", "timeout", "error"])
  if (known.has(value)) return value
  if (value.includes("429") || value.includes("rate")) return "rate_limit"
  if (value.includes("402") || value.includes("quota") || value.includes("credit") || value.includes("balance")) return "quota"
  if (value.includes("401") || value.includes("403") || value.includes("auth") || value.includes("forbidden")) return "auth"
  if (value.includes("404") || value.includes("not-found") || value.includes("gone")) return "gone"
  if (/status-5\d\d/.test(value) || value.includes("overload") || value.includes("capacity")) return "server"
  if (value.includes("timeout") || value.includes("timed")) return "timeout"
  return value ? "error" : null
}

function safeIdentifier(value) {
  if (typeof value !== "string" || value.length > 200) return null
  if (!/^[\w.~:/@+-]+$/.test(value)) return null
  return value
}

function safeCapabilities(value) {
  if (!value || typeof value !== "object") return undefined
  const out = {}
  for (const key of ["text", "json", "tools"]) {
    if (typeof value[key] === "boolean") out[key] = value[key]
  }
  return Object.keys(out).length ? out : undefined
}

function safeRegion(value) {
  if (typeof value !== "string") return null
  const region = value.trim().toLowerCase()
  return /^[a-z]{2}$/.test(region) ? region : null
}

/**
 * Build the public payload. This function is deliberately conservative: add a
 * field only after deciding it cannot identify a user, project or account.
 */
export function buildFeed(health, config = loadFeedConfig(), now = new Date().toISOString()) {
  const maxAgeMs = Math.max(1, Number(config.maxAgeHours ?? 48)) * 3_600_000
  const cutoff = Date.parse(now) - maxAgeMs
  const models = []

  for (const [key, entry] of Object.entries(health?.models ?? {})) {
    const slash = key.indexOf("/")
    if (slash <= 0) continue
    const providerID = safeIdentifier(key.slice(0, slash))
    const modelID = safeIdentifier(key.slice(slash + 1))
    const checkedAt = Date.parse(entry?.checkedAt ?? "")
    if (!providerID || !modelID || !Number.isFinite(checkedAt) || checkedAt < cutoff) continue
    if (typeof entry?.ok !== "boolean") continue

    const observations = Array.isArray(entry.observations) ? entry.observations : []
    const recent = observations.filter((observation) => {
      const at = Date.parse(observation?.at ?? "")
      return Number.isFinite(at) && at >= cutoff && typeof observation?.ok === "boolean"
    })
    const samples = recent.length || 1
    const successRate = recent.length
      ? Number((recent.filter((observation) => observation.ok).length / recent.length).toFixed(3))
      : entry.ok ? 1 : 0
    const quota = quotaState(entry, Date.parse(now))

    models.push({
      providerID,
      modelID,
      harness: safeIdentifier(health?.harness) ?? null,
      region: safeRegion(config.region),
      ok: entry.ok,
      reason: reasonCategory(entry.reason),
      checkedAt: roundHour(entry.checkedAt),
      samples,
      successRate,
      ...(quota.blocked ? { quotaBlocked: true } : {}),
      ...(config.includeLatency ? { latencyBucket: latencyBucket(entry.latencyMs) } : {}),
      ...(config.includeCapabilities ? { capabilities: safeCapabilities(entry.capabilities) ?? null } : {}),
    })
  }

  models.sort((a, b) => a.providerID.localeCompare(b.providerID) || a.modelID.localeCompare(b.modelID))
  return { schema: SCHEMA, generatedAt: roundHour(now), models }
}

export function writeFeed(payload, path) {
  atomicWrite(path, JSON.stringify(payload, null, 2))
  return path
}

const LATENCY_BUCKETS = new Set(["lt-1s", "1-3s", "3-10s", "gte-10s"])

/**
 * Validate and sanitise an incoming community feed. The server must never trust
 * a publisher to have used buildFeed itself.
 */
export function sanitizeFeedPayload(input, { maxModels = 1_000, now = new Date().toISOString() } = {}) {
  if (!input || input.schema !== SCHEMA) throw new Error("unsupported feed schema")
  if (!Array.isArray(input.models)) throw new Error("feed.models must be an array")
  if (input.models.length > maxModels) throw new Error(`feed has more than ${maxModels} models`)
  const generatedAt = Date.parse(input.generatedAt ?? "")
  if (!Number.isFinite(generatedAt)) throw new Error("feed.generatedAt is invalid")

  const models = []
  for (const raw of input.models) {
    const providerID = safeIdentifier(raw?.providerID)
    const modelID = safeIdentifier(raw?.modelID)
    if (!providerID || !modelID) throw new Error("invalid providerID or modelID")
    if (typeof raw.ok !== "boolean") throw new Error("model.ok must be boolean")
    const checkedAt = roundHour(raw.checkedAt)
    if (!checkedAt) throw new Error("model.checkedAt is invalid")
    const boundedCheckedAt = Date.parse(checkedAt) > Date.now() + 5 * 60_000 ? roundHour(now) : checkedAt
    const samples = Number(raw.samples)
    if (!Number.isInteger(samples) || samples < 1 || samples > 1_000_000) throw new Error("model.samples is invalid")
    const successRate = Number(raw.successRate)
    if (!Number.isFinite(successRate) || successRate < 0 || successRate > 1) throw new Error("model.successRate is invalid")

    models.push({
      providerID,
      modelID,
      harness: safeIdentifier(raw.harness),
      region: safeRegion(raw.region),
      ok: raw.ok,
      reason: reasonCategory(raw.reason),
      checkedAt: boundedCheckedAt,
      samples,
      successRate: Number(successRate.toFixed(3)),
      ...(raw.quotaBlocked === true ? { quotaBlocked: true } : {}),
      ...(LATENCY_BUCKETS.has(raw.latencyBucket) ? { latencyBucket: raw.latencyBucket } : {}),
      ...(raw.capabilities ? { capabilities: safeCapabilities(raw.capabilities) ?? null } : {}),
    })
  }

  return { schema: SCHEMA, generatedAt: roundHour(generatedAt), models }
}

export function mergeFeed(store, incoming, now = new Date().toISOString()) {
  const models = new Map((store?.models ?? []).map((model) => [feedKey(model), { ...model }]))
  for (const model of incoming.models) {
    const key = feedKey(model)
    const previous = models.get(key)
    if (!previous || Date.parse(model.checkedAt) >= Date.parse(previous.checkedAt)) {
      models.set(key, { ...model, reports: (previous?.reports ?? 0) + 1 })
    }
  }
  return {
    schema: SCHEMA,
    generatedAt: now,
    models: [...models.values()].sort((a, b) =>
      a.providerID.localeCompare(b.providerID) || a.modelID.localeCompare(b.modelID) || String(a.region).localeCompare(String(b.region)),
    ),
  }
}

function feedKey(model) {
  return `${model.providerID}/${model.modelID}|${model.harness ?? ""}|${model.region ?? ""}`
}

export async function publishFeed(payload, { url, token, fetchImpl = fetch, timeoutMs = 15_000, allowInsecure = false } = {}) {
  if (!url) throw new Error("feed publishing needs --url or LIFEGUARD_FEED_URL")
  assertSecureUrl(url, { allowInsecure })
  const headers = { "Content-Type": "application/json", "X-Model-Lifeguard-Feed": "v1" }
  if (token) headers.Authorization = `Bearer ${token}`
  const response = await fetchWithTimeout(url, { method: "POST", headers, body: JSON.stringify(payload) }, { timeoutMs, fetchImpl })
  return { ok: response.ok, status: response.status }
}

export function feedSummary(payload) {
  return {
    schema: payload?.schema ?? null,
    generatedAt: payload?.generatedAt ?? null,
    models: payload?.models?.length ?? 0,
    alive: payload?.models?.filter((model) => model.ok).length ?? 0,
    dead: payload?.models?.filter((model) => !model.ok).length ?? 0,
  }
}
