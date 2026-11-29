// The model catalog, from models.dev.
//
// models.dev is harness-independent: it publishes providers, model IDs, prices,
// release dates and tool support for 300+ providers. Reading it here is what
// lets the same probe and the same cost comparison work for OpenCode, Codex,
// [CC] or anything else that speaks to the same providers.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { homedir } from "node:os"

const CATALOG_URL = "https://models.dev/api.json"
const CACHE_TTL_MS = 6 * 60 * 60_000
const FETCH_TIMEOUT_MS = 15_000

let cache
let info

function baseDir() {
  return process.env.LIFEGUARD_HOME ?? join(homedir(), ".model-lifeguard")
}

export function catalogCachePath() {
  return join(baseDir(), "catalog-cache.json")
}

function unavailable(message, cause) {
  const error = new Error(`catalog-unavailable: ${message}`)
  error.code = "catalog-unavailable"
  error.cause = cause
  return error
}

function validCatalog(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function readDiskCache(path = catalogCachePath()) {
  if (!existsSync(path)) return undefined
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"))
    const fetchedAt = Date.parse(raw?.fetchedAt ?? "")
    if (!validCatalog(raw?.data) || !Number.isFinite(fetchedAt)) return undefined
    return { data: raw.data, at: fetchedAt }
  } catch {
    return undefined
  }
}

function writeDiskCache(data, at, path = catalogCachePath()) {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.tmp-${process.pid}`
  writeFileSync(temp, JSON.stringify({ version: 1, fetchedAt: new Date(at).toISOString(), data }))
  renameSync(temp, path)
}

function setInfo(next) {
  info = next
  return info
}

/**
 * Return the raw catalog object. Network failures fall back to the last disk
 * cache and are exposed through catalogInfo(), not by changing this return type.
 */
export async function catalog({
  force = false,
  fetchImpl = fetch,
  timeoutMs = FETCH_TIMEOUT_MS,
  now = Date.now,
} = {}) {
  if (!force && cache && now() - cache.at < CACHE_TTL_MS) {
    setInfo({ available: true, stale: false, fetchedAt: new Date(cache.at).toISOString(), source: "memory" })
    return cache.data
  }

  try {
    const response = await fetchImpl(CATALOG_URL, {
      headers: { "user-agent": "model-lifeguard" },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response?.ok) throw new Error(`models.dev returned ${response?.status ?? "no response"}`)
    const data = await response.json()
    if (!validCatalog(data)) throw new Error("models.dev returned an invalid catalog")

    const at = now()
    cache = { data, at }
    try {
      writeDiskCache(data, at)
    } catch (error) {
      // A read-only home should not make an otherwise successful fetch fail.
      setInfo({ available: true, stale: false, fetchedAt: new Date(at).toISOString(), source: "network", cacheError: String(error) })
      return data
    }
    setInfo({ available: true, stale: false, fetchedAt: new Date(at).toISOString(), source: "network" })
    return data
  } catch (error) {
    const disk = readDiskCache()
    if (disk) {
      cache = disk
      setInfo({
        available: true,
        stale: true,
        fetchedAt: new Date(disk.at).toISOString(),
        source: "disk",
        error: String(error?.message ?? error),
      })
      return disk.data
    }
    setInfo({ available: false, stale: true, fetchedAt: null, source: null, error: String(error?.message ?? error) })
    throw unavailable("no network response and no disk cache", error)
  }
}

/** Metadata for the most recent catalog() call in this process. */
export function catalogInfo() {
  if (info) return { ...info }
  const disk = readDiskCache()
  if (!disk) return { available: false, stale: true, fetchedAt: null, source: null, error: "catalog not loaded" }
  return { available: true, stale: true, fetchedAt: new Date(disk.at).toISOString(), source: "disk" }
}

/** Flatten the catalog into one list of models with a providerID attached. */
export function flatten(raw) {
  const out = []
  for (const [providerID, provider] of Object.entries(raw ?? {})) {
    for (const [modelID, model] of Object.entries(provider?.models ?? {})) {
      const cost = model?.cost ?? {}
      const input = Number(cost.input ?? 0)
      const output = Number(cost.output ?? 0)
      out.push({
        providerID,
        providerName: provider?.name ?? providerID,
        id: modelID,
        key: `${providerID}/${modelID}`,
        name: model?.name ?? modelID,
        free: input === 0 && output === 0,
        input,
        output,
        tools: model?.tool_call !== false,
        context: model?.limit?.context ?? 0,
        released: model?.release_date ? Date.parse(model.release_date) : 0,
        canonicalModelID: model?.canonical_model_id ?? null,
        family: model?.family ?? null,
      })
    }
  }
  return out
}

export function isFreeKey(key) {
  return /(^|\/)[^/]*(-free|:free)$/i.test(key)
}

/** Free either by published price or by the free suffix providers use. */
export function looksFree(model) {
  return model.free || isFreeKey(model.key) || isFreeKey(model.id)
}

export function formatCost(model) {
  if (looksFree(model)) return "free"
  return `$${model.input}/$${model.output} per Mtok`
}

export function daysSince(timestamp) {
  if (!timestamp) return Infinity
  return (Date.now() - timestamp) / 86_400_000
}
