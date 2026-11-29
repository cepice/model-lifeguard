// The health file: what was alive at the last probe.
//
// This is the piece that makes a fallback chain honest. Without it a chain keeps
// offering models that have quietly expired, and every turn pays for a failed
// request before moving on.

import { existsSync, readFileSync, renameSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { appendObservation } from "./reliability.mjs"
import { blockedUntil, quotaState, retryAfterMs } from "./quota.mjs"
import { safeID, safeModelKey } from "./keys.mjs"
import { atomicWrite, withFileLock } from "./fs.mjs"

export function defaultPath(harness) {
  if (harness !== undefined && harness !== null && !safeID(harness)) throw new Error("invalid harness identifier")
  const base = process.env.LIFEGUARD_HOME ?? join(homedir(), ".model-lifeguard")
  return join(base, harness ? `health-${harness}.json` : "health.json")
}

export function emptyHealth(harness) {
  return { version: 3, harness: harness ?? null, checkedAt: null, models: {} }
}

export function load(path) {
  if (!existsSync(path)) return emptyHealth()
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"))
    return {
      version: raw?.version ?? 1,
      harness: raw?.harness ?? null,
      checkedAt: raw?.checkedAt ?? null,
      models: raw?.models ?? {},
    }
  } catch (error) {
    try {
      renameSync(path, `${path}.broken-${Date.now()}`)
    } catch {
      // Keep the original file if it cannot be moved.
    }
    return emptyHealth()
  }
}

export function save(path, health) {
  atomicWrite(path, JSON.stringify(health, null, 2))
}

export function updateHealth(path, update) {
  return withFileLock(path, () => {
    const health = load(path)
    update(health)
    save(path, health)
    return health
  })
}

/**
 * Record one result. `ok: undefined` means the test was inconclusive, and the
 * previous verdict is kept — otherwise one timeout would disable a good model.
 */
export function record(health, key, result) {
  if (result.ok === undefined || !safeModelKey(key)) return health
  const previous = health.models[key] ?? {}
  const at = new Date().toISOString()
  const observed = appendObservation(previous, result, at)
  const until = result.ok ? undefined : blockedUntil(result)
  const quota = result.ok
    ? undefined
    : until
      ? {
          blockedUntil: until,
          retryAfterMs: retryAfterMs(result) ?? null,
          reason: result.reason ?? null,
          checkedAt: at,
        }
      : previous.quota

  health.models[key] = {
    ...observed,
    ok: result.ok,
    reason: result.reason ?? null,
    detail: result.detail ?? null,
    checkedAt: at,
    ...(result.source ? { source: result.source } : {}),
    ...(Number.isFinite(result.latencyMs) ? { latencyMs: Math.max(0, Math.round(result.latencyMs)) } : {}),
    ...(result.capabilities ? { capabilities: { ...result.capabilities, checkedAt: at } } : {}),
    ...(result.benchmarks ? { benchmarks: { ...result.benchmarks, checkedAt: at } } : {}),
    ...(result.publicBenchmarks ? { publicBenchmarks: { ...result.publicBenchmarks, checkedAt: at } } : {}),
    ...(quota ? { quota } : { quota: undefined }),
  }
  return health
}

/** Store public reference scores without changing the liveness verdict. */
export function recordPublicBenchmarks(health, key, report) {
  if (!safeModelKey(key) || !report || !Array.isArray(report.matches)) return health
  const previous = health.models[key] ?? {}
  health.models[key] = {
    ...previous,
    publicBenchmarks: { ...report, checkedAt: new Date().toISOString() },
  }
  return health
}

/** Store a completed real-task outcome without changing the liveness verdict. */
export function recordTask(health, key, result) {
  if (!safeModelKey(key) || typeof result?.ok !== "boolean") return health
  const previous = health.models[key] ?? {}
  const at = new Date().toISOString()
  const tasks = [...(Array.isArray(previous.tasks) ? previous.tasks : []), {
    ok: result.ok,
    outcome: result.outcome ?? (result.ok ? "succeeded" : "failed"),
    at,
    ...(Number.isFinite(result.steps) ? { steps: Math.max(0, Math.round(result.steps)) } : {}),
    ...(Number.isFinite(result.retries) ? { retries: Math.max(0, Math.round(result.retries)) } : {}),
    ...(Number.isFinite(result.toolFailures) ? { toolFailures: Math.max(0, Math.round(result.toolFailures)) } : {}),
    ...(Number.isFinite(result.switches) ? { switches: Math.max(0, Math.round(result.switches)) } : {}),
    ...(Number.isFinite(result.latencyMs) ? { latencyMs: Math.max(0, Math.round(result.latencyMs)) } : {}),
    ...(result.providerFailure === true ? { providerFailure: true } : {}),
  }].slice(-200)
  health.models[key] = { ...previous, tasks }
  return health
}

export function isDead(health, key, maxAgeMs = 21 * 24 * 60 * 60_000) {
  const entry = health?.models?.[key]
  if (!entry || entry.ok !== false) return false
  const at = Date.parse(entry.checkedAt ?? "")
  if (!Number.isFinite(at)) return true
  return Date.now() - at <= maxAgeMs
}

export function stale(health, maxAgeMs = 21 * 24 * 60 * 60_000) {
  const at = Date.parse(health?.checkedAt ?? "")
  if (!Number.isFinite(at)) return true
  return Date.now() - at > maxAgeMs
}

export function summary(health) {
  const entries = Object.entries(health?.models ?? {})
  const alive = entries.filter(([, e]) => e?.ok === true)
  const dead = entries.filter(([, e]) => e?.ok === false)
  const blocked = entries
    .map(([key, entry]) => ({ key, entry, state: quotaState(entry) }))
    .filter(({ state }) => state.blocked)
    .map(({ key, entry, state }) => ({
      key,
      until: state.until,
      remainingMs: state.remainingMs,
      reason: entry?.quota?.reason ?? entry?.reason ?? null,
    }))
  return {
    checkedAt: health?.checkedAt ?? null,
    total: entries.length,
    alive: alive.map(([key]) => key),
    dead: dead.map(([key, e]) => ({ key, reason: e.reason, checkedAt: e.checkedAt })),
    blocked,
  }
}
