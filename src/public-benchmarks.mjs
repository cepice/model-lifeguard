// Public benchmark reference data.
//
// These are published third-party results, not local evaluations. SWE-bench is
// an agent benchmark, so only the comparable mini-SWE-agent bash-only rows are
// used. LiveCodeBench is aggregated from the official per-question JSON. Model
// matching is conservative: ambiguous names never become a policy score.

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { atomicWrite } from "./fs.mjs"
import { fetchWithTimeout } from "./http.mjs"

const SWE_URL = "https://raw.githubusercontent.com/SWE-bench/swe-bench.github.io/master/data/leaderboards.json"
const LCB_URL = "https://livecodebench.github.io/performances_generation.json"
const CACHE_TTL_MS = 12 * 60 * 60_000
const MAX_RESPONSE_BYTES = 25 * 1024 * 1024

export const PUBLIC_BENCHMARKS = {
  "swe-bench-verified-bash": {
    name: "SWE-bench Verified (mini-SWE-agent, bash-only)",
    metric: "percent_resolved",
    unit: "%",
    higherIsBetter: true,
    url: "https://www.swebench.com/verified",
    scope: "model-plus-fixed-agent",
  },
  "livecodebench-code-generation": {
    name: "LiveCodeBench code generation (release_v6)",
    metric: "pass_at_1",
    unit: "%",
    higherIsBetter: true,
    url: "https://livecodebench.github.io/leaderboard",
    scope: "model",
  },
}

let memory

function baseDir() {
  return process.env.LIFEGUARD_HOME ?? join(homedir(), ".model-lifeguard")
}

export function publicBenchmarksCachePath() {
  return join(baseDir(), "public-benchmarks-cache.json")
}

function timestamp(value) {
  const at = Date.parse(value ?? "")
  return Number.isFinite(at) ? at : 0
}

function validScore(value) {
  return Number.isFinite(value) && value >= 0 && value <= 100
}

function validEntry(entry) {
  return entry && typeof entry === "object" &&
    typeof entry.modelName === "string" && entry.modelName.length > 0 && entry.modelName.length <= 300 &&
    validScore(Number(entry.score)) && Number.isInteger(Number(entry.samples)) && Number(entry.samples) >= 0 &&
    entry.conditions && typeof entry.conditions === "object" && !Array.isArray(entry.conditions)
}

function validCache(raw) {
  const at = timestamp(raw?.fetchedAt)
  return Boolean(at) && at <= Date.now() + 5 * 60_000 && raw?.version === 1 &&
    raw?.sources && typeof raw.sources === "object" &&
    Object.entries(PUBLIC_BENCHMARKS).every(([id]) =>
      Array.isArray(raw.sources[id]) && raw.sources[id].length <= 10_000 && raw.sources[id].every(validEntry),
    )
}

function readDiskCache(path = publicBenchmarksCachePath()) {
  if (!existsSync(path)) return undefined
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"))
    return validCache(raw) ? raw : undefined
  } catch {
    return undefined
  }
}

async function fetchJson(url, { timeoutMs = 20_000, fetchImpl = fetch } = {}) {
  const response = await fetchWithTimeout(url, {
    headers: { "user-agent": "model-lifeguard" },
  }, { timeoutMs, fetchImpl })
  if (!response?.ok) throw new Error(`public benchmark source returned ${response?.status ?? "no response"}`)
  const text = await response.text()
  if (text.length > MAX_RESPONSE_BYTES) throw new Error("public benchmark response is too large")
  try {
    return JSON.parse(text)
  } catch {
    throw new Error("public benchmark source returned invalid JSON")
  }
}

function normalizeSwe(raw) {
  const verified = raw?.leaderboards?.find((board) => board?.name === "Verified")
  if (!Array.isArray(verified?.results)) throw new Error("SWE-bench Verified data is missing")
  const byName = new Map()
  for (const row of verified.results) {
    if (!/mini-swe-agent/i.test(row?.agent ?? "")) continue
    if (!validScore(Number(row?.resolved)) || typeof row?.name !== "string") continue
    const previous = byName.get(row.name)
    if (!previous || timestamp(row.date) > timestamp(previous.date)) byName.set(row.name, row)
  }
  if (!byName.size) throw new Error("SWE-bench has no comparable mini-SWE-agent rows")
  return [...byName.values()].map((row) => ({
    modelName: row.name,
    displayName: row.model_display ?? row.name,
    score: Number(row.resolved),
    samples: 500,
    date: row.date ?? null,
    checked: row.checked === true,
    conditions: {
      agent: row.agent,
      agentVersion: row["mini-swe-agent_version"] ?? null,
      openSourceSystem: row.os_system === true,
      openSourceModel: row.os_model === true,
    },
    sourceUrl: PUBLIC_BENCHMARKS["swe-bench-verified-bash"].url,
  }))
}

function normalizeLcb(raw) {
  if (!Array.isArray(raw?.performances) || !raw.performances.length) {
    throw new Error("LiveCodeBench performance data is missing")
  }
  const metadata = new Map((raw.models ?? []).map((model) => [model?.model_repr, model]))
  const groups = new Map()
  for (const row of raw.performances) {
    const modelName = row?.model
    const score = Number(row?.["pass@1"])
    if (typeof modelName !== "string" || !validScore(score)) continue
    const group = groups.get(modelName) ?? { total: 0, count: 0, minDate: Infinity, maxDate: -Infinity }
    group.total += score
    group.count++
    group.minDate = Math.min(group.minDate, Number(row.date))
    group.maxDate = Math.max(group.maxDate, Number(row.date))
    groups.set(modelName, group)
  }
  if (!groups.size) throw new Error("LiveCodeBench has no valid performance rows")
  return [...groups.entries()].map(([modelName, group]) => {
    const meta = metadata.get(modelName) ?? {}
    return {
      modelName,
      displayName: modelName,
      apiName: meta.model_name ?? null,
      score: Math.round((group.total / group.count) * 10) / 10,
      samples: group.count,
      dateRange: [
        Number.isFinite(group.minDate) ? new Date(group.minDate).toISOString().slice(0, 10) : null,
        Number.isFinite(group.maxDate) ? new Date(group.maxDate).toISOString().slice(0, 10) : null,
      ],
      checked: false,
      conditions: {
        dataset: "release_v6",
        metric: "pass@1",
        aggregation: "mean over published per-question results",
        modelStyle: meta.model_style ?? null,
      },
      sourceUrl: meta.link ?? PUBLIC_BENCHMARKS["livecodebench-code-generation"].url,
    }
  })
}

function normalizeSources(swe, lcb) {
  return {
    "swe-bench-verified-bash": normalizeSwe(swe),
    "livecodebench-code-generation": normalizeLcb(lcb),
  }
}

export async function loadPublicBenchmarks({
  force = false,
  fetchImpl = fetch,
  timeoutMs = 20_000,
  now = Date.now,
} = {}) {
  const current = now()
  if (!force && memory && current - memory.at < CACHE_TTL_MS) {
    return { ...memory, stale: false, source: "memory" }
  }
  try {
    const [swe, lcb] = await Promise.all([
      fetchJson(SWE_URL, { timeoutMs, fetchImpl }),
      fetchJson(LCB_URL, { timeoutMs, fetchImpl }),
    ])
    const sources = normalizeSources(swe, lcb)
    const at = current
    memory = { version: 1, at, fetchedAt: new Date(at).toISOString(), sources }
    try {
      atomicWrite(publicBenchmarksCachePath(), JSON.stringify(memory, null, 2))
    } catch {
      // A read-only home must not make public reference data unusable.
    }
    return { ...memory, stale: false, source: "network" }
  } catch (error) {
    const disk = readDiskCache()
    if (disk) {
      memory = { ...disk, at: timestamp(disk.fetchedAt) }
      return { ...memory, stale: current - memory.at >= CACHE_TTL_MS, source: "disk", error: String(error?.message ?? error) }
    }
    const failure = new Error(`public-benchmarks-unavailable: ${String(error?.message ?? error)}`)
    failure.code = "public-benchmarks-unavailable"
    throw failure
  }
}

function modelTokens(value) {
  return String(value ?? "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map((token) => token.replace(/^0+(?=\d)/, ""))
    .sort()
}

function modelKey(value) {
  return modelTokens(value).join(":")
}

function modelAliases(model) {
  const values = [model?.name, model?.id, model?.canonicalModelID, model?.family]
  const out = new Set()
  for (const value of values) {
    if (typeof value !== "string" || !value.trim()) continue
    out.add(modelKey(value))
    if (value.includes("/")) out.add(modelKey(value.slice(value.indexOf("/") + 1)))
  }
  return out
}

function entryNames(entry) {
  return [entry?.modelName, entry?.displayName, entry?.apiName].filter((value) => typeof value === "string" && value)
}

function sameName(a, b) {
  return String(a).trim().toLowerCase() === String(b).trim().toLowerCase()
}

export function comparePublicBenchmarks({ model, data, source, benchmarkModel } = {}) {
  const selected = source ? [source] : Object.keys(PUBLIC_BENCHMARKS)
  const unknown = selected.find((id) => !PUBLIC_BENCHMARKS[id])
  if (unknown) throw new Error(`unknown public benchmark "${unknown}". Known: ${Object.keys(PUBLIC_BENCHMARKS).join(", ")}`)
  const aliases = modelAliases(model)
  const matches = []
  const ambiguous = []

  for (const id of selected) {
    const entries = data?.sources?.[id] ?? []
    let sourceMatches = []
    for (const entry of entries) {
      const names = entryNames(entry)
      const manual = benchmarkModel && names.some((name) => sameName(name, benchmarkModel))
      const automatic = !benchmarkModel && names.some((name) => aliases.has(modelKey(name)))
      if (manual || automatic) sourceMatches.push({ entry, matchType: manual ? "manual" : "normalized" })
    }
    if (sourceMatches.length > 1) ambiguous.push(id)
    for (const { entry, matchType } of sourceMatches) {
      matches.push({
        benchmark: id,
        benchmarkName: PUBLIC_BENCHMARKS[id].name,
        metric: PUBLIC_BENCHMARKS[id].metric,
        unit: PUBLIC_BENCHMARKS[id].unit,
        scope: PUBLIC_BENCHMARKS[id].scope,
        modelName: entry.modelName,
        score: entry.score,
        samples: entry.samples,
        date: entry.date ?? entry.dateRange?.[1] ?? null,
        dateRange: entry.dateRange ?? null,
        checked: entry.checked === true,
        conditions: entry.conditions ?? {},
        sourceUrl: entry.sourceUrl,
        matchType,
      })
    }
  }

  matches.sort((a, b) => a.benchmark.localeCompare(b.benchmark) || timestamp(b.date) - timestamp(a.date))
  return {
    model: model?.key ?? null,
    comparedAt: new Date().toISOString(),
    fetchedAt: data?.fetchedAt ?? null,
    stale: data?.stale === true,
    source: data?.source ?? null,
    matches,
    ambiguous,
  }
}

export function selectPublicScore(report, benchmark) {
  const matches = (report?.matches ?? []).filter((match) => match?.benchmark === benchmark && validScore(Number(match?.score)))
  if (!matches.length) return null
  const names = new Set(matches.map((match) => modelKey(match.modelName)))
  if (names.size > 1) return null
  return [...matches].sort((a, b) => timestamp(b.date) - timestamp(a.date))[0]
}

export function formatPublicBenchmarkReport(report) {
  const lines = [
    `public benchmarks: ${report.model ?? "unknown model"}`,
    `reference data: ${report.fetchedAt ?? "unknown"} (${report.stale ? "stale cache" : report.source ?? "unknown source"})`,
  ]
  if (!report.matches.length) {
    lines.push("no unambiguous published result matched this model")
  } else {
    for (const match of report.matches) {
      const checked = match.checked ? ", checked" : ""
      lines.push(`  ${match.benchmark}: ${match.score}${match.unit} (${match.samples} task(s), ${match.date ?? "unknown date"}${checked})`)
      lines.push(`    ${match.modelName} — ${match.sourceUrl}`)
    }
  }
  if (report.ambiguous.length) lines.push(`ambiguous: ${report.ambiguous.join(", ")} — choose --benchmark-model explicitly`)
  lines.push("", "published scores are reference data, not a local evaluation or a guarantee of quality.")
  return lines.join("\n")
}
