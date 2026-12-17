import { Plugin } from "@opencode/plugin"
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { isTransportError, allowedFallbackTier } from "../../src/fallback-guard.mjs"
import { retryAfterMs, restoreDecision } from "../../src/fallback-restore.mjs"

// Automatic model fallback for OpenCode.
//
// Order: free models first (Token Harbor -> OpenRouter -> OpenCode), then the
// cheapest paid ones (Refuseless / Token Harbor / OpenCode before OpenRouter).
//
//   retry hook                 - switch model, retry the same step
//   session.execution.failed   - switch model, queue a "continue" prompt
//   session.execution.started  - skip a model already known to be out of quota
//
// A provider with no credentials is skipped without spending a request, so it
// costs nothing to keep it first in the chain until you add its key.

const TAG = "[model-fallback]"
const COOLDOWN_KEY = "cooldowns"
const PROVIDER_COOLDOWN_KEY = "providerCooldowns"
// A model the user picked by hand must stay picked across restarts and config
// reloads, so the pick is stored next to the cooldowns instead of living only
// in this process's memory.
const USER_PICKS_KEY = "userPicks"
// The model a session was on before a fallback, so it can be restored when a
// quota window resets. Persisted like user picks: a quota window can outlive
// the process.
const PREFERRED_KEY = "preferredModels"

// Written by probe.mjs and by the model-lifeguard tool: which models actually
// answered on the last test run.
const LIFEGUARD_DIR = process.env.LIFEGUARD_HOME ?? join(homedir(), ".model-lifeguard")
const HEALTH_FILES = [
  join(LIFEGUARD_DIR, "health-opencode.json"),
  // Older standalone model-fallback installs wrote here. Keeping it as a
  // fallback means upgrading does not throw away the last known verdicts.
  join(homedir(), ".config", "opencode", "model-fallback", "health.json"),
]

// While this file exists the plugin stands down completely. A probe creates it
// so its test sessions reach their target model and fail on their own, which is
// the only way to see that a promo model has come back. A file is used rather
// than a session title because the check must be synchronous and race-free.
const LIFEGUARD_LOCK = join(LIFEGUARD_DIR, "probe.lock")
const LEGACY_LOCK = join(homedir(), ".config", "opencode", "model-fallback", "probe.lock")
const isLocked = () => existsSync(LIFEGUARD_LOCK) || existsSync(LEGACY_LOCK)

// Nine entries: OpenCode's retry schedule allows ten attempts per step, so a
// longer chain would hit that ceiling before reaching the paid models.
const DEFAULT_CHAIN = [
  // --- free: OpenCode Go (promo models, tested weekly) ---
  "opencode-go/hungerg-free",
  "opencode-go/hy4-flash-free",
  "opencode-go/beam-free",
  "opencode-go/iceman-contributor-free",
  // --- free: Token Harbor ---
  "tokenharbor/deepseek-v4.1-flash:free",
  "tokenharbor/mimo-v2.6-flash:free",
  // --- free: OpenRouter ---
  "openrouter/google/gemma-4-31b-it:free",
  // --- free: OpenCode ---
  "opencode/deepseek-v4.1-flash-free",
  // --- paid: cheapest first, Refuseless / Token Harbor / OpenCode before OpenRouter ---
  "refuseless/deepseek-v4.1-flash-fast", // 0.01 / 0.08
  "refuseless/minimax-m3.1-flash", // 0.02 / 0.08
  "openrouter/~z-ai/glm-flash-latest", // 0.036 / 0.082
]

// Out of quota, out of credit, dead key, model gone. Worth a long cooldown.
const QUOTA_MESSAGE = [
  /quota/i,
  /credit/i,
  /balance/i,
  /billing/i,
  /payment/i,
  /usage limit/i,
  /limit reached/i,
  /daily limit/i,
  /insufficient/i,
  /exhausted/i,
  /no such model/i,
  /model[^.]{0,20}not found/i,
  /invalid api key/i,
  /unauthori[sz]ed/i,
  /forbidden/i,
]

// Transient: the same model may work again shortly.
const RATE_MESSAGE = [/rate.?limit/i, /too many requests/i, /overloaded/i, /capacity/i, /unavailable/i, /timeout/i]

// Not a provider problem. Never switch on these.
const SKIP_MESSAGE = [
  /context (length|window)/i,
  /maximum context/i,
  /too many tokens/i,
  /prompt is too long/i,
  /content (policy|filter)/i,
  /abort(ed)?/i,
  /cancell?ed/i,
]

type Kind = "quota" | "rate"

type Ref = { providerID: string; id: string; variant?: string }

type Options = {
  chain?: string[]
  resume?: boolean
  /** Explicit opt-in to spending on a fallback from a free model. */
  allowPaidFallbackFromFree?: boolean
  maxResumes?: number
  retryDelayMs?: number
  /** Delay before retrying on the next model after a quota failure. Defaults to 250ms. */
  quotaRetryDelayMs?: number
  resumeText?: string
  quotaCooldownMs?: number
  rateCooldownMs?: number
  skipUnconfigured?: boolean
  /** Skip models the weekly probe recorded as dead. Defaults to true. */
  useHealth?: boolean
  /** Ignore health.json older than this. Defaults to 21 days. */
  healthMaxAgeMs?: number
  /**
   * Never switch away from a model the user picked by hand. Defaults to true:
   * an explicit choice is the user's, and the plugin must not override it.
   */
  respectUserChoice?: boolean
  /**
   * Never fall back from a paid model to a free one. Defaults to true: free
   * models are a different quality tier, so switching down changes the answer
   * the user is paying to get.
   */
  neverDowngradeToFree?: boolean
  /**
   * Ignore free models completely, even at the start of a session. Defaults to
   * false. Use it when a free daily limit would otherwise be spent on probes
   * and first turns.
   */
  preferPaid?: boolean
  /**
   * How models are chosen:
   * - `free`: only free models, never spend money.
   * - `balanced` (default): free first, then paid from the chain.
   * - `cheap-paid`: paid only, cheapest output price first.
   * - `paid`: paid only, in chain order.
   */
  tier?: "free" | "balanced" | "cheap-paid" | "paid"
  /**
   * Switch to a model with a larger context window when the current one
   * overflows instead of failing the turn. Defaults to true.
   */
  growOnContextOverflow?: boolean
  /**
   * Return the session to the model it was on before a fallback once the
   * cooldown expires. Defaults to true.
   */
  restorePreferred?: boolean
  /** How often to check for expired cooldowns, in milliseconds. Defaults to 60s. */
  restoreCheckMs?: number
}

type Cooldown = { until: number; reason: string }

type Preferred = { model: Ref; switchedTo: Ref; at: number }

function log(message: string) {
  console.log(`${TAG} ${message}`)
}

function parseRef(value: string): Ref | undefined {
  const slash = value.indexOf("/")
  if (slash <= 0 || slash === value.length - 1) return undefined
  const providerID = value.slice(0, slash)
  const rest = value.slice(slash + 1)
  const hash = rest.indexOf("#")
  if (hash < 0) return { providerID, id: rest }
  return { providerID, id: rest.slice(0, hash), variant: rest.slice(hash + 1) }
}

function keyOf(model: Ref) {
  return `${model.providerID}/${model.id}`
}

/** Same convention the chain uses: a free tier is marked in the model ID. */
function isFreeModel(model: Ref | string) {
  const key = typeof model === "string" ? model : keyOf(model)
  return /(^|\/)[^/]*(-free|:free)$/i.test(key)
}

/**
 * A free-tier daily cap is an account-wide fact, not a per-model one. OpenRouter
 * reports it as "free-models-per-day"; other providers word it differently.
 */
/** The conversation no longer fits the model, or the output cap was reached. */
function isContextOverflow(error: any) {
  const message = [error?.type, error?.message, error?.response?.body]
    .filter((part) => typeof part === "string")
    .join(" ")
  return /context (length|window)|maximum context|too many tokens|prompt is too long|input is too long|exceeds? the (context|token)|context_length_exceeded/i.test(
    message,
  )
}

function isFreeDailyLimit(error: any) {
  const message = [error?.type, error?.message, error?.response?.body]
    .filter((part) => typeof part === "string")
    .join(" ")
  return /free[-_ ]?models?[-_ ]?per[-_ ]?day|daily limit|free (usage|requests?) limit|free tier (limit|exceeded)/i.test(message)
}

function messageOf(error: any) {
  return [error?.type, error?.message, error?.response?.body].filter((p) => typeof p === "string").join(" ")
}

function classify(error: any): Kind | undefined {
  if (!error) return undefined
  const message = messageOf(error)
  if (SKIP_MESSAGE.some((p) => p.test(message))) return undefined
  const status = typeof error.status === "number" ? error.status : undefined
  // A dead key or a vanished model stays broken for a long time.
  if (status === 401 || status === 402 || status === 403 || status === 404) return "quota"
  if (QUOTA_MESSAGE.some((p) => p.test(message))) return "quota"
  if (status === 429) return "rate"
  if (status !== undefined && status >= 500) return "rate"
  if (RATE_MESSAGE.some((p) => p.test(message)) || isTransportError(error)) return "rate"
  return undefined
}

export default Plugin.define({
  id: "model-fallback",
  async setup(ctx) {
    const options = (ctx.options ?? {}) as Options
    const chain = (options.chain?.length ? options.chain : DEFAULT_CHAIN)
      .map(parseRef)
      .filter((ref): ref is Ref => ref !== undefined)
    const resume = options.resume === true
    const maxResumes = options.maxResumes ?? 3
    const retryDelayMs = options.retryDelayMs ?? 3000
    // A user-chosen model stays the user's choice; a paid model does not silently
    // become a free one. Both are opt-out, not opt-in.
    const respectUserChoice = options.respectUserChoice !== false
    const neverDowngradeToFree = options.neverDowngradeToFree !== false
    const preferPaid = options.preferPaid === true
    const requestedTier = options.tier ?? "balanced"
    const tier = (["free", "balanced", "cheap-paid", "paid"] as const).find((name) => name === requestedTier) ?? "balanced"
    if (tier !== requestedTier) log(`unknown tier "${requestedTier}", using balanced`)
    const growOnContextOverflow = options.growOnContextOverflow !== false
    const restorePreferred = options.restorePreferred !== false
    const restoreCheckMs = options.restoreCheckMs ?? 60_000
    // Set when a provider reports that the free daily cap is spent. Every free
    // model shares that cap, so the whole free tier is skipped until it resets.
    const freeBlockedUntil = new Map<string, number>()
    const freeTierBlocked = (providerID: string) => (freeBlockedUntil.get(providerID) ?? 0) > Date.now()
    // A quota failure needs no backoff: the next model is tried at once, so the
    // user does not watch "working" for seconds per dead entry in the chain.
    const quotaRetryDelayMs = options.quotaRetryDelayMs ?? 250
    const quotaCooldownMs = options.quotaCooldownMs ?? 30 * 60_000
    const rateCooldownMs = options.rateCooldownMs ?? 2 * 60_000
    const skipUnconfigured = options.skipUnconfigured !== false
    const resumeText =
      options.resumeText ??
      "Continue the task exactly where you left off. The previous model request failed (rate limit, quota, or model unavailable) and the session has been switched to another model. Do not repeat work that is already done."

    if (!chain.length) {
      log("no usable models in chain, plugin disabled")
      return
    }

    log(`ready: ${chain.map(keyOf).join(" -> ")}`)

    // ---- models that failed the last weekly probe ----
    // probe.mjs writes health.json; a model recorded as dead is skipped until a
    // later run says otherwise. Stale data is ignored so an old probe cannot
    // permanently disable a model that has since come back.
    const dead = new Set<string>()
    let healthCheckedAt: string | undefined
    const healthMaxAgeMs = options.healthMaxAgeMs ?? 21 * 24 * 60 * 60_000
    const refreshHealth = () => {
      if (options.useHealth === false) return
      try {
        // Newest readable file wins, so either tool can update the plugin.
        const readable = HEALTH_FILES.filter((file) => existsSync(file))
          .map((file) => {
            try {
              return { file, raw: JSON.parse(readFileSync(file, "utf8")) }
            } catch {
              return undefined
            }
          })
          .filter((entry): entry is { file: string; raw: any } => entry !== undefined)
          .sort((a, b) => Date.parse(b.raw?.checkedAt ?? "") - Date.parse(a.raw?.checkedAt ?? ""))
        const newest = readable[0]
        if (!newest) { dead.clear(); healthCheckedAt = undefined; return }
        const raw = newest.raw as { checkedAt?: string; models?: Record<string, { ok?: boolean }> }
        if (raw.checkedAt) {
          const age = Date.now() - new Date(raw.checkedAt).getTime()
          if (Number.isFinite(age) && age > healthMaxAgeMs) {
            dead.clear()
            healthCheckedAt = undefined
            log(`health data is stale (${Math.round(age / 86_400_000)}d), ignoring it`)
            return
          }
          healthCheckedAt = raw.checkedAt
        }
        dead.clear()
        for (const [key, entry] of Object.entries(raw.models ?? {})) {
          if (entry && entry.ok === false) dead.add(key)
        }
        if (dead.size) log(`probe marked ${dead.size} model(s) dead`)
      } catch (error) {
        log(`could not read health data: ${String(error)}`)
      }
    }
    refreshHealth()

    // ---- providers with no credentials ----
    // A provider with no active connection cannot answer, so it is skipped for
    // free. That keeps it first in the chain before its key is added.
    const storage = ctx.storage
    const unusable = new Set<string>()
    const refreshIntegrations = async () => {
      if (!skipUnconfigured) return
      const providers = [...new Set(chain.map((ref) => ref.providerID))]
      for (const providerID of providers) {
        try {
          const active = await ctx.integration.connection.active(providerID)
          if (active) unusable.delete(providerID)
          else unusable.add(providerID)
        } catch {
          // Unknown provider IDs and built-ins without an integration entry stay usable.
          unusable.delete(providerID)
        }
      }
      if (unusable.size) log(`no credentials, skipping: ${[...unusable].join(", ")}`)
    }
    await refreshIntegrations()

    // ---- cooldowns, shared across sessions and restarts ----
    const cooldowns = new Map<string, Cooldown>()
    // A provider-level cooldown: an exhausted account fails for every model it
    // serves. Without it the chain walks model by model through one dead
    // provider, each costing a full retry delay while OpenCode shows "working".
    const providerCooldowns = new Map<string, Cooldown>()
    try {
      const stored = (await storage?.get(COOLDOWN_KEY)) as Record<string, Cooldown> | undefined
      for (const [key, value] of Object.entries(stored ?? {})) {
        if (value && typeof value.until === "number" && value.until > Date.now()) cooldowns.set(key, value)
      }
      const storedProviders = (await storage?.get(PROVIDER_COOLDOWN_KEY)) as Record<string, Cooldown> | undefined
      for (const [key, value] of Object.entries(storedProviders ?? {})) {
        if (value && typeof value.until === "number" && value.until > Date.now()) providerCooldowns.set(key, value)
      }
    } catch (error) {
      log(`could not read cooldowns: ${String(error)}`)
    }

    // ---- return to the preferred model after a quota window ----
    // The first model a session used before a fallback wins. A fallback that
    // fails again only updates `switchedTo`, so the session comes back to the
    // model the user actually chose, not to another fallback.
    const preferred = new Map<string, Preferred>()
    try {
      const stored = (await storage?.get(PREFERRED_KEY)) as
        | Record<string, { model?: string; switchedTo?: string; at?: number }>
        | undefined
      for (const [sessionID, entry] of Object.entries(stored ?? {})) {
        const model = entry?.model ? parseRef(entry.model) : undefined
        const switchedTo = entry?.switchedTo ? parseRef(entry.switchedTo) : undefined
        const at = Number(entry?.at)
        // A monthly quota window can be long, but not forever.
        if (model && switchedTo && Number.isFinite(at) && Date.now() - at < 35 * 86_400_000) {
          preferred.set(sessionID, { model, switchedTo, at })
        }
      }
    } catch (error) {
      log(`could not read preferred models: ${String(error)}`)
    }
    const persistPreferred = () => {
      if (!storage) return
      const out: Record<string, { model: string; switchedTo: string; at: number }> = {}
      for (const [sessionID, entry] of preferred) {
        out[sessionID] = { model: keyOf(entry.model), switchedTo: keyOf(entry.switchedTo), at: entry.at }
      }
      void Promise.resolve(storage.set(PREFERRED_KEY, out)).catch((error) =>
        log(`could not save preferred models: ${String(error)}`),
      )
    }
    const forgetPreferred = (sessionID: string) => {
      if (preferred.delete(sessionID)) persistPreferred()
    }
    const rememberPreferred = (sessionID: string, model: Ref, switchedTo: Ref) => {
      const entry = preferred.get(sessionID)
      if (!entry) {
        preferred.set(sessionID, { model, switchedTo, at: Date.now() })
      } else {
        entry.switchedTo = switchedTo
        entry.at = Date.now()
      }
      persistPreferred()
    }

    let saveTimer: ReturnType<typeof setTimeout> | undefined
    const persist = () => {
      if (!storage) return
      if (saveTimer) clearTimeout(saveTimer)
      saveTimer = setTimeout(() => {
        const out: Record<string, Cooldown> = {}
        for (const [key, value] of cooldowns) if (value.until > Date.now()) out[key] = value
        const providers: Record<string, Cooldown> = {}
        for (const [key, value] of providerCooldowns) if (value.until > Date.now()) providers[key] = value
        void Promise.resolve(storage.set(COOLDOWN_KEY, out)).catch((error) =>
          log(`could not save cooldowns: ${String(error)}`),
        )
        void Promise.resolve(storage.set(PROVIDER_COOLDOWN_KEY, providers)).catch((error) =>
          log(`could not save provider cooldowns: ${String(error)}`),
        )
      }, 200)
    }

    const expired = (entry: Cooldown | undefined) => {
      if (!entry) return undefined
      return entry.until <= Date.now() ? undefined : entry
    }

    const cooled = (model: Ref) => {
      if (expired(providerCooldowns.get(model.providerID))) return true
      const entry = cooldowns.get(keyOf(model))
      if (!entry) return false
      if (entry.until <= Date.now()) {
        cooldowns.delete(keyOf(model))
        return false
      }
      return true
    }

    /**
     * Cool one model, and optionally its whole provider. A quota or auth
     * failure is an account-level fact: every model on that provider fails the
     * same way, so cooling only the model makes the next attempt wait again.
     */
    const cool = (model: Ref, kind: Kind, wholeProvider = false, resetMs?: number) => {
      // A provider that says when the window resets is more precise than the
      // fixed default, so Retry-After wins when it is present.
      const until = Date.now() + (resetMs ?? (kind === "quota" ? quotaCooldownMs : rateCooldownMs))
      cooldowns.set(keyOf(model), { until, reason: kind })
      if (wholeProvider) providerCooldowns.set(model.providerID, { until, reason: kind })
      persist()
      const scope = wholeProvider ? ` (whole provider ${model.providerID})` : ""
      log(`${keyOf(model)} on cooldown for ~${Math.round((until - Date.now()) / 60_000)}m (${kind})${scope}`)
    }

    const warm = (model: Ref) => {
      let changed = false
      if (cooldowns.delete(keyOf(model))) changed = true
      // A model answering proves the account works again.
      if (providerCooldowns.delete(model.providerID)) changed = true
      if (changed) persist()
    }

    // ---- sessions the plugin must not touch ----
    // probe.mjs holds a lock file for the duration of its run, so the check is
    // synchronous and cannot race with a retry hook.

    // ---- per-session state ----
    type State = {
      tried: Set<string>
      current?: Ref
      resumes: number
      startedAt: number
      /** Serializes switches so two events cannot ping-pong between models. */
      switching: boolean
    }
    const states = new Map<string, State>()
    // A turn is running: never switch models under an active generation.
    const busy = new Set<string>()
    const stateFor = (sessionID: string): State => {
      let state = states.get(sessionID)
      if (!state || Date.now() - state.startedAt > 10 * 60_000) {
        state = { tried: new Set(), resumes: 0, startedAt: Date.now(), switching: false }
        states.set(sessionID, state)
      }
      return state
    }

    // Models that exist right now, so the retry hook can pick one synchronously.
    let available = new Set<string>()
    // Price and context window per model, used for tier choice and for growing
    // the context window when a conversation no longer fits.
    const modelInfo = new Map<string, { output: number; free: boolean; context: number }>()
    const refreshAvailable = async () => {
      try {
        const entries = await ctx.model.list()
        available = new Set(entries.map((entry: any) => `${entry.providerID}/${entry.id}`))
        modelInfo.clear()
        for (const entry of entries) {
          const key = `${entry.providerID}/${entry.id}`
          const tier = Array.isArray(entry.cost) ? entry.cost[0] : undefined
          modelInfo.set(key, {
            output: Number(tier?.output ?? 0),
            free: Boolean(tier) && Number(tier.input) === 0 && Number(tier.output) === 0,
            context: Number(entry.limit?.context ?? 0),
          })
        }
      } catch (error) {
        log(`could not list models: ${String(error)}`)
      }
    }
    await refreshAvailable()

    /** Price of a model in output tokens per million, for cheap-paid ordering. */
    const outputPrice = (key: string) => {
      const info = modelInfo.get(key)
      if (info) return info.free ? 0 : info.output
      return isFreeModel(key) ? 0 : Number.POSITIVE_INFINITY
    }

    /** Context window in tokens; 0 means unknown. */
    const contextWindow = (key: string) => modelInfo.get(key)?.context ?? 0

    const pickNext = (state: State, failed?: Ref, relax = false, { paidOnly = false, skipFree = false, minContext = 0, freeOrigin = false } = {}) => {
      if (failed) state.tried.add(keyOf(failed))
      // A relaxed pick still prefers a provider that is not cooling down: an
      // exhausted account should be the last thing tried, not the first.
      let candidates = relax
        ? [...chain].sort((a, b) => {
            const aCooling = expired(providerCooldowns.get(a.providerID)) ? 1 : 0
            const bCooling = expired(providerCooldowns.get(b.providerID)) ? 1 : 0
            return aCooling - bCooling
          })
        : chain
      // Cheap-paid means exactly that: cheapest output price first.
      if (tier === "cheap-paid") {
        candidates = [...candidates].sort((a, b) => outputPrice(keyOf(a)) - outputPrice(keyOf(b)))
      }
      for (const candidate of candidates) {
        const key = keyOf(candidate)
        if (state.tried.has(key)) continue
        const free = isFreeModel(candidate)
        // A paid model never drops to a free tier: that is a different quality
        // class, and the user chose to pay for the one they are on.
        if (!allowedFallbackTier({ tier, free, paidOnly, skipFree, freeOrigin, allowPaidFallbackFromFree: options.allowPaidFallbackFromFree === true })) continue
        // A free daily limit is shared across the whole account. When it is
        // spent, every free model fails the same way, so they are skipped.
        if (free && freeTierBlocked(candidate.providerID)) continue
        // The conversation has outgrown the current model, so a smaller window
        // cannot answer it either.
        if (minContext > 0 && contextWindow(key) > 0 && contextWindow(key) < minContext) continue
        if (available.size && !available.has(key)) continue
        if (!relax && cooled(candidate)) continue
        if (unusable.has(candidate.providerID)) continue
        // The last weekly probe said this model does not answer. A relaxed pick
        // may still take it, so the chain is never left completely empty.
        if (!relax && dead.has(key)) continue
        return candidate
      }
      return undefined
    }

    const choose = (state: State, failed?: Ref, options = {}) => {
      const { minContext = 0 } = options
      // Staying on the paid tier is a rule, not a preference: if the current
      // model is paid, only paid candidates are considered.
      const paidOnly =
        tier !== "free" && neverDowngradeToFree && failed !== undefined && !isFreeModel(failed)
      // A spent free daily cap, an explicit paid preference, or a paid-only
      // tier skips free models entirely, including at the start of a session.
      const skipFree = tier !== "free" && (preferPaid || tier !== "balanced")
      const freeOrigin = failed !== undefined && isFreeModel(failed)
      const next = pickNext(state, failed, false, { paidOnly, skipFree, minContext, freeOrigin })
      if (next) return next
      // Everything is cooling down or unconfigured: relax rather than stall.
      // Prefer providers that are not in a provider-wide cooldown, so an
      // exhausted account is not retried before the rest of the chain.
      const relaxed = pickNext(state, undefined, true, { paidOnly, skipFree, minContext, freeOrigin })
      if (relaxed) {
        const cooling = providerCooldowns.size
          ? ` (provider cooldowns: ${[...providerCooldowns.keys()].join(", ")})`
          : ""
        log(`every candidate is cooling down or unconfigured, relaxing filters${cooling}`)
      } else if (paidOnly) {
        log("no paid fallback left; staying on the current paid model instead of dropping to free")
      } else if (skipFree) {
        log("free tier is unavailable or not wanted, and no paid fallback is configured")
      } else if (minContext > 0) {
        log(`no candidate has a context window of at least ${minContext} tokens`)
      }
      return relaxed
    }

    // A model the user picked by hand wins over the chain, even while cooling down.
    const userPicked = new Map<string, string>()
    const mine = new Map<string, { key: string; at: number }>()
    const noteOwnSwitch = (sessionID: string, model: Ref) => mine.set(sessionID, { key: keyOf(model), at: Date.now() })
    const persistUserPicks = () => {
      if (!storage) return
      void Promise.resolve(storage.set(USER_PICKS_KEY, Object.fromEntries(userPicked))).catch((error) =>
        log(`could not save user picks: ${String(error)}`),
      )
    }
    try {
      const stored = (await storage?.get(USER_PICKS_KEY)) as Record<string, string> | undefined
      for (const [sessionID, key] of Object.entries(stored ?? {})) {
        if (typeof key === "string" && key) userPicked.set(sessionID, key)
      }
    } catch (error) {
      log(`could not read user picks: ${String(error)}`)
    }

    const beginSwitch = (sessionID: string, state: State, failed?: Ref, options = {}) => {
      const next = choose(state, failed, options)
      if (!next) {
        log(`no fallback left for ${sessionID}`)
        return undefined
      }
      state.tried.add(keyOf(next))
      state.current = next
      state.switching = true
      noteOwnSwitch(sessionID, next)
      void ctx.session
        .switchModel({ sessionID, model: { providerID: next.providerID, id: next.id } as any })
        .catch((error) => { state.switching = false; state.current = failed; mine.delete(sessionID); log(`switch failed: ${String(error)}`) })
      log(`session ${sessionID}: ${failed ? keyOf(failed) : "current"} -> ${keyOf(next)}`)
      return next
    }

    const switchTo = async (sessionID: string, state: State, failed?: Ref, options = {}) => {
      const next = choose(state, failed, options)
      if (!next) {
        log(`no fallback left for ${sessionID}`)
        return undefined
      }
      state.tried.add(keyOf(next))
      state.current = next
      noteOwnSwitch(sessionID, next)
      try {
        await ctx.session.switchModel({ sessionID, model: { providerID: next.providerID, id: next.id } as any })
      } catch (error) {
        log(`switch failed: ${String(error)}`)
        return undefined
      }
      log(`session ${sessionID}: ${failed ? keyOf(failed) : "current"} -> ${keyOf(next)}`)
      return next
    }

    /**
     * Switch a session back to the model it used before the fallback, once the
     * provider and model cooldowns have both expired. Skips the switch when the
     * user has chosen another model in the meantime, when the model is dead or
     * unconfigured, or while a turn is running.
     */
    const restorePreferredModel = async (sessionID: string, entry: Preferred) => {
      if (isLocked()) return
      const session = await ctx.session.get({ sessionID })
      const current = session?.model ? { providerID: session.model.providerID, id: session.model.id } : undefined
      if (!current) return
      const preferredKey = keyOf(entry.model)
      const blockedUntil = Math.max(
        expired(providerCooldowns.get(entry.model.providerID))?.until ?? 0,
        expired(cooldowns.get(preferredKey))?.until ?? 0,
      )
      const decision = restoreDecision({
        preferred: preferredKey,
        current: keyOf(current),
        switchedTo: keyOf(entry.switchedTo),
        blockedUntil,
        busy: busy.has(sessionID),
        unavailable: unusable.has(entry.model.providerID),
        dead: dead.has(preferredKey),
        freeBlocked: isFreeModel(entry.model) && freeTierBlocked(entry.model.providerID),
        listed: !available.size || available.has(preferredKey),
      })
      if (decision.action === "forget") {
        log(`session ${sessionID}: not restoring ${preferredKey} (${decision.reason})`)
        forgetPreferred(sessionID)
        return
      }
      if (decision.action !== "restore") return
      noteOwnSwitch(sessionID, entry.model)
      try {
        await ctx.session.switchModel({ sessionID, model: { providerID: entry.model.providerID, id: entry.model.id } as any })
        stateFor(sessionID).current = entry.model
        log(`session ${sessionID}: restored preferred ${preferredKey} after cooldown`)
        forgetPreferred(sessionID)
      } catch (error) {
        log(`restore failed: ${String(error)}`)
      }
    }

    // Remember which model each request resolved, for the safety net.
    await ctx.session.hook("experimental.model.resolve", (event) => {
      if (event.kind !== "primary" && event.kind !== "compaction") return
      const state = stateFor(event.sessionID)
      state.current = { providerID: event.model.providerID, id: event.model.id }
      // The request is actually running, so any in-flight switch has landed.
      state.switching = false
    })

    // Fast path: cool the dead model, switch, and retry the same step.
    await ctx.session.hook("retry", (event) => {
      // A conversation that no longer fits the model is not a provider failure:
      // the same prompt would fail again. Grow the context window instead.
      refreshHealth()
      if (growOnContextOverflow && isContextOverflow(event.error)) {
        if (isLocked()) return
        const state = stateFor(event.sessionID)
        if (state.switching) return
        if (respectUserChoice && userPicked.get(event.sessionID) === keyOf(event.model)) return
        const needed = contextWindow(keyOf(event.model)) * 2
        const next = beginSwitch(event.sessionID, state, event.model, { minContext: needed })
        if (next) {
          log(
            `session ${event.sessionID}: context overflow on ${keyOf(event.model)}, switching to ${keyOf(next)} (larger window)`,
          )
          event.decision = { retry: true, delay: quotaRetryDelayMs }
        } else {
          log(`session ${event.sessionID}: context overflow and no model with a larger window in the chain`)
        }
        return
      }
      const kind = classify(event.error)
      if (!kind) return
      if (event.attempt > chain.length + 2) return
      // Probe sessions must fail on their own so the test sees the real error.
      if (isLocked()) return
      const state = stateFor(event.sessionID)
      // A 401 from a provider means its credentials are missing or rejected.
      // That is not going to fix itself, so treat it as a long outage.
      if (event.error?.status === 401) unusable.add(event.model.providerID)
      // A free daily cap is shared by every free model, so the whole free tier
      // is blocked, not just this provider.
      const freeLimit = isFreeDailyLimit(event.error) && isFreeModel(event.model)
      if (freeLimit) freeBlockedUntil.set(event.model.providerID, Date.now() + quotaCooldownMs)
      // Quota, credit, a dead key or a vanished model applies to the whole
      // account, so cool the provider too and jump straight to the next one.
      const wholeProvider = !freeLimit && (event.error?.status === 401 || event.error?.status === 402 || event.error?.status === 403 || (kind === "quota" && event.error?.status !== 404 && !/no such model|model[^.]{0,20}not found/i.test(messageOf(event.error))))
      cool(event.model, kind, wholeProvider, retryAfterMs(event.error))
      // The user picked this model by hand. Honour the choice: report the
      // failure instead of quietly moving them to another model.
      const picked = userPicked.get(event.sessionID)
      if (respectUserChoice && picked === keyOf(event.model)) {
        log(`session ${event.sessionID}: staying on user-picked ${keyOf(event.model)} after a ${kind} error`)
        return
      }
      if (state.switching) {
        // A switch is already in flight; retry without starting another one.
        event.decision = { retry: true, delay: retryDelayMs }
        return
      }
      const next = beginSwitch(event.sessionID, state, event.model)
      if (next) {
        rememberPreferred(event.sessionID, event.model, next)
        event.decision = { retry: true, delay: wholeProvider ? quotaRetryDelayMs : retryDelayMs }
      }
    })

    const controller = new AbortController()
    // A failed execution can be delivered more than once after a config reload.
    // Resume prompts are visible in the chat, so never queue the same one twice.
    const seenResumes = new Set<string>()


    // Safety net: OpenCode gave up, so switch and continue the work.
    void (async () => {
      for await (const event of ctx.event.subscribe({
        types: [
          "session.execution.failed",
          "session.execution.succeeded",
          "session.execution.started",
          "session.model.selected",
          "model.updated",
          "integration.updated",
        ],
        signal: controller.signal,
      })) {
        if (event.type === "model.updated") {
          void refreshAvailable()
          continue
        }
        if (event.type === "integration.updated") {
          // A key was added or removed; unconfigured providers may have changed.
          void refreshIntegrations()
          continue
        }

        const sessionID = event.data.sessionID
        // A probe session must reach its target model, dead or not, so the weekly
        // test can notice a promo model coming back. Leave it completely alone.
        if (isLocked()) continue
        const state = stateFor(sessionID)

        if (event.type === "session.model.selected") {
          const key = keyOf(event.data.model as Ref)
          const own = mine.get(sessionID)
          if (own && own.key === key && Date.now() - own.at < 5_000) {
            mine.delete(sessionID)
          } else {
            userPicked.set(sessionID, key)
            persistUserPicks()
            // A new manual choice replaces the model we would restore to.
            forgetPreferred(sessionID)
          }
          continue
        }

        if (event.type === "session.execution.started") {
          // A quota window may have expired while the session was idle: come
          // back to the preferred model before spending a request on the
          // fallback.
          const pending = preferred.get(sessionID)
          if (restorePreferred && pending) await restorePreferredModel(sessionID, pending).catch((error) => log(`restore failed: ${String(error)}`))
          busy.add(sessionID)
          // Skip a model already known to be unusable, so a new chat does not
          // spend its first request on a provider that cannot answer.
          try {
            const session = await ctx.session.get({ sessionID })
            const current = session?.model ? { providerID: session.model.providerID, id: session.model.id } : undefined
            if (!current) continue
            const providerBlocked = Boolean(expired(providerCooldowns.get(current.providerID)))
            const free = isFreeModel(current)
            const freeBlocked = free && (freeTierBlocked(current.providerID) || (tier !== "free" && (preferPaid || tier !== "balanced")))
            const tierMismatch = !free && tier === "free"
            const blocked =
              freeBlocked || tierMismatch || providerBlocked || cooled(current) || unusable.has(current.providerID)
            if (!blocked) continue
            // An explicit user choice is never overridden, not even at start.
            if (respectUserChoice && userPicked.get(sessionID) === keyOf(current)) continue
            const next = await switchTo(sessionID, state, current)
            if (next) {
              rememberPreferred(sessionID, current, next)
              const why = tierMismatch
                ? "tier is free-only"
                : freeBlocked
                  ? "free tier is unavailable or not wanted"
                  : providerBlocked
                    ? `provider ${current.providerID} is cooling down`
                    : "model is cooling down or has no credentials"
              log(`session ${sessionID}: skipped ${keyOf(current)} at start (${why})`)
            }
          } catch (error) {
            log(`preflight failed: ${String(error)}`)
          }
          continue
        }

        if (event.type === "session.execution.succeeded") {
          busy.delete(sessionID)
          // The model that just worked is healthy again.
          if (state.current) warm(state.current)
          states.delete(sessionID)
          continue
        }

        busy.delete(sessionID)
        if (!resume) continue
        const kind = classify(event.data.error)
        if (!kind) continue
        const error = event.data?.error
        const failureID = [
          sessionID,
          error?.type ?? "",
          error?.message ?? "",
          error?.status ?? "",
          state.current ? keyOf(state.current) : "",
          Math.floor((event.created ?? Date.now()) / 1000),
        ].join("|")
        if (seenResumes.has(failureID)) {
          log(`session ${sessionID}: duplicate failure, skipping resume`)
          continue
        }
        seenResumes.add(failureID)
        if (state.current) {
          const freeLimit = isFreeDailyLimit(event.data?.error) && isFreeModel(state.current)
          if (freeLimit) freeBlockedUntil.set(state.current.providerID, Date.now() + quotaCooldownMs)
          const wholeProvider = !freeLimit && (event.data?.error?.status === 401 || event.data?.error?.status === 402 || event.data?.error?.status === 403 || (kind === "quota" && event.data?.error?.status !== 404 && !/no such model|model[^.]{0,20}not found/i.test(messageOf(event.data?.error))))
          cool(state.current, kind, wholeProvider, retryAfterMs(event.data?.error))
        }
        if (state.resumes >= maxResumes) {
          log(`session ${sessionID}: resume limit reached, leaving it stopped`)
          continue
        }
        state.resumes++
        try {
          if (!state.current) {
            const session = await ctx.session.get({ sessionID })
            if (session?.model) state.current = { providerID: session.model.providerID, id: session.model.id }
          }
          // Same rule as the retry hook: a hand-picked model is not replaced.
          const picked = state.current ? userPicked.get(sessionID) : undefined
          if (respectUserChoice && state.current && picked === keyOf(state.current)) {
            log(`session ${sessionID}: staying on user-picked ${keyOf(state.current)}, not resuming elsewhere`)
            continue
          }
          const from = state.current
          const next = await switchTo(sessionID, state, state.current)
          if (!next) continue
          if (from) rememberPreferred(sessionID, from, next)
          await ctx.session.prompt({ sessionID, text: resumeText, delivery: "queue" })
          log(`session ${sessionID}: resumed on ${keyOf(next)}`)
        } catch (error) {
          log(`resume failed: ${String(error)}`)
        }
      }
    })().catch((error) => log(`event stream stopped: ${String(error)}`))

    // Cooldowns expire while the session is idle, so a quiet periodic check
    // looks for sessions that can return to their preferred model. It never
    // switches during a running turn.
    const restoreTimer: ReturnType<typeof setInterval> | undefined = restorePreferred
      ? setInterval(() => {
          for (const [sessionID, entry] of preferred) {
            void restorePreferredModel(sessionID, entry).catch((error) => log(`restore failed: ${String(error)}`))
          }
        }, restoreCheckMs)
      : undefined

    return () => {
      if (saveTimer) clearTimeout(saveTimer)
      if (restoreTimer) clearInterval(restoreTimer)
      controller.abort()
    }
  },
})
