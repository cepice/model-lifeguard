// Turning a raw harness transcript into an answer to "why did it switch?".

function modelOf(value) {
  if (!value) return null
  return {
    providerID: value.providerID ?? null,
    id: value.id ?? null,
    key: value.providerID && value.id ? `${value.providerID}/${value.id}` : null,
  }
}

function shortText(value, limit = 160) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim()
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

export function explain({ session, messages = [] }) {
  const switches = []
  const failures = []
  const retries = []
  const assistantModels = []

  for (const message of messages) {
    if (message?.type === "model-switched") {
      switches.push({
        at: message.time?.created ?? null,
        from: modelOf(message.previous)?.key ?? null,
        to: modelOf(message.model)?.key ?? null,
      })
    }

    if (message?.type === "assistant") {
      const model = modelOf(message.model)?.key ?? null
      if (model) assistantModels.push(model)
      if (message.error) {
        failures.push({
          at: message.time?.created ?? null,
          model,
          status: message.error.status ?? null,
          reason: message.error.type ?? message.error.reason ?? null,
          detail: shortText(message.error.message),
        })
      }
      if (message.retry) {
        retries.push({
          at: message.time?.created ?? null,
          model,
          attempt: message.retry.attempt ?? null,
          status: message.retry.error?.status ?? null,
          reason: message.retry.error?.type ?? message.retry.error?.reason ?? null,
          detail: shortText(message.retry.error?.message),
        })
      }
    }

    if (message?.type === "idle" && message.error) {
      failures.push({
        at: message.time?.created ?? null,
        model: assistantModels.at(-1) ?? null,
        status: message.error.status ?? null,
        reason: message.error.type ?? message.error.reason ?? null,
        detail: shortText(message.error.message),
      })
    }
  }

  const idle = messages.findLast((message) => message?.type === "idle")
  const initialModel = switches[0]?.from ?? assistantModels[0] ?? modelOf(session?.model)?.key ?? null
  const finalModel = modelOf(session?.model)?.key ?? switches.at(-1)?.to ?? assistantModels.at(-1) ?? null

  const causes = failures.length ? failures : retries
  const verdict = idle?.outcome === "succeeded"
    ? "completed"
    : idle?.outcome === "failed"
      ? "failed"
      : idle?.outcome === "interrupted"
        ? "interrupted"
        : "unknown"

  return {
    sessionID: session?.id ?? null,
    title: session?.title ?? null,
    verdict,
    initialModel,
    finalModel,
    switches,
    failures,
    retries,
    summary: {
      switchCount: switches.length,
      failureCount: failures.length,
      retryCount: retries.length,
      firstCause: causes[0] ?? null,
      finalCause: causes.at(-1) ?? null,
      cost: session?.cost ?? null,
      tokens: session?.tokens ?? null,
    },
  }
}

export function formatExplain(report) {
  const lines = [
    `session: ${report.sessionID ?? "unknown"}${report.title ? ` — ${report.title}` : ""}`,
    `outcome: ${report.verdict}`,
    `models: ${report.initialModel ?? "unknown"} → ${report.finalModel ?? "unknown"}`,
    `switches: ${report.switches.length}, failures: ${report.failures.length}, retries: ${report.retries.length}`,
  ]

  if (report.switches.length) {
    lines.push("", "switches:")
    for (const entry of report.switches) {
      lines.push(`  ${entry.from ?? "?"} → ${entry.to ?? "?"}`)
    }
  }

  const causes = report.failures.length ? report.failures : report.retries
  if (causes.length) {
    lines.push("", "failures:")
    for (const entry of causes) {
      const status = entry.status ? ` [${entry.status}]` : ""
      lines.push(`  ${entry.reason ?? "error"}${status}${entry.model ? ` on ${entry.model}` : ""}`)
      if (entry.detail) lines.push(`      ${entry.detail}`)
    }
  }

  if (report.summary.cost) {
    lines.push("", `cost: $${Number(report.summary.cost).toFixed(6)}`)
  }

  return lines.join("\n")
}
