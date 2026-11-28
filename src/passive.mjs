// Passive health from real harness sessions.
//
// Synthetic probes answer "can this model respond?" Passive observations answer
// "does it survive real agent work?" Only the model, outcome, latency and error
// category are kept; prompt and response text never enter the health file.

import { classifyText } from "./errors.mjs"

export function passiveResult(message, event, now = Date.now()) {
  const model = message?.model
  if (!model?.providerID || !model?.id) return undefined

  const started = Number(message?.time?.created ?? now)
  const completed = Number(message?.time?.completed ?? event?.created ?? now)
  const latencyMs = Number.isFinite(completed) && Number.isFinite(started)
    ? Math.max(0, completed - started)
    : undefined

  if (event?.type === "session.step.ended") {
    return {
      ok: true,
      reason: "passive-success",
      latencyMs,
      source: "passive",
    }
  }

  if (event?.type === "session.step.failed") {
    const error = event?.data?.error ?? {}
    const verdict = classifyText(error.message ?? "", error.status)
    return {
      ok: verdict.ok === false ? false : undefined,
      reason: verdict.ok === false ? verdict.reason : "passive-inconclusive",
      retryAfterMs: error.retryAfterMs,
      latencyMs,
      source: "passive",
      // Raw provider text is intentionally discarded.
      detail: null,
    }
  }

  return undefined
}

export function passiveKey(message) {
  if (!message?.model?.providerID || !message?.model?.id) return null
  return `${message.model.providerID}/${message.model.id}`
}
