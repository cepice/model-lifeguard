// Quality signals from completed real sessions.
//
// A successful provider response is not the same as a successful task. OpenCode's
// idle outcome lets us keep that distinction without storing prompts, answers,
// project names or raw errors.

import { classifyText } from "./errors.mjs"

const DEFAULT_WINDOW_MS = 30 * 24 * 60 * 60_000
const MAX_TASKS = 200

function timestamp(value) {
  const at = Date.parse(value ?? "")
  return Number.isFinite(at) ? at : 0
}

function modelKey(model) {
  return model?.providerID && model?.id ? `${model.providerID}/${model.id}` : null
}

function percentile(values, p) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1))]
}

export function taskResult({ session, messages = [], event } = {}) {
  const idleIndexes = messages.map((message, index) => message?.type === "idle" ? index : -1).filter((index) => index >= 0)
  if (!idleIndexes.length) return undefined
  const idleIndex = idleIndexes.at(-1)
  const idle = messages[idleIndex]
  const outcome = idle?.outcome ?? session?.outcome
  if (outcome !== "succeeded" && outcome !== "failed") return undefined

  const previousIdle = idleIndexes.length > 1 ? idleIndexes.at(-2) : -1
  const turn = messages.slice(previousIdle + 1, idleIndex + 1)
  const assistants = turn.filter((message) => message?.type === "assistant")
  const finalAssistant = assistants.at(-1)
  const key = modelKey(finalAssistant?.model) ?? modelKey(session?.model)
  if (!key) return undefined

  const retries = assistants.reduce((total, message) => total + (message?.retry ? 1 : 0), 0)
  const toolFailures = assistants.reduce((total, message) => total + (message?.content ?? []).filter((part) =>
    part?.type === "tool" && part?.state?.status === "error",
  ).length, 0)
  const switches = turn.filter((message) => message?.type === "model-switched").length
  const started = assistants[0]?.time?.created
  const completed = idle?.time?.created ?? event?.created
  const latencyMs = Number.isFinite(started) && Number.isFinite(completed)
    ? Math.max(0, completed - started)
    : undefined
  const error = idle?.error ?? finalAssistant?.error
  const providerFailure = outcome === "failed" && classifyText(error?.message ?? "", error?.status).ok === false

  return {
    key,
    ok: outcome === "succeeded",
    outcome,
    steps: assistants.length,
    retries,
    toolFailures,
    switches,
    latencyMs,
    providerFailure,
  }
}

export function taskReliability(health, key, windowMs = DEFAULT_WINDOW_MS, now = Date.now()) {
  const tasks = (health?.models?.[key]?.tasks ?? [])
    .filter((task) => {
      const at = timestamp(task?.at)
      return at && now - at <= windowMs && typeof task?.ok === "boolean"
    })
    .sort((a, b) => timestamp(a.at) - timestamp(b.at))
    .slice(-MAX_TASKS)

  if (!tasks.length) {
    return {
      score: null,
      status: "unknown",
      samples: 0,
      successRate: null,
      avgSteps: null,
      retryRate: null,
      toolFailureRate: null,
      switchRate: null,
      p50Ms: null,
      p95Ms: null,
      confidence: "none",
    }
  }

  const successes = tasks.filter((task) => task.ok).length
  const successRate = successes / tasks.length
  const latencies = tasks.map((task) => task.latencyMs).filter((value) => Number.isFinite(value) && value >= 0)
  const average = (field) => tasks.reduce((total, task) => total + (Number.isFinite(task[field]) ? task[field] : 0), 0) / tasks.length
  const rate = (field) => tasks.filter((task) => task[field] > 0).length / tasks.length
  const score = Math.round(successRate * 100)

  return {
    score,
    status: successRate >= 0.9 ? "healthy" : successRate >= 0.7 ? "degraded" : "poor",
    samples: tasks.length,
    successRate: Number(successRate.toFixed(3)),
    avgSteps: Number(average("steps").toFixed(2)),
    retryRate: Number(rate("retries").toFixed(3)),
    toolFailureRate: Number(rate("toolFailures").toFixed(3)),
    switchRate: Number(rate("switches").toFixed(3)),
    p50Ms: percentile(latencies, 0.5),
    p95Ms: percentile(latencies, 0.95),
    confidence: tasks.length >= 10 ? "high" : tasks.length >= 3 ? "medium" : "low",
  }
}

export function taskReport(health, { windowMs = DEFAULT_WINDOW_MS, minSamples = 1 } = {}) {
  return Object.keys(health?.models ?? {})
    .map((key) => ({ key, ...taskReliability(health, key, windowMs) }))
    .filter((entry) => entry.samples >= minSamples)
    .sort((a, b) => {
      if (a.score === null && b.score === null) return a.key.localeCompare(b.key)
      if (a.score === null) return 1
      if (b.score === null) return -1
      return b.score - a.score || (a.p95Ms ?? Infinity) - (b.p95Ms ?? Infinity)
    })
}
