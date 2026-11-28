// OpenCode adapter.
//
// Uses the running server's HTTP API rather than `opencode run`, so a probe does
// not spawn a second process per model and does not disturb the session you are
// working in. A probe session is deleted as soon as it answers.

import { classifyText, looksAnswered } from "../errors.mjs"
import { findOpencode, run } from "../locate.mjs"

const PROMPT = "Reply with only: OK"
const POLL_MS = 2_000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function api(cli, method, path, body) {
  const args = ["api", method, path]
  if (body !== undefined) args.push("--data", JSON.stringify(body))
  const result = run(cli, args, { timeoutMs: 60_000 })
  const text = result.stdout || result.stderr
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export function create() {
  const cli = findOpencode()
  if (!cli) return undefined

  return {
    id: "opencode",
    binary: cli,

    async listModels() {
      const response = api(cli, "get", "/api/model")
      const models = Array.isArray(response?.data) ? response.data : []
      return models.map((model) => ({
        providerID: model.providerID,
        id: model.id,
        key: `${model.providerID}/${model.id}`,
        tools: model.capabilities?.tools !== false,
      }))
    },

    /** Providers this OpenCode install can actually reach. */
    async listProviders() {
      const response = api(cli, "get", "/api/provider")
      const providers = Array.isArray(response?.data) ? response.data : []
      return providers.map((provider) => provider.id)
    },

    /** Raw session transcript, used by `lifeguard explain`. */
    async getSession(sessionID) {
      const result = api(cli, "get", `/api/session/${encodeURIComponent(sessionID)}`)
      if (!result?.data) throw new Error(`session ${sessionID} not found`)
      const context = api(cli, "get", `/api/session/${encodeURIComponent(sessionID)}/context`)
      return {
        session: result.data,
        messages: Array.isArray(context?.data) ? context.data : [],
      }
    },

    async test(model, { timeoutMs = 45_000, prompt = PROMPT } = {}) {
      const startedAt = Date.now()
      const created = api(cli, "post", "/api/session", {
        title: `lifeguard probe ${model.key}`,
        model: { providerID: model.providerID, id: model.id },
      })
      const sessionID = created?.data?.id
      if (!sessionID) return { ok: undefined, reason: "session-create-failed" }

      try {
        api(cli, "post", `/api/session/${sessionID}/prompt`, { text: prompt })
        const deadline = Date.now() + timeoutMs
        let messages = []
        while (Date.now() < deadline) {
          await sleep(POLL_MS)
          const context = api(cli, "get", `/api/session/${sessionID}/context`)
          messages = Array.isArray(context?.data) ? context.data : []
          if (messages.some((m) => m?.type === "idle")) break
        }

        const switched = messages.find((m) => m?.type === "model-switched")
        const assistant = messages.find(
          (m) => m?.type === "assistant" && Array.isArray(m?.content) && m.content.length,
        )
        // The provider error can arrive three ways: on the assistant message,
        // on the idle message, or inside a retry record. Read all of them.
        const error =
          messages.find((m) => m?.type === "assistant" && m?.error)?.error ??
          messages.find((m) => m?.type === "idle" && m?.error)?.error ??
          messages.find((m) => m?.type === "assistant" && m?.retry)?.retry?.error

        if (error) {
          const verdict = classifyText(error.message ?? "", error.status)
          return {
            ...verdict,
            latencyMs: Date.now() - startedAt,
            retryAfterMs: error.retryAfterMs ?? undefined,
            blockedUntil: error.blockedUntil ?? undefined,
            detail: verdict.detail ?? String(error.message ?? "").slice(0, 200),
          }
        }
        if (assistant && !switched) {
          const text = assistant.content
            .filter((part) => part?.type === "text")
            .map((part) => part.text)
            .join(" ")
          const toolCalls = assistant.content.filter((part) => part?.type === "tool").length
          if (looksAnswered(text)) return { ok: true, latencyMs: Date.now() - startedAt, text, toolCalls }
        }
        // Something answered, but not the model under test.
        return { ok: undefined, latencyMs: Date.now() - startedAt, reason: switched ? "switched-away" : "no-answer" }
      } finally {
        api(cli, "delete", `/api/session/${sessionID}`)
      }
    },
  }
}
