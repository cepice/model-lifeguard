// Turning a failure into a verdict.
//
// A model is only "dead" when the provider said so. Anything else — a timeout, a
// crash in the harness, a prompt that got cut off — is inconclusive and must not
// disable a model that actually works.

const QUOTA = /quota|credit|balance|billing|payment|usage limit|limit reached|daily limit|insufficient|exhausted/i
const RATE = /rate.?limit|too many requests|overloaded|capacity|unavailable|timeout|timed out/i
const GONE = /no such model|model[^.]{0,20}not found|invalid api key|unauthori[sz]ed|forbidden|does not exist/i
const NOT_MODEL = /context (length|window)|maximum context|too many tokens|prompt is too long|content (policy|filter)/i

export function classifyText(text, status) {
  const message = String(text ?? "")
  if (NOT_MODEL.test(message)) return { ok: undefined, reason: "not-a-model-problem" }
  if (typeof status === "number") {
    if (status === 401 || status === 402 || status === 403 || status === 404) {
      return { ok: false, reason: `status-${status}`, detail: message.slice(0, 200) }
    }
    if (status === 429 || status >= 500) {
      return { ok: false, reason: `status-${status}`, detail: message.slice(0, 200) }
    }
  }
  if (GONE.test(message)) return { ok: false, reason: "gone-or-unauthorised", detail: message.slice(0, 200) }
  if (QUOTA.test(message)) return { ok: false, reason: "quota", detail: message.slice(0, 200) }
  if (RATE.test(message)) return { ok: false, reason: "rate-limit", detail: message.slice(0, 200) }
  return { ok: undefined, reason: "inconclusive", detail: message.slice(0, 200) }
}

/** Did the answer contain something, rather than just whitespace or an error blob? */
export function looksAnswered(text) {
  const trimmed = String(text ?? "").trim()
  if (trimmed.length === 0) return false
  if (/^(error|failed|unauthori[sz]ed|forbidden)\b/i.test(trimmed)) return false
  return true
}
