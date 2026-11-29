// Shadow mode.
//
// Answers "what would happen if the current model failed?" without touching
// health data or configuration. It is deliberately read-only: the safest way to
// test a fallback chain is to predict it first.

import { isDead } from "./health.mjs"
import { quotaState, formatCountdown } from "./quota.mjs"
import { reliability } from "./reliability.mjs"
import { evaluatePolicy } from "./policy.mjs"
import { taskReliability } from "./task-quality.mjs"
import { selectPublicScore } from "./public-benchmarks.mjs"

export function shadow({
  chain = [],
  models = [],
  health,
  configuredProviders,
  from = null,
  maxAttempts = 10,
  minScore = 0,
  policy,
  now = new Date(),
  monthlySpend = 0,
}) {
  const byKey = new Map(models.map((model) => [model.key, model]))
  const providerSet = configuredProviders?.length ? new Set(configuredProviders) : undefined
  const indexOfFrom = from ? chain.indexOf(from) : -1
  const start = indexOfFrom >= 0 ? indexOfFrom + 1 : 0
  const ordered = start > 0
    ? [...chain.slice(start).map((key, i) => ({ key, position: start + i + 1 })), ...chain.slice(0, start).map((key, i) => ({ key, position: i + 1 }))]
    : chain.map((key, i) => ({ key, position: i + 1 }))

  const skipped = []
  let selected = null

  for (const { key, position } of ordered) {
    const model = byKey.get(key)
    const reasons = []

    if (!key || !key.includes("/")) reasons.push("invalid-model")
    if (providerSet && key && !providerSet.has(key.split("/")[0])) reasons.push("provider-unavailable")
    if (!model && key && !/(^|\/)[^/]*(-free|:free)$/i.test(key)) reasons.push("unknown-model")
    if (model && !model.tools) reasons.push("no-tools")
    if (isDead(health, key)) reasons.push("dead")
    const quota = quotaState(health?.models?.[key])
    if (quota.blocked) reasons.push(`quota-blocked:${formatCountdown(quota.remainingMs)}`)
    const score = reliability(health, key)
    if (minScore > 0 && score.score !== null && score.score < minScore) {
      reasons.push(`low-reliability:${score.score}`)
    }
    if (position > maxAttempts) reasons.push("beyond-retry-budget")
    if (policy) {
      const verdict = evaluatePolicy({
        policy,
        model: model ?? { key, providerID: key.split("/")[0], id: key.slice(key.indexOf("/") + 1) },
        health,
        now,
        monthlySpend,
      })
      for (const violation of verdict.violations) reasons.push(`policy-${violation.code}`)
    }

    if (reasons.length) {
      skipped.push({ key, position, reasons })
      continue
    }

    const task = taskReliability(health, key)
    const publicScore = policy?.publicBenchmark
      ? selectPublicScore(health?.models?.[key]?.publicBenchmarks, policy.publicBenchmark)
      : null
    selected = {
      key,
      position,
      free: model ? model.free || /(^|\/)[^/]*(-free|:free)$/i.test(key) : /(^|\/)[^/]*(-free|:free)$/i.test(key),
      outputPerMillion: model?.output ?? null,
      context: model?.context ?? null,
      reliability: score.score,
      reliabilityStatus: score.status,
      quality: {
        localBenchmark: health?.models?.[key]?.benchmarks?.score ?? null,
        publicBenchmark: publicScore?.benchmark ?? null,
        publicScore: publicScore?.score ?? null,
        taskScore: task.score,
        taskSamples: task.samples,
      },
    }
    break
  }

  return {
    from: from ?? null,
    selected,
    skipped,
    budget: { maxAttempts, withinBudget: selected ? selected.position <= maxAttempts : false },
    changes: { health: false, config: false },
  }
}

export function formatShadow(report) {
  const lines = [
    `shadow: from ${report.from ?? "chain start"}`,
    report.selected
      ? `would switch to: ${report.selected.key} (position ${report.selected.position})`
      : "would switch to: nothing — every candidate was skipped",
  ]

  if (report.selected) {
    const price = report.selected.free ? "free" : `$${report.selected.outputPerMillion}/Mtok output`
    const score = report.selected.reliability === null ? "unknown" : `${report.selected.reliability}/100`
    lines.push(`estimated: ${price}, reliability ${score}`)
    const quality = report.selected.quality
    const qualityParts = []
    if (quality.localBenchmark !== null) qualityParts.push(`local bench ${quality.localBenchmark}`)
    if (quality.publicScore !== null) qualityParts.push(`${quality.publicBenchmark} ${quality.publicScore}`)
    if (quality.taskScore !== null) qualityParts.push(`real tasks ${quality.taskScore}/100 (${quality.taskSamples} samples)`)
    if (qualityParts.length) lines.push(`quality: ${qualityParts.join(", ")}`)
  }

  if (report.skipped.length) {
    lines.push("", "skipped:")
    for (const entry of report.skipped) {
      lines.push(`  ${entry.position}. ${entry.key || "(invalid)"} — ${entry.reasons.join(", ")}`)
    }
  }

  lines.push("", "no health file or configuration was changed.")
  return lines.join("\n")
}
