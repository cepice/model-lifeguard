// Chain linting.
//
// A fallback chain can be syntactically valid and still never reach the paid
// models, keep a dead provider first, or ask a model without tool support to do
// agent work. These are easy to detect before they cost real requests.

import { looksFree } from "./catalog.mjs"
import { isDead, stale } from "./health.mjs"
import { quotaState, formatCountdown } from "./quota.mjs"
import { evaluatePolicy } from "./policy.mjs"
import { resolveAlias } from "./aliases.mjs"

/**
 * @param chain               ["provider/model", ...]
 * @param models              flattened catalog entries
 * @param health              health file
 * @param configuredProviders provider IDs the harness can reach, or undefined
 * @param maxAttempts         OpenCode's retry allowance per step, default 10
 */
export function doctor({
  chain = [],
  models = [],
  health,
  configuredProviders,
  maxAttempts = 10,
  freeFirst = true,
  minContext = 0,
  policy,
  now = new Date(),
  monthlySpend = 0,
  aliases,
  catalogAvailable = true,
}) {
  const issues = []
  const add = (severity, code, message, fix, model) => {
    issues.push({ severity, code, message, fix: fix ?? null, model: model ?? null })
  }

  if (!catalogAvailable) {
    add("info", "catalog-unavailable", "skipped: catalog unavailable", "Catalog-dependent checks will run after the catalog is reachable again.")
  }

  if (!chain.length) {
    add("error", "chain-empty", "No fallback chain is configured.")
    const counts = {
      error: issues.filter((issue) => issue.severity === "error").length,
      warn: issues.filter((issue) => issue.severity === "warn").length,
      info: issues.filter((issue) => issue.severity === "info").length,
    }
    return { ok: false, issues, counts }
  }

  const byKey = new Map(models.map((model) => [model.key, model]))
  const providerSet = configuredProviders ? new Set(configuredProviders) : undefined
  if (!providerSet) {
    add("info", "provider-check-skipped", "skipped: provider reachability was not checked", "Pass configured providers from the harness when available.")
  }
  const seen = new Set()
  const firstFree = chain.findIndex((key) => {
    const model = byKey.get(key)
    return model ? looksFree(model) : /(^|\/)[^/]*(-free|:free)$/i.test(key)
  })

  chain.forEach((key, index) => {
    const position = index + 1
    if (!key || !key.includes("/")) {
      add("error", "invalid-model", `Entry ${position} is not a provider/model reference: ${key}`, "Use provider/model.", key)
      return
    }
    if (seen.has(key)) {
      add("error", "duplicate", `Entry ${position} is duplicated: ${key}`, "Remove the duplicate.", key)
      return
    }
    seen.add(key)

    const providerID = key.split("/")[0]
    const model = byKey.get(key)

    if (providerSet && !providerSet.has(providerID)) {
      add(
        "error",
        "provider-unavailable",
        `Entry ${position} uses provider "${providerID}", which this harness cannot reach.`,
        `Add credentials for ${providerID} or remove it from the chain.`,
        key,
      )
    }

    if (!model && catalogAvailable) {
      add("warn", "unknown-model", `Entry ${position} is not in the models.dev catalog: ${key}`, "Check the ID if it should be a public model.", key)
      const alias = resolveAlias(key, { models, aliases })
      if (alias.resolved) {
        add("warn", "alias-available", `Entry ${position} has a known replacement: ${alias.resolved}`, `Replace ${key} with ${alias.resolved}.`, key)
      } else if (alias.candidates.length > 1) {
        add("warn", "alias-ambiguous", `Entry ${position} has several possible replacements: ${alias.candidates.join(", ")}`, "Choose one explicitly in aliases.json.", key)
      }
    } else if (model) {
      if (!model.tools) {
        add("error", "no-tools", `Entry ${position} does not support tool calls: ${key}`, "Use a tool-capable model or remove it.", key)
      }
      if (minContext > 0 && model.context && model.context < minContext) {
        add(
          "warn",
          "small-context",
          `Entry ${position} has ${model.context.toLocaleString()} tokens of context, below ${minContext.toLocaleString()}.`,
          "Move it later in the chain or raise the limit.",
          key,
        )
      }
      if (freeFirst && firstFree >= 0 && index < firstFree && !looksFree(model)) {
        add("warn", "paid-before-free", `Entry ${position} is paid but appears before a free model.`, "Move paid models below free ones.", key)
      }
      if (position > maxAttempts && !looksFree(model)) {
        add(
          "error",
          "unreachable-paid",
          `Entry ${position} is paid but OpenCode allows only ${maxAttempts} attempts per step.`,
          `Move ${key} to position ${maxAttempts} or earlier.`,
          key,
        )
      }
    }

    if (isDead(health, key)) {
      const reason = health.models[key]?.reason ?? "failed"
      add("warn", "dead-model", `Entry ${position} was dead at the last probe: ${key} (${reason})`, "Skipped automatically until it recovers.", key)
    }
    const quota = quotaState(health?.models?.[key])
    if (quota.blocked) {
      add(
        "warn",
        "quota-blocked",
        `Entry ${position} is cooling down for ${formatCountdown(quota.remainingMs)}: ${key}`,
        `Available again at ${quota.until}.`,
        key,
      )
    }
    if (policy) {
      const verdict = evaluatePolicy({ policy, model: model ?? { key, providerID, id: key.slice(key.indexOf("/") + 1) }, health, now, monthlySpend })
      for (const violation of verdict.violations) {
        add("error", `policy-${violation.code}`, violation.message, "Change the model or the policy.", key)
      }
    }
  })

  if (chain.length > maxAttempts) {
    add(
      "warn",
      "chain-too-long",
      `The chain has ${chain.length} entries but only ${maxAttempts} attempts are allowed per step.`,
      "Keep the working free models and the first paid fallback near the top.",
    )
  }
  if (!health || stale(health)) {
    add("info", "health-stale", "No recent probe data is available.", "Run: lifeguard probe")
  }

  const counts = {
    error: issues.filter((issue) => issue.severity === "error").length,
    warn: issues.filter((issue) => issue.severity === "warn").length,
    info: issues.filter((issue) => issue.severity === "info").length,
  }
  return { ok: counts.error === 0, issues, counts }
}

export function formatIssue(issue) {
  const head = `${issue.severity.toUpperCase().padEnd(5)} ${issue.code}`
  const model = issue.model ? ` ${issue.model}` : ""
  const lines = [`${head}${model}: ${issue.message}`]
  if (issue.fix) lines.push(`      fix: ${issue.fix}`)
  return lines.join("\n")
}
