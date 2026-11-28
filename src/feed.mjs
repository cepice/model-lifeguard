// Opt-in community health feed.
//
// Disabled by default. A feed contains public model identifiers and coarse health
// signals only: no prompts, answers, API keys, session IDs, project names, exact
// latency or raw provider error bodies.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { homedir } from "node:os"
import { quotaState } from "./quota.mjs"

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
  const next = { ...defaultFeedConfig(), ...config, version: FEED_VERSION, enabled: config.enabled === true }
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(next, null, 2))
  return next
}

export function feedEnabled() {
  return loadFeedConfig().enabled === true
}

function roundHour(value) {
  const at = Date.parse(value ?? "")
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
  return { schema: SCHEMA, generatedAt: now, models }
}

export function writeFeed(payload, path) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(payload, null, 2))
  return path
}

export async function publishFeed(payload, { url, token, fetchImpl = fetch } = {}) {
  if (!url) throw new Error("feed publishing needs --url or LIFEGUARD_FEED_URL")
  const headers = { "Content-Type": "application/json", "X-Model-Lifeguard-Feed": "v1" }
  if (token) headers.Authorization = `Bearer ${token}`
  const response = await fetchImpl(url, { method: "POST", headers, body: JSON.stringify(payload) })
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
