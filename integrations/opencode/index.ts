import { Plugin } from "@opencode/plugin"
import { defaultPath, load, record, save } from "../../src/health.mjs"
import { passiveKey, passiveResult } from "../../src/passive.mjs"
import { isLocked } from "../../src/lock.mjs"

/**
 * Passive health adapter for OpenCode.
 *
 * Install from the repository root:
 *   { "plugins": ["./integrations/opencode"] }
 *
 * It records real step outcomes into the same health file used by `lifeguard`.
 * Prompts, answers, project names and raw provider errors are never persisted.
 */
export default Plugin.define({
  id: "model-lifeguard.passive",
  async setup(ctx) {
    const controller = new AbortController()
    const seen = new Set<string>()
    const path = defaultPath("opencode")
    let queue: Promise<void> = Promise.resolve()

    const remember = (messageID: string) => {
      if (seen.has(messageID)) return false
      seen.add(messageID)
      if (seen.size > 5_000) seen.delete(seen.values().next().value!)
      return true
    }

    void (async () => {
      for await (const event of ctx.event.subscribe({
        types: ["session.step.ended", "session.step.failed"],
        signal: controller.signal,
      })) {
        const messageID = event.data?.assistantMessageID
        if (!messageID || !remember(messageID)) continue
        if (isLocked()) continue
        const sessionID = event.data?.sessionID
        if (!sessionID) continue

        queue = queue
          .then(async () => {
            const [session, context] = await Promise.all([
              ctx.session.get({ sessionID }),
              ctx.session.context({ sessionID }),
            ])
            // Synthetic probes already write their own, more controlled result.
            if (/^lifeguard probe\b/i.test(session?.title ?? "")) return

            const message = context.find((entry: any) => entry?.id === messageID)
            const key = passiveKey(message)
            const result = passiveResult(message, event)
            if (!key || !result || result.ok === undefined) return

            const health = load(path)
            record(health, key, result)
            health.harness = "opencode"
            health.checkedAt = new Date().toISOString()
            save(path, health)
          })
          .catch((error) => console.error(`[model-lifeguard.passive] ${String(error)}`))
      }
    })().catch((error) => console.error(`[model-lifeguard.passive] ${String(error)}`))

    return () => controller.abort()
  },
})
