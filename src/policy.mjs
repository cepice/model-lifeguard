// User-authored model policy.
//
// The policy never chooses a model on its own. It answers one question: "is this
// candidate allowed right now?" Doctor and shadow use the same evaluator, so a
// rule cannot mean one thing in a report and another in routing.

import { looksFree } from "./catalog.mjs"
import { PUBLIC_BENCHMARKS, selectPublicScore } from "./public-benchmarks.mjs"
import { taskReliability } from "./task-quality.mjs"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { atomicWrite } from "./fs.mjs"

export function defaultPolicy() {
  return {
    version: 1,
    timezone: "UTC",
    maxMonthlyUsd: null,
    qualityFloor: null,
    publicQualityFloor: null,
    publicBenchmark: "swe-bench-verified-bash",
    taskQualityFloor: null,
    taskMinSamples: 5,
    freeOnlyHours: [],
    preferProviders: [],
    denyProviders: [],
    allowModels: [],
    denyModels: [],
    requireTools: true,
  }
}

export function policyPath() {
  const base = process.env.LIFEGUARD_HOME ?? join(homedir(), ".model-lifeguard")
  return join(base, "policy.json")
}

export function loadPolicy(path = policyPath()) {
  if (!existsSync(path)) return defaultPolicy()
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"))
    return { ...defaultPolicy(), ...raw, version: 1 }
  } catch {
    return defaultPolicy()
  }
}

export function validTimezone(zone) {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions()
    return true
  } catch {
    return false
  }
}

export function validFreeHours(windows) {
  return Array.isArray(windows) && windows.every((window) =>
    window && /^\d{1,2}:\d{2}$/.test(window.start ?? "") && /^\d{1,2}:\d{2}$/.test(window.end ?? ""),
  )
}

export function savePolicy(policy, path = policyPath()) {
  const next = { ...defaultPolicy(), ...policy, version: 1 }
  if (!validTimezone(next.timezone)) throw new Error("invalid policy timezone")
  if (!validFreeHours(next.freeOnlyHours)) throw new Error("invalid policy free-only hours")
  if (!PUBLIC_BENCHMARKS[next.publicBenchmark]) throw new Error("invalid public benchmark")
  for (const field of ["qualityFloor", "publicQualityFloor", "taskQualityFloor"]) {
    if (next[field] !== null && next[field] !== undefined && (!Number.isFinite(Number(next[field])) || Number(next[field]) < 0 || Number(next[field]) > 100)) {
      throw new Error(`invalid ${field}`)
    }
  }
  if (!Number.isInteger(Number(next.taskMinSamples)) || Number(next.taskMinSamples) < 1) throw new Error("invalid task minimum samples")
  atomicWrite(path, JSON.stringify(next, null, 2))
  return next
}

function wildcard(value, pattern) {
  if (pattern === "*") return true
  const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")
  return new RegExp(`^${escaped}$`, "i").test(String(value))
}

function matchesAny(value, patterns) {
  return patterns.some((pattern) => wildcard(value, pattern))
}

function parseClock(value) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? ""))
  if (!match) return undefined
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour > 23 || minute > 59) return undefined
  return hour * 60 + minute
}

function localMinutes(now, timezone) {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(now)
    const hour = Number(parts.find((part) => part.type === "hour")?.value ?? 0)
    const minute = Number(parts.find((part) => part.type === "minute")?.value ?? 0)
    return hour * 60 + minute
  } catch {
    throw new Error(`invalid policy timezone: ${timezone}`)
  }
}

function inWindow(minutes, window) {
  const start = parseClock(window?.start)
  const end = parseClock(window?.end)
  if (start === undefined || end === undefined) return false
  if (start === end) return true
  if (start < end) return minutes >= start && minutes < end
  return minutes >= start || minutes < end
}

export function evaluatePolicy({
  policy = defaultPolicy(),
  model,
  health,
  now = new Date(),
  monthlySpend = 0,
}) {
  const violations = []
  const key = model?.key ?? (model?.providerID && model?.id ? `${model.providerID}/${model.id}` : "")
  const provider = model?.providerID ?? key.split("/")[0] ?? ""
  const free = model ? looksFree(model) : /(^|\/)[^/]*(-free|:free)$/i.test(key)
  const add = (code, message) => violations.push({ code, message })

  if (matchesAny(provider, policy.denyProviders ?? [])) add("provider-denied", `Provider ${provider} is denied by policy.`)
  if (key && matchesAny(key, policy.denyModels ?? [])) add("model-denied", `Model ${key} is denied by policy.`)
  if ((policy.allowModels ?? []).length && (!key || !matchesAny(key, policy.allowModels))) {
    add("model-not-allowed", `Model ${key || "(unknown)"} is not in the allowlist.`)
  }
  if (policy.requireTools !== false && model?.tools === false) add("tools-required", "Policy requires tool-capable models.")

  if (policy.qualityFloor !== null && policy.qualityFloor !== undefined) {
    const floor = Number(policy.qualityFloor)
    const score = health?.models?.[key]?.benchmarks?.score
    if (!Number.isFinite(score)) add("quality-unknown", `No local benchmark score is available for ${key}.`)
    else if (score < floor) add("quality-below-floor", `Local benchmark score ${score} is below the policy floor ${floor}.`)
  }

  if (policy.publicQualityFloor !== null && policy.publicQualityFloor !== undefined) {
    const floor = Number(policy.publicQualityFloor)
    const benchmark = policy.publicBenchmark ?? "swe-bench-verified-bash"
    const report = health?.models?.[key]?.publicBenchmarks
    const match = selectPublicScore(report, benchmark)
    const fetchedAt = Date.parse(report?.fetchedAt ?? "")
    const referenceAge = now.getTime() - fetchedAt
    const stale = report?.stale === true || !Number.isFinite(fetchedAt) || referenceAge > 30 * 86_400_000 || referenceAge < -5 * 60_000
    if (!match) add("public-quality-unknown", `No unambiguous ${benchmark} result is stored for ${key}.`)
    else if (stale) add("public-quality-stale", `Public benchmark reference data for ${key} is stale.`)
    else if (match.score < floor) add("public-quality-below-floor", `${benchmark} score ${match.score} is below the policy floor ${floor}.`)
  }

  if (policy.taskQualityFloor !== null && policy.taskQualityFloor !== undefined) {
    const floor = Number(policy.taskQualityFloor)
    const minSamples = Math.max(1, Number(policy.taskMinSamples ?? 5))
    const task = taskReliability(health, key)
    if (task.samples < minSamples) add("task-quality-unknown", `Only ${task.samples} real-task sample(s) for ${key}; ${minSamples} required.`)
    else if (task.score < floor) add("task-quality-below-floor", `Real-task success score ${task.score} is below the policy floor ${floor}.`)
  }

  if (policy.maxMonthlyUsd !== null && policy.maxMonthlyUsd !== undefined && !free) {
    const budget = Number(policy.maxMonthlyUsd)
    const spend = Number(monthlySpend ?? 0)
    if (Number.isFinite(budget) && Number.isFinite(spend) && spend >= budget) {
      add("budget-exhausted", `Monthly spend $${spend} has reached the $${budget} budget.`)
    }
  }

  if (!validTimezone(policy.timezone ?? "UTC")) {
    add("policy-invalid-timezone", `Invalid policy timezone: ${policy.timezone}`)
  } else if ((policy.freeOnlyHours ?? []).length && !validFreeHours(policy.freeOnlyHours)) {
    add("policy-invalid-free-hours", "Free-only windows are not valid 24-hour ranges.")
  } else if ((policy.freeOnlyHours ?? []).length && !free) {
    const minutes = localMinutes(now, policy.timezone ?? "UTC")
    const allowedNow = policy.freeOnlyHours.some((window) => inWindow(minutes, window))
    if (!allowedNow) add("outside-free-hours", `Paid models are allowed only during the configured free-only windows (${policy.timezone}).`)
  }

  return {
    allowed: violations.length === 0,
    key,
    free,
    preferred: matchesAny(provider, policy.preferProviders ?? []),
    violations,
  }
}

export function policySummary(policy = defaultPolicy()) {
  return {
    timezone: policy.timezone,
    maxMonthlyUsd: policy.maxMonthlyUsd,
    qualityFloor: policy.qualityFloor,
    publicQualityFloor: policy.publicQualityFloor,
    publicBenchmark: policy.publicBenchmark,
    taskQualityFloor: policy.taskQualityFloor,
    taskMinSamples: policy.taskMinSamples,
    freeOnlyHours: policy.freeOnlyHours ?? [],
    preferProviders: policy.preferProviders ?? [],
    denyProviders: policy.denyProviders ?? [],
    allowModels: policy.allowModels ?? [],
    denyModels: policy.denyModels ?? [],
    requireTools: policy.requireTools !== false,
  }
}
