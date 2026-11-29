// Private multi-machine health sync.
//
// Unlike the community feed, this carries full health observations between
// machines the user explicitly trusts. Endpoint and token are supplied at run
// time and never stored in sync.json.

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { defaultPath, load, save } from "./health.mjs"
import { safeID, safeModelKey } from "./keys.mjs"
import { atomicWrite } from "./fs.mjs"
import { assertSecureUrl, fetchWithTimeout } from "./http.mjs"

function baseDir() {
  return process.env.LIFEGUARD_HOME ?? join(homedir(), ".model-lifeguard")
}

export function syncConfigPath() {
  return join(baseDir(), "sync.json")
}

export function defaultSyncConfig() {
  return { version: 1, machineID: null, harnesses: [] }
}

export function loadSyncConfig(path = syncConfigPath()) {
  if (!existsSync(path)) return defaultSyncConfig()
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"))
    return { ...defaultSyncConfig(), ...raw, version: 1 }
  } catch {
    return defaultSyncConfig()
  }
}

export function saveSyncConfig(config, path = syncConfigPath()) {
  if (config.machineID !== null && config.machineID !== undefined && !safeID(config.machineID)) {
    throw new Error("invalid machine ID")
  }
  const next = {
    ...defaultSyncConfig(),
    ...config,
    version: 1,
    harnesses: Array.isArray(config.harnesses) ? config.harnesses.filter((entry) => safeID(entry)) : [],
  }
  atomicWrite(path, JSON.stringify(next, null, 2))
  return next
}

function timestamp(value) {
  const at = Date.parse(value ?? "")
  return Number.isFinite(at) ? at : 0
}

function newest(a, b) {
  return timestamp(b?.checkedAt) > timestamp(a?.checkedAt) ? b : a
}

function mergeObservations(a, b) {
  const all = [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]
  const seen = new Set()
  return all
    .filter((entry) => {
      const key = `${entry?.at ?? ""}|${entry?.ok ?? ""}|${entry?.reason ?? ""}|${entry?.source ?? ""}|${entry?.latencyMs ?? ""}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .sort((x, y) => timestamp(x?.at) - timestamp(y?.at))
    .slice(-200)
}

function mergeTasks(a, b) {
  const all = [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]
  const seen = new Set()
  return all
    .filter((entry) => {
      const key = `${entry?.at ?? ""}|${entry?.ok ?? ""}|${entry?.outcome ?? ""}|${entry?.steps ?? ""}|${entry?.retries ?? ""}|${entry?.toolFailures ?? ""}|${entry?.switches ?? ""}|${entry?.latencyMs ?? ""}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .sort((x, y) => timestamp(x?.at) - timestamp(y?.at))
    .slice(-200)
}

export function mergeHealth(local, remote, now = new Date().toISOString()) {
  if (!remote?.models) return local
  const models = { ...(local?.models ?? {}) }
  for (const [key, incoming] of Object.entries(remote.models ?? {})) {
    if (!safeModelKey(key)) continue
    const current = models[key]
    if (!current) {
      models[key] = {
        ...incoming,
        observations: mergeObservations([], incoming.observations),
        tasks: mergeTasks([], incoming.tasks),
      }
      continue
    }
    const latest = newest(current, incoming)
    models[key] = {
      ...latest,
      observations: mergeObservations(current.observations, incoming.observations),
      tasks: mergeTasks(current.tasks, incoming.tasks),
      capabilities: newest({ checkedAt: current.capabilities?.checkedAt, capabilities: current.capabilities }, { checkedAt: incoming.capabilities?.checkedAt, capabilities: incoming.capabilities }).capabilities,
      benchmarks: newest({ checkedAt: current.benchmarks?.checkedAt, benchmarks: current.benchmarks }, { checkedAt: incoming.benchmarks?.checkedAt, benchmarks: incoming.benchmarks }).benchmarks,
      publicBenchmarks: newest({ checkedAt: current.publicBenchmarks?.checkedAt, publicBenchmarks: current.publicBenchmarks }, { checkedAt: incoming.publicBenchmarks?.checkedAt, publicBenchmarks: incoming.publicBenchmarks }).publicBenchmarks,
      quota: newest({ checkedAt: current.quota?.checkedAt, quota: current.quota }, { checkedAt: incoming.quota?.checkedAt, quota: incoming.quota }).quota,
    }
  }
  return {
    version: Math.max(local?.version ?? 1, remote?.version ?? 1),
    harness: local?.harness ?? remote?.harness ?? null,
    checkedAt: timestamp(remote?.checkedAt) > timestamp(local?.checkedAt) ? remote.checkedAt : local?.checkedAt ?? now,
    models,
  }
}

function endpoint(url, harness) {
  if (!url) throw new Error("sync needs --url or LIFEGUARD_SYNC_URL")
  const parsed = new URL(url)
  parsed.pathname = `${parsed.pathname.replace(/\/$/, "")}/v1/private/health`
  parsed.searchParams.set("harness", harness)
  return parsed.toString()
}

export async function pushHealth({ url, token, machineID, harness = "opencode", fetchImpl = fetch, timeoutMs = 15_000, allowInsecure = false } = {}) {
  if (!token) throw new Error("sync needs LIFEGUARD_SYNC_TOKEN")
  if (!machineID) throw new Error("sync needs a machine ID; run `lifeguard sync init --machine-id ...`")
  const target = endpoint(url, harness)
  assertSecureUrl(target, { allowInsecure })
  const health = load(defaultPath(harness))
  const response = await fetchWithTimeout(target, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ machineID, harness, health }),
  }, { timeoutMs, fetchImpl })
  return { ok: response.ok, status: response.status }
}

export async function pullHealth({ url, token, harness = "opencode", fetchImpl = fetch, timeoutMs = 15_000, allowInsecure = false } = {}) {
  if (!token) throw new Error("sync needs LIFEGUARD_SYNC_TOKEN")
  const target = endpoint(url, harness)
  assertSecureUrl(target, { allowInsecure })
  const response = await fetchWithTimeout(target, { headers: { Authorization: `Bearer ${token}` } }, { timeoutMs, fetchImpl })
  if (!response.ok) return { ok: false, status: response.status }
  const body = await response.json()
  const local = load(defaultPath(harness))
  const merged = mergeHealth(local, body.health)
  save(defaultPath(harness), merged)
  return { ok: true, status: response.status, models: Object.keys(merged.models).length }
}
