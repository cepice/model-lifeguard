import assert from "node:assert/strict"
import test from "node:test"

import { classifyText, looksAnswered } from "../src/errors.mjs"
import { record, recordPublicBenchmarks, recordTask, isDead, stale, summary, emptyHealth, defaultPath, updateHealth } from "../src/health.mjs"
import { discover } from "../src/discover.mjs"
import { catalog, catalogCachePath, catalogInfo, flatten, looksFree } from "../src/catalog.mjs"
import { tally, probe } from "../src/probe.mjs"
import { reliability, reliabilityReport, appendObservation } from "../src/reliability.mjs"
import { doctor } from "../src/doctor.mjs"
import { explain } from "../src/explain.mjs"
import { runCanaries, SUITES } from "../src/canary.mjs"
import { blockedUntil, formatCountdown, quotaState, retryAfterMs } from "../src/quota.mjs"
import { compareSnapshots, makeSnapshot } from "../src/drift.mjs"
import { shadow } from "../src/shadow.mjs"
import { handleRequest, TOOLS, RESOURCES, PROMPTS } from "../src/mcp.mjs"
import { get, known } from "../src/adapters/index.mjs"
import { formatDriftNotification, formatHealthNotification, sendNtfy, sendWebhook, sendNotification, sendDesktop } from "../src/notify.mjs"
import { buildFeed, defaultFeedConfig, feedSummary, loadFeedConfig, mergeFeed, publishFeed, reasonCategory, sanitizeFeedPayload, saveFeedConfig } from "../src/feed.mjs"
import { createAggregator, startAggregator } from "../server/aggregator.mjs"
import { passiveKey, passiveResult } from "../src/passive.mjs"
import { addAccount, defaultAccountConfig, listAccounts, loadAccountConfig, recordAccountStatus, removeAccount, saveAccountConfig, selectAccount } from "../src/accounts.mjs"
import { fetchGenericQuota, fetchOpenRouterQuota, normalizeQuota } from "../src/provider-quota.mjs"
import { CASES, PACKS, runBenchmark } from "../src/benchmark.mjs"
import { PUBLIC_BENCHMARKS, comparePublicBenchmarks, loadPublicBenchmarks, publicBenchmarksCachePath, selectPublicScore } from "../src/public-benchmarks.mjs"
import { taskReliability, taskReport, taskResult } from "../src/task-quality.mjs"
import { qualityReport } from "../src/quality.mjs"
import { defaultPolicy, evaluatePolicy, loadPolicy, savePolicy } from "../src/policy.mjs"
import { addAlias, defaultAliases, loadAliases, resolveAlias, saveAliases } from "../src/aliases.mjs"
import { defaultSyncConfig, loadSyncConfig, mergeHealth, pullHealth, pushHealth, saveSyncConfig } from "../src/sync.mjs"
import { createPrivateSync } from "../server/private-sync.mjs"
import { createDashboard, startDashboard } from "../server/dashboard.mjs"
import { checkBearer, checkSecret } from "../src/auth.mjs"
import { createRateLimiter } from "../src/rate-limit.mjs"
import { assertSecureUrl, fetchWithTimeout } from "../src/http.mjs"
import { acquire, clearIfAbandoned, isLocked, lockPath, release } from "../src/lock.mjs"
import { createServer } from "node:http"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const fakeCatalog = { acme: { name: "Acme", models: { one: { id: "one", tool_call: true, cost: { input: 0, output: 0 } } } } }
const fakeCatalogFetch = async () => ({ ok: true, json: async () => fakeCatalog })

test("a 429 is a dead model", () => {
  assert.equal(classifyText("Free usage limit reached", 429).ok, false)
  assert.equal(classifyText("Free usage limit reached", 429).reason, "status-429")
})

test("a dead key is a dead model", () => {
  assert.equal(classifyText("Unauthorized", 401).ok, false)
})

test("a context overflow is not a model problem", () => {
  assert.equal(classifyText("This model's maximum context length is 128000 tokens", 400).ok, undefined)
})

test("a content filter is not a model problem", () => {
  assert.equal(classifyText("blocked by content policy", undefined).ok, undefined)
})

test("a timeout is a dead verdict by design", () => {
  assert.equal(classifyText("connection timed out").ok, false)
})

test("an unrecognised error is inconclusive", () => {
  assert.equal(classifyText("something odd happened").ok, undefined)
})

test("quota wording without a status is still dead", () => {
  assert.equal(classifyText("Insufficient credits on this account").ok, false)
})

test("an empty answer is not an answer", () => {
  assert.equal(looksAnswered(""), false)
  assert.equal(looksAnswered("   \n "), false)
  assert.equal(looksAnswered("OK"), true)
})

test("an inconclusive result keeps the previous verdict", () => {
  const health = emptyHealth("test")
  record(health, "a/b", { ok: true })
  record(health, "a/b", { ok: undefined, reason: "timeout" })
  assert.equal(health.models["a/b"].ok, true)
})

test("a dead model is skipped, a stale verdict is not", () => {
  const health = emptyHealth("test")
  record(health, "a/b", { ok: false, reason: "status-429" })
  assert.equal(isDead(health, "a/b"), true)
  // Age it past the window.
  health.models["a/b"].checkedAt = new Date(Date.now() - 30 * 86_400_000).toISOString()
  assert.equal(isDead(health, "a/b"), false)
})

test("a health file with no timestamp counts as stale", () => {
  assert.equal(stale(emptyHealth()), true)
})

test("summary separates alive from dead", () => {
  const health = emptyHealth("test")
  record(health, "a/one", { ok: true })
  record(health, "b/two", { ok: false, reason: "status-429" })
  const report = summary(health)
  assert.deepEqual(report.alive, ["a/one"])
  assert.equal(report.dead.length, 1)
})

test("flatten attaches provider and computes free", () => {
  const models = flatten({
    acme: {
      name: "Acme",
      models: {
        freebie: { id: "freebie", cost: { input: 0, output: 0 }, tool_call: true },
        costly: { id: "costly", cost: { input: 1, output: 2 }, tool_call: true },
      },
    },
  })
  assert.equal(models.length, 2)
  assert.equal(models[0].key, "acme/freebie")
  assert.equal(models[0].free, true)
  assert.equal(models[1].free, false)
})

test("the free suffix counts as free even without a price", () => {
  assert.equal(looksFree({ key: "acme/thing:free", id: "thing:free", free: false }), true)
  assert.equal(looksFree({ key: "acme/thing-free", id: "thing-free", free: false }), true)
  assert.equal(looksFree({ key: "acme/thing", id: "thing", free: false }), false)
})

test("catalog success writes an atomic disk cache", async () => {
  const previousHome = process.env.LIFEGUARD_HOME
  const dir = mkdtempSync(join(tmpdir(), "lifeguard-catalog-"))
  process.env.LIFEGUARD_HOME = dir
  const data = { acme: { name: "Acme", models: { one: { id: "one", tool_call: true } } } }
  const at = Date.parse("2026-11-29T12:00:00.000Z")
  try {
    const raw = await catalog({
      force: true,
      now: () => at,
      fetchImpl: async (_url, options) => {
        assert.ok(options.signal instanceof AbortSignal)
        return { ok: true, json: async () => data }
      },
    })
    assert.deepEqual(raw, data)
    const path = catalogCachePath()
    assert.equal(existsSync(path), true)
    const cached = JSON.parse(readFileSync(path, "utf8"))
    assert.equal(cached.fetchedAt, "2026-11-29T12:00:00.000Z")
    assert.deepEqual(cached.data, data)
    assert.equal(readdirSync(dir).some((name) => name.includes(".tmp-")), false)
    assert.equal(catalogInfo().stale, false)
    assert.equal(catalogInfo().source, "network")
  } finally {
    if (previousHome === undefined) delete process.env.LIFEGUARD_HOME
    else process.env.LIFEGUARD_HOME = previousHome
    rmSync(dir, { recursive: true, force: true })
  }
})

test("catalog fetch failure falls back to stale disk data", async () => {
  const previousHome = process.env.LIFEGUARD_HOME
  const dir = mkdtempSync(join(tmpdir(), "lifeguard-catalog-"))
  process.env.LIFEGUARD_HOME = dir
  const data = { acme: { models: { one: { id: "one" } } } }
  const at = Date.parse("2026-11-29T12:00:00.000Z")
  try {
    await catalog({ force: true, now: () => at, fetchImpl: async () => ({ ok: true, json: async () => data }) })
    const raw = await catalog({ force: true, fetchImpl: async () => { throw new Error("offline") } })
    assert.deepEqual(raw, data)
    assert.equal(catalogInfo().available, true)
    assert.equal(catalogInfo().stale, true)
    assert.equal(catalogInfo().source, "disk")
    assert.equal(catalogInfo().fetchedAt, "2026-11-29T12:00:00.000Z")
  } finally {
    if (previousHome === undefined) delete process.env.LIFEGUARD_HOME
    else process.env.LIFEGUARD_HOME = previousHome
    rmSync(dir, { recursive: true, force: true })
  }
})

test("injected catalog fetch never calls global fetch", async () => {
  const previousHome = process.env.LIFEGUARD_HOME
  const dir = mkdtempSync(join(tmpdir(), "lifeguard-catalog-"))
  process.env.LIFEGUARD_HOME = dir
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => { throw new Error("network disabled") }
  try {
    const raw = await catalog({ force: true, fetchImpl: fakeCatalogFetch })
    assert.deepEqual(raw, fakeCatalog)
    assert.equal(catalogInfo().source, "network")
  } finally {
    globalThis.fetch = originalFetch
    if (previousHome === undefined) delete process.env.LIFEGUARD_HOME
    else process.env.LIFEGUARD_HOME = previousHome
    rmSync(dir, { recursive: true, force: true })
  }
})

test("catalog failure without cache throws catalog-unavailable", async () => {  const previousHome = process.env.LIFEGUARD_HOME
  const dir = mkdtempSync(join(tmpdir(), "lifeguard-catalog-"))
  process.env.LIFEGUARD_HOME = dir
  try {
    await assert.rejects(
      catalog({ force: true, fetchImpl: async () => ({ ok: false, status: 503 }) }),
      (error) => error.code === "catalog-unavailable",
    )
    assert.equal(catalogInfo().available, false)
    assert.equal(catalogInfo().fetchedAt, null)
  } finally {
    if (previousHome === undefined) delete process.env.LIFEGUARD_HOME
    else process.env.LIFEGUARD_HOME = previousHome
    rmSync(dir, { recursive: true, force: true })
  }
})

test("doctor marks catalog-dependent checks as skipped when unavailable", () => {
  const report = doctor({
    chain: ["acme/one"],
    models: [],
    health: emptyHealth("test"),
    catalogAvailable: false,
  })
  assert.ok(report.issues.some((issue) => issue.code === "catalog-unavailable"))
  assert.equal(report.issues.some((issue) => issue.code === "unknown-model"), false)
})

test("discover finds cheaper models and respects the provider scope", () => {
  const models = [
    { key: "acme/current", providerID: "acme", id: "current", tools: true, free: false, input: 1, output: 2, released: 0 },
    { key: "acme/cheap", providerID: "acme", id: "cheap", tools: true, free: false, input: 0.1, output: 0.2, released: 0 },
    { key: "other/cheap", providerID: "other", id: "cheap", tools: true, free: false, input: 0.01, output: 0.02, released: 0 },
    { key: "acme/freebie", providerID: "acme", id: "freebie", tools: true, free: true, input: 0, output: 0, released: 0 },
  ]
  const report = discover({ models, chain: ["acme/current"], providers: ["acme"] })
  assert.equal(report.paidBar, 2)
  assert.deepEqual(report.cheaper.map((m) => m.key), ["acme/cheap"])
  assert.deepEqual(report.free.map((m) => m.key), ["acme/freebie"])
})

test("discover ignores models without tool support", () => {
  const models = [
    { key: "acme/nope", providerID: "acme", id: "nope", tools: false, free: true, input: 0, output: 0, released: 0 },
  ]
  const report = discover({ models, chain: [] })
  assert.equal(report.free.length, 0)
})

test("tally counts the three verdicts", () => {
  const counts = tally({ a: { ok: true }, b: { ok: false }, c: { ok: undefined } })
  assert.deepEqual(counts, { total: 3, alive: 1, dead: 1, unknown: 1 })
})

test("reliability needs observations before it will score a model", () => {
  const health = emptyHealth("test")
  const report = reliability(health, "a/b")
  assert.equal(report.status, "unknown")
  assert.equal(report.score, null)
})

test("reliability records a failure streak and latency percentiles", () => {
  const health = emptyHealth("test")
  for (let i = 0; i < 10; i++) {
    record(health, "a/b", { ok: true, reason: "ok", latencyMs: 100 + i * 10 })
  }
  record(health, "a/b", { ok: false, reason: "status-429" })
  const report = reliability(health, "a/b")
  assert.equal(report.status, "dead")
  assert.equal(report.samples, 11)
  assert.equal(report.consecutiveFailures, 1)
  assert.equal(report.successRate, 0.909)
  assert.equal(report.p50Ms, 140)
  assert.equal(report.p95Ms, 190)
  assert.equal(report.confidence, "high")
})

test("reliability report sorts by score, then by tail latency", () => {
  const health = emptyHealth("test")
  record(health, "a/slow", { ok: true, latencyMs: 900 })
  record(health, "b/fast", { ok: true, latencyMs: 100 })
  const report = reliabilityReport(health)
  assert.deepEqual(report.map((entry) => entry.key), ["b/fast", "a/slow"])
})

test("an inconclusive probe does not enter the reliability history", () => {
  const entry = appendObservation(undefined, { ok: undefined, reason: "timeout" })
  assert.equal(entry, undefined)
})

test("doctor accepts a healthy chain", () => {
  const models = [
    { key: "acme/free", providerID: "acme", tools: true, free: true, context: 100000, output: 0 },
    { key: "acme/paid", providerID: "acme", tools: true, free: false, context: 100000, output: 1 },
  ]
  const report = doctor({ chain: ["acme/free", "acme/paid"], models, health: emptyHealth("test") })
  assert.equal(report.ok, true)
  assert.equal(report.counts.error, 0)
})

test("doctor catches duplicates, tool-less models and unreachable paid entries", () => {
  const models = [
    { key: "acme/free", providerID: "acme", tools: true, free: true, context: 100000, output: 0 },
    { key: "acme/no-tools", providerID: "acme", tools: false, free: true, context: 100000, output: 0 },
    { key: "acme/paid", providerID: "acme", tools: true, free: false, context: 100000, output: 1 },
  ]
  const report = doctor({
    chain: ["acme/free", "acme/no-tools", "acme/free", "acme/paid"],
    models,
    health: emptyHealth("test"),
    maxAttempts: 3,
  })
  const codes = report.issues.map((issue) => issue.code)
  assert.ok(codes.includes("duplicate"))
  assert.ok(codes.includes("no-tools"))
  assert.ok(codes.includes("unreachable-paid"))
  assert.equal(report.ok, false)
})

test("doctor flags a dead model and a provider without credentials", () => {
  const health = emptyHealth("test")
  record(health, "acme/free", { ok: false, reason: "status-429" })
  const report = doctor({
    chain: ["acme/free", "other/paid"],
    models: [
      { key: "acme/free", providerID: "acme", tools: true, free: true, context: 100000, output: 0 },
      { key: "other/paid", providerID: "other", tools: true, free: false, context: 100000, output: 1 },
    ],
    health,
    configuredProviders: ["acme"],
    maxAttempts: 10,
  })
  const codes = report.issues.map((issue) => issue.code)
  assert.ok(codes.includes("dead-model"))
  assert.ok(codes.includes("provider-unavailable"))
})

test("explain reconstructs switches, the cause and the outcome", () => {
  const report = explain({
    session: { id: "ses_1", title: "test", model: { providerID: "b", id: "two" }, cost: 0.01 },
    messages: [
      {
        type: "model-switched",
        time: { created: 1 },
        previous: { providerID: "a", id: "one" },
        model: { providerID: "b", id: "two" },
      },
      {
        type: "assistant",
        time: { created: 2 },
        model: { providerID: "b", id: "two" },
        error: { type: "provider.rate-limit", status: 429, message: "Too many requests" },
      },
      { type: "idle", time: { created: 3 }, outcome: "failed" },
    ],
  })
  assert.equal(report.verdict, "failed")
  assert.equal(report.initialModel, "a/one")
  assert.equal(report.finalModel, "b/two")
  assert.deepEqual(report.switches, [{ at: 1, from: "a/one", to: "b/two" }])
  assert.equal(report.failures.length, 1)
  assert.equal(report.failures[0].status, 429)
  assert.equal(report.summary.switchCount, 1)
})

test("the agent canary suite has three deterministic checks", () => {
  assert.deepEqual(SUITES.agent, ["text", "json", "tools"])
})

test("canaries report passing capabilities and latency", async () => {
  const responses = {
    text: { ok: true, text: "LG_TEXT_OK", latencyMs: 10 },
    json: { ok: true, text: '{"lifeguard":true,"marker":"LG_TEXT_OK"}', latencyMs: 20 },
    tools: { ok: true, text: "LG_TOOL_OK", toolCalls: 1, latencyMs: 30 },
  }
  const adapter = {
    async test(_model, { prompt }) {
      const id = prompt.includes('"lifeguard"')
        ? "json"
        : prompt.includes("LG_TOOL_OK")
          ? "tools"
          : prompt.includes("LG_TEXT_OK")
            ? "text"
            : undefined
      return id ? responses[id] : { ok: undefined, reason: "no-match" }
    },
  }
  const report = await runCanaries({
    adapter,
    model: { providerID: "acme", id: "one", key: "acme/one" },
    suite: "agent",
  })
  assert.equal(report.ok, true)
  assert.deepEqual(report.capabilities, { text: true, json: true, tools: true })
})

test("a provider failure stops the canary suite immediately", async () => {
  const adapter = {
    async test() {
      return { ok: false, reason: "status-429", detail: "quota" }
    },
  }
  const report = await runCanaries({
    adapter,
    model: { providerID: "acme", id: "one", key: "acme/one" },
    suite: "agent",
  })
  assert.equal(report.ok, false)
  assert.equal(report.tests.length, 1)
  assert.equal(report.tests[0].providerFailure, true)
})

test("retryAfterMs is read from an OpenCode error field", () => {
  assert.equal(retryAfterMs({ retryAfterMs: 90_000 }), 90_000)
})

test("retryAfterMs is read from a textual delay", () => {
  assert.equal(retryAfterMs({ detail: "Rate limit exceeded, try again in 30 minutes" }), 1_800_000)
})

test("HTTP Retry-After in seconds is converted to milliseconds", () => {
  assert.equal(retryAfterMs({ headers: { "retry-after": "45" } }), 45_000)
})

test("blockedUntil becomes an absolute timestamp", () => {
  const now = Date.parse("2026-11-28T12:00:00.000Z")
  const until = blockedUntil({ retryAfterMs: 60_000 }, now)
  assert.equal(until, "2026-11-28T12:01:00.000Z")
  const state = quotaState({ quota: { blockedUntil: until } }, now)
  assert.equal(state.blocked, true)
  assert.equal(state.remainingMs, 60_000)
})

test("an expired quota is no longer blocking", () => {
  const state = quotaState({ quota: { blockedUntil: "2026-11-28T11:00:00.000Z" } }, Date.parse("2026-11-28T12:00:00.000Z"))
  assert.equal(state.blocked, false)
})

test("countdowns are readable", () => {
  assert.equal(formatCountdown(0), "ready")
  assert.equal(formatCountdown(45_000), "45s")
  assert.equal(formatCountdown(90_000), "1m 30s")
  assert.equal(formatCountdown(3_660_000), "1h 1m")
})

test("health records a quota reset and clears it on success", () => {
  const health = emptyHealth("test")
  record(health, "a/b", { ok: false, reason: "status-429", retryAfterMs: 120_000 })
  assert.ok(health.models["a/b"].quota.blockedUntil)
  assert.equal(health.models["a/b"].quota.retryAfterMs, 120_000)
  record(health, "a/b", { ok: true, reason: "ok" })
  assert.equal(health.models["a/b"].quota, undefined)
})

test("drift detects removed, added and repriced models", () => {
  const previous = makeSnapshot([
    { key: "a/one", input: 1, output: 2, context: 1000, tools: true, released: 0 },
    { key: "a/gone", input: 1, output: 1, context: 1000, tools: true, released: 0 },
  ])
  const current = makeSnapshot([
    { key: "a/one", input: 1, output: 4, context: 1000, tools: true, released: 0 },
    { key: "a/new", input: 0, output: 0, context: 1000, tools: true, released: 0 },
  ])
  const report = compareSnapshots(previous, current)
  assert.deepEqual(report.removed.map((entry) => entry.key), ["a/gone"])
  assert.deepEqual(report.added.map((entry) => entry.key), ["a/new"])
  assert.equal(report.changed[0].changes[0].field, "output")
  assert.ok(report.changed[0].changes[0].percent >= 99)
})

test("drift ignores price noise below the threshold", () => {
  const previous = makeSnapshot([{ key: "a/one", input: 1, output: 1, context: 1000, tools: true, released: 0 }])
  const current = makeSnapshot([{ key: "a/one", input: 1, output: 1.01, context: 1000, tools: true, released: 0 }])
  assert.equal(compareSnapshots(previous, current).counts.changed, 0)
})

test("shadow skips dead, quota-blocked and unconfigured models", () => {
  const health = emptyHealth("test")
  record(health, "acme/dead", { ok: false, reason: "status-429" })
  record(health, "acme/waiting", { ok: false, reason: "status-429", retryAfterMs: 600_000 })
  const models = [
    { key: "acme/dead", providerID: "acme", tools: true, free: true, output: 0, context: 1000 },
    { key: "acme/waiting", providerID: "acme", tools: true, free: true, output: 0, context: 1000 },
    { key: "other/paid", providerID: "other", tools: true, free: false, output: 5, context: 1000 },
    { key: "acme/free", providerID: "acme", tools: true, free: true, output: 0, context: 1000 },
  ]
  const report = shadow({
    chain: ["acme/dead", "acme/waiting", "other/paid", "acme/free"],
    models,
    health,
    configuredProviders: ["acme"],
  })
  assert.equal(report.selected.key, "acme/free")
  const codes = report.skipped.flatMap((entry) => entry.reasons)
  assert.ok(codes.some((code) => code === "dead"))
  assert.ok(codes.some((code) => code.startsWith("quota-blocked")))
  assert.ok(codes.includes("provider-unavailable"))
  assert.deepEqual(report.changes, { health: false, config: false })
})

test("shadow honours the retry budget", () => {
  const models = [
    { key: "acme/one", providerID: "acme", tools: true, free: true, output: 0, context: 1000 },
    { key: "acme/two", providerID: "acme", tools: true, free: false, output: 5, context: 1000 },
  ]
  const report = shadow({ chain: ["acme/one", "acme/two"], models, maxAttempts: 1 })
  assert.equal(report.selected.key, "acme/one")
  assert.equal(report.budget.withinBudget, true)
})

test("shadow starts after the failed model when --from is given", () => {
  const models = [
    { key: "acme/one", providerID: "acme", tools: true, free: true, output: 0, context: 1000 },
    { key: "acme/two", providerID: "acme", tools: true, free: true, output: 0, context: 1000 },
  ]
  const report = shadow({ chain: ["acme/one", "acme/two"], models, from: "acme/one" })
  assert.equal(report.selected.key, "acme/two")
})

test("the adapter registry knows every supported harness", () => {
  for (const id of ["opencode", "codex", "claude", "pi", "gemini", "goose"]) {
    assert.ok(known().includes(id), `${id} should be registered`)
  }
  assert.throws(() => get("not-a-harness"), /unknown harness/)
  // None of the CLI harnesses is installed in CI, so get() must say so.
  assert.throws(() => get("pi"), /not installed or not on PATH/)
})

test("MCP initialize advertises tools, resources and prompts", async () => {
  const response = await handleRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2024-11-05" },
  })
  assert.equal(response.result.protocolVersion, "2024-11-05")
  assert.equal(response.result.serverInfo.name, "model-lifeguard")
  assert.ok(response.result.capabilities.tools)
  assert.ok(response.result.capabilities.resources)
  assert.ok(response.result.capabilities.prompts)
})

test("MCP lists the diagnostic tools and resources", async () => {
  const tools = await handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" })
  const resources = await handleRequest({ jsonrpc: "2.0", id: 2, method: "resources/list" })
  assert.deepEqual(tools.result.tools, TOOLS)
  assert.deepEqual(resources.result.resources, RESOURCES)
  assert.ok(TOOLS.some((tool) => tool.name === "lifeguard_shadow"))
  assert.ok(!TOOLS.some((tool) => tool.name === "lifeguard_probe"))
})

test("MCP tool calls map arguments to CLI flags", async () => {
  const calls = []
  const response = await handleRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "lifeguard_doctor",
        arguments: { harness: "opencode", maxAttempts: 8, minContext: 200000 },
      },
    },
    { call: async (command, args) => { calls.push([command, args]); return { ok: true } } },
  )
  assert.deepEqual(calls, [["doctor", ["--harness", "opencode", "--max-attempts", "8", "--min-context", "200000"]]])
  assert.equal(response.result.content[0].type, "text")
  assert.deepEqual(JSON.parse(response.result.content[0].text), { ok: true })
})

test("MCP rejects an unknown tool", async () => {
  const response = await handleRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "lifeguard_probe", arguments: {} },
  })
  assert.equal(response.error.code, -32602)
})

test("MCP exposes public benchmark comparison without a saving tool", async () => {
  const calls = []
  const response = await handleRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "lifeguard_public",
        arguments: { model: "acme/one", source: "swe-bench-verified-bash", refresh: true },
      },
    },
    { call: async (command, args) => { calls.push([command, args]); return { matches: [] } } },
  )
  assert.deepEqual(calls, [["public", ["--model", "acme/one", "--source", "swe-bench-verified-bash", "--refresh"]]])
  assert.equal(JSON.parse(response.result.content[0].text).matches.length, 0)
  assert.ok(!TOOLS.some((tool) => tool.name === "lifeguard_public_save"))
})

test("MCP exposes diagnostic prompts", async () => {
  const prompts = await handleRequest({ jsonrpc: "2.0", id: 1, method: "prompts/list" })
  const prompt = await handleRequest({
    jsonrpc: "2.0",
    id: 2,
    method: "prompts/get",
    params: { name: "diagnose-model-failure", arguments: { sessionID: "ses_1" } },
  })
  assert.deepEqual(prompts.result.prompts, PROMPTS)
  assert.ok(prompt.result.messages[0].content.text.includes("ses_1"))
})

test("health notifications summarise dead models and quota cooldowns", () => {
  const health = emptyHealth("test")
  record(health, "a/dead", { ok: false, reason: "status-429" })
  record(health, "b/waiting", { ok: false, reason: "status-429", retryAfterMs: 600_000 })
  const payload = formatHealthNotification(health)
  assert.equal(payload.title, "model-lifeguard health")
  assert.ok(payload.message.includes("a/dead"))
  assert.ok(payload.message.includes("Cooling down:"))
  assert.equal(payload.level, "warning")
})

test("drift notifications summarise material changes", () => {
  const payload = formatDriftNotification({
    added: [{ key: "a/new" }],
    removed: [{ key: "a/gone" }],
    changed: [{ key: "a/one", changes: [{ field: "output", before: 1, after: 2 }] }],
  })
  assert.equal(payload.title, "model-lifeguard drift")
  assert.ok(payload.message.includes("Removed: a/gone"))
  assert.ok(payload.message.includes("output 1 → 2"))
})

test("ntfy delivery posts the message and title", async () => {
  let seen
  const result = await sendNtfy({
    title: "health",
    message: "one model is dead",
    topic: "my-lifeguard",
    fetchImpl: async (url, options) => {
      seen = { url, options }
      return { ok: true, status: 200 }
    },
  })
  assert.equal(result.ok, true)
  assert.equal(seen.url, "https://ntfy.sh/my-lifeguard")
  assert.equal(seen.options.body, "one model is dead")
  assert.equal(seen.options.headers.Title, "health")
})

test("webhook delivery sends a JSON event", async () => {
  let body
  const result = await sendWebhook({
    title: "drift",
    message: "price changed",
    level: "warning",
    url: "https://example.com/hook",
    fetchImpl: async (_url, options) => {
      body = JSON.parse(options.body)
      return { ok: true, status: 204 }
    },
  })
  assert.equal(result.ok, true)
  assert.equal(body.source, "model-lifeguard")
  assert.equal(body.title, "drift")
  assert.equal(body.level, "warning")
})

test("dry-run notifications never call a provider", async () => {
  let called = false
  const result = await sendNotification({
    provider: "webhook",
    title: "test",
    message: "nothing sent",
    url: "https://example.com",
    dryRun: true,
    fetchImpl: async () => { called = true; return { ok: true } },
  })
  assert.equal(called, false)
  assert.equal(result.dryRun, true)
})

test("desktop notifications use the platform command and report failures", async () => {
  const result = await sendDesktop({
    title: "test",
    message: "hello",
    spawn: (_command, _args, _options, callback) => callback(new Error("no notifier")),
  })
  assert.equal(result.provider, "desktop")
  assert.equal(result.ok, false)
  assert.ok(result.detail.includes("no notifier"))
})

test("community feed is disabled by default", () => {
  const dir = mkdtempSync(join(tmpdir(), "lifeguard-feed-"))
  try {
    const path = join(dir, "feed.json")
    assert.equal(loadFeedConfig(path).enabled, false)
    const enabled = saveFeedConfig({ enabled: true }, path)
    assert.equal(enabled.enabled, true)
    assert.equal(loadFeedConfig(path).enabled, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("feed strips private fields and keeps only coarse public signals", () => {
  const health = emptyHealth("opencode")
  health.checkedAt = "2026-11-28T16:00:00.000Z"
  health.models["acme/model-one"] = {
    ok: false,
    reason: "status-429",
    detail: "secret account abc@example.com",
    checkedAt: "2026-11-28T15:59:59.000Z",
    latencyMs: 2_490,
    quota: { blockedUntil: "2026-11-28T18:00:00.000Z" },
    capabilities: { text: true, json: true, tools: null },
    observations: [
      { ok: true, at: "2026-11-28T15:00:00.000Z", latencyMs: 100 },
      { ok: false, at: "2026-11-28T15:30:00.000Z", latencyMs: 200 },
    ],
    sessionID: "ses_private",
    prompt: "private prompt",
    project: "secret-project",
  }
  const payload = buildFeed(health, defaultFeedConfig(), "2026-11-28T16:00:00.000Z")
  const text = JSON.stringify(payload)
  const model = payload.models[0]
  assert.equal(model.providerID, "acme")
  assert.equal(model.modelID, "model-one")
  assert.equal(model.reason, "rate_limit")
  assert.equal(model.checkedAt, "2026-11-28T15:00:00.000Z")
  assert.equal(model.latencyBucket, "1-3s")
  assert.equal(model.quotaBlocked, true)
  assert.equal(model.successRate, 0.5)
  assert.ok(!text.includes("secret account"))
  assert.ok(!text.includes("ses_private"))
  assert.ok(!text.includes("private prompt"))
  assert.ok(!text.includes("secret-project"))
  assert.ok(!text.includes("2490"))
})

test("feed respects max age and capability opt-in", () => {
  const health = emptyHealth("test")
  health.models["acme/old"] = { ok: true, checkedAt: "2026-11-20T00:00:00.000Z" }
  health.models["acme/new"] = {
    ok: true,
    checkedAt: "2026-11-28T00:00:00.000Z",
    capabilities: { text: true, json: false, tools: true },
  }
  const payload = buildFeed(
    health,
    { ...defaultFeedConfig(), maxAgeHours: 48, includeCapabilities: true },
    "2026-11-28T12:00:00.000Z",
  )
  assert.deepEqual(payload.models.map((model) => model.modelID), ["new"])
  assert.deepEqual(payload.models[0].capabilities, { text: true, json: false, tools: true })
})

test("feed reason categories never expose raw provider text", () => {
  assert.equal(reasonCategory("status-429"), "rate_limit")
  assert.equal(reasonCategory("quota exceeded"), "quota")
  assert.equal(reasonCategory("status-401"), "auth")
  assert.equal(reasonCategory("status-404"), "gone")
  assert.equal(reasonCategory("status-503"), "server")
  assert.equal(reasonCategory("provider secret detail"), "error")
})

test("feed publishing sends only the sanitized JSON payload", async () => {
  const payload = buildFeed(emptyHealth("test"))
  let seen
  const result = await publishFeed(payload, {
    url: "https://example.com/feed",
    token: "secret-token",
    fetchImpl: async (url, options) => {
      seen = { url, options }
      return { ok: true, status: 202 }
    },
  })
  assert.equal(result.ok, true)
  assert.equal(seen.url, "https://example.com/feed")
  assert.equal(seen.options.headers.Authorization, "Bearer secret-token")
  assert.deepEqual(JSON.parse(seen.options.body), payload)
})

test("feed summary counts public model entries", () => {
  const summary = feedSummary({
    schema: "model-lifeguard.feed/v1",
    generatedAt: "2026-11-28T16:00:00.000Z",
    models: [{ ok: true }, { ok: false }, { ok: true }],
  })
  assert.deepEqual(summary, {
    schema: "model-lifeguard.feed/v1",
    generatedAt: "2026-11-28T16:00:00.000Z",
    models: 3,
    alive: 2,
    dead: 1,
  })
})

test("incoming feeds are sanitized again instead of trusted", () => {
  const payload = sanitizeFeedPayload({
    schema: "model-lifeguard.feed/v1",
    generatedAt: "2026-11-28T16:00:00.000Z",
    models: [{
      providerID: "acme",
      modelID: "one",
      harness: "opencode",
      region: "EU",
      ok: false,
      reason: "server",
      checkedAt: "2026-11-28T15:59:59.000Z",
      samples: 4,
      successRate: 0.5,
      latencyBucket: "1-3s",
      capabilities: { text: true, secret: "remove-me" },
      apiKey: "remove-me",
      prompt: "remove-me",
    }],
  })
  const text = JSON.stringify(payload)
  assert.equal(payload.models[0].region, "eu")
  assert.equal(payload.models[0].reason, "server")
  assert.equal(payload.models[0].checkedAt, "2026-11-28T15:00:00.000Z")
  assert.deepEqual(payload.models[0].capabilities, { text: true })
  assert.ok(!text.includes("remove-me"))
})

test("invalid feed schemas and values are rejected", () => {
  assert.throws(() => sanitizeFeedPayload({ schema: "wrong", models: [] }), /schema/)
  assert.throws(() => sanitizeFeedPayload({ schema: "model-lifeguard.feed/v1", generatedAt: "bad", models: [] }), /generatedAt/)
  assert.throws(() => sanitizeFeedPayload({
    schema: "model-lifeguard.feed/v1",
    generatedAt: "2026-11-28T16:00:00.000Z",
    models: [{ providerID: "acme", modelID: "one", ok: "yes", checkedAt: "2026-11-28T16:00:00.000Z", samples: 1, successRate: 1 }],
  }), /ok/)
})

test("mergeFeed keeps the newest report and counts repeats", () => {
  const first = sanitizeFeedPayload({
    schema: "model-lifeguard.feed/v1",
    generatedAt: "2026-11-28T15:00:00.000Z",
    models: [{ providerID: "acme", modelID: "one", ok: true, checkedAt: "2026-11-28T15:00:00.000Z", samples: 1, successRate: 1 }],
  })
  const second = sanitizeFeedPayload({
    schema: "model-lifeguard.feed/v1",
    generatedAt: "2026-11-28T16:00:00.000Z",
    models: [{ providerID: "acme", modelID: "one", ok: false, reason: "quota", checkedAt: "2026-11-28T16:00:00.000Z", samples: 2, successRate: 0 }],
  })
  const merged = mergeFeed({ models: [] }, first, "2026-11-28T15:30:00.000Z")
  const updated = mergeFeed(merged, second, "2026-11-28T16:30:00.000Z")
  assert.equal(updated.models.length, 1)
  assert.equal(updated.models[0].ok, false)
  assert.equal(updated.models[0].reports, 2)
})

test("aggregator accepts a feed and serves filtered queries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lifeguard-aggregator-"))
  const file = join(dir, "store.json")
  const aggregator = createAggregator({ file, token: undefined, rateLimit: 0 })
  const server = createServer(aggregator.handler)
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const feed = sanitizeFeedPayload({
      schema: "model-lifeguard.feed/v1",
      generatedAt: "2026-11-28T16:00:00.000Z",
      models: [
        { providerID: "acme", modelID: "one", harness: "opencode", region: "eu", ok: true, checkedAt: "2026-11-28T16:00:00.000Z", samples: 3, successRate: 1 },
        { providerID: "acme", modelID: "two", harness: "opencode", region: "us", ok: false, reason: "quota", checkedAt: "2026-11-28T16:00:00.000Z", samples: 1, successRate: 0 },
      ],
    })
    const post = await fetch(`${base}/v1/feeds`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(feed) })
    assert.equal(post.status, 202)
    const query = await fetch(`${base}/v1/models?provider=acme&region=eu&ok=true`)
    const body = await query.json()
    assert.equal(query.status, 200)
    assert.equal(body.models.length, 1)
    assert.equal(body.models[0].modelID, "one")
    const stats = await (await fetch(`${base}/v1/stats`)).json()
    assert.equal(stats.accepted, 1)
    assert.equal(stats.models, 2)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

test("aggregator rejects unauthenticated posts when a token is configured", async () => {
  const aggregator = createAggregator({ token: "secret", rateLimit: 0 })
  const server = createServer(aggregator.handler)
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const response = await fetch(`${base}/v1/feeds`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
    assert.equal(response.status, 401)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test("passive success records model, latency and source without content", () => {
  const result = passiveResult(
    { model: { providerID: "acme", id: "one" }, time: { created: 1_000, completed: 2_500 } },
    { type: "session.step.ended", created: 2_500 },
  )
  assert.deepEqual(result, { ok: true, reason: "passive-success", latencyMs: 1_500, source: "passive" })
})

test("passive failure keeps the error category but drops raw provider text", () => {
  const result = passiveResult(
    { model: { providerID: "acme", id: "one" }, time: { created: 1_000, completed: 2_000 } },
    {
      type: "session.step.failed",
      created: 2_000,
      data: { error: { type: "provider.rate-limit", status: 429, message: "secret account detail", retryAfterMs: 60_000 } },
    },
  )
  assert.equal(result.ok, false)
  assert.equal(result.reason, "status-429")
  assert.equal(result.retryAfterMs, 60_000)
  assert.equal(result.detail, null)
  assert.ok(!JSON.stringify(result).includes("secret account"))
})

test("passive events without a model are ignored", () => {
  assert.equal(passiveResult({}, { type: "session.step.ended" }), undefined)
  assert.equal(passiveKey({}), null)
})

test("a non-provider passive failure stays inconclusive", () => {
  const result = passiveResult(
    { model: { providerID: "acme", id: "one" }, time: { created: 1_000, completed: 2_000 } },
    { type: "session.step.failed", created: 2_000, data: { error: { status: 400, message: "maximum context length exceeded" } } },
  )
  assert.equal(result.ok, undefined)
  assert.equal(result.reason, "passive-inconclusive")
})

test("real-task result keeps outcome metrics but no prompt or response text", () => {
  const messages = [
    { type: "idle", time: { created: 100 }, outcome: "succeeded" },
    { type: "assistant", time: { created: 200 }, model: { providerID: "acme", id: "one" }, content: [{ type: "text", text: "private answer" }] },
    { type: "assistant", time: { created: 300 }, model: { providerID: "acme", id: "two" }, retry: { attempt: 1 }, content: [
      { type: "tool", state: { status: "error", error: { message: "private tool error" } } },
      { type: "text", text: "private final answer" },
    ] },
    { type: "model-switched", time: { created: 350 } },
    { type: "idle", time: { created: 500 }, outcome: "succeeded" },
  ]
  const result = taskResult({ session: { model: { providerID: "acme", id: "two" } }, messages })
  assert.equal(result.key, "acme/two")
  assert.equal(result.ok, true)
  assert.equal(result.steps, 2)
  assert.equal(result.retries, 1)
  assert.equal(result.toolFailures, 1)
  assert.equal(result.switches, 1)
  assert.equal(result.latencyMs, 300)
  assert.ok(!JSON.stringify(result).includes("private"))
})

test("interrupted real tasks are not scored as model failures", () => {
  const result = taskResult({
    messages: [
      { type: "assistant", model: { providerID: "acme", id: "one" }, content: [] },
      { type: "idle", outcome: "interrupted", time: { created: 2 } },
    ],
  })
  assert.equal(result, undefined)
})

test("real-task reliability uses recent completed tasks", () => {
  const health = emptyHealth()
  recordTask(health, "acme/one", { ok: true, outcome: "succeeded", steps: 2, retries: 0, toolFailures: 0, switches: 0, latencyMs: 100 })
  recordTask(health, "acme/one", { ok: false, outcome: "failed", steps: 4, retries: 1, toolFailures: 1, switches: 1, latencyMs: 300 })
  const stats = taskReliability(health, "acme/one")
  assert.equal(stats.samples, 2)
  assert.equal(stats.score, 50)
  assert.equal(stats.avgSteps, 3)
  assert.equal(stats.retryRate, 0.5)
  assert.equal(stats.toolFailureRate, 0.5)
  assert.equal(taskReport(health)[0].key, "acme/one")
  assert.equal(qualityReport(health)[0].realTasks.score, 50)
})

test("account config stores env names, never key values", () => {
  const dir = mkdtempSync(join(tmpdir(), "lifeguard-accounts-"))
  const path = join(dir, "accounts.json")
  try {
    let config = loadAccountConfig(path)
    config = addAccount(config, "openrouter", { id: "main", env: "OPENROUTER_API_KEY" }, path)
    const text = JSON.stringify(config)
    assert.ok(text.includes("OPENROUTER_API_KEY"))
    assert.ok(!text.includes("sk-or-"))
    const removed = removeAccount(config, "openrouter", "main", path)
    assert.deepEqual(removed.providers, {})
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("account selection rotates and skips missing, cooling and empty accounts", () => {
  const config = {
    providers: {
      openrouter: [
        { id: "a", env: "KEY_A" },
        { id: "b", env: "KEY_B" },
        { id: "c", env: "KEY_C" },
      ],
    },
  }
  const state = { providers: { openrouter: { cursor: 0, accounts: {
    b: { cooldownUntil: new Date(Date.now() + 60_000).toISOString() },
    c: { remaining: 0 },
  } } } }
  const env = { KEY_A: "secret-a", KEY_B: "secret-b", KEY_C: "secret-c" }
  const first = selectAccount(config, state, "openrouter", { env })
  assert.equal(first.account.id, "a")
  assert.equal(first.key, "secret-a")
  assert.equal(selectAccount(config, state, "openrouter", { env }).account.id, "a")
})

test("account status records quota and cooldown", () => {
  const state = { providers: {} }
  recordAccountStatus(state, "openrouter", "main", { ok: true, remaining: 12.5, used: 2.5, limit: 15 })
  assert.equal(state.providers.openrouter.accounts.main.remaining, 12.5)
  recordAccountStatus(state, "openrouter", "main", { ok: false, reason: "status-429", cooldownUntil: "2026-11-29T11:00:00.000Z" })
  assert.equal(state.providers.openrouter.accounts.main.cooldownUntil, "2026-11-29T11:00:00.000Z")
})

test("OpenRouter quota response is normalized", async () => {
  const result = await fetchOpenRouterQuota("secret", {
    fetchImpl: async (_url, options) => {
      assert.equal(options.headers.Authorization, "Bearer secret")
      return { ok: true, json: async () => ({ data: { credits: { total_credits: 20, total_usage: 7.5 } } }) }
    },
  })
  assert.deepEqual(result, { ok: true, remaining: 12.5, used: 7.5, limit: 20, resetAt: null, retryAfterMs: null })
})

test("generic quota endpoint supports remaining and reset fields", async () => {
  const result = await fetchGenericQuota({
    endpoint: "https://example.com/usage",
    key: "secret",
    fetchImpl: async () => ({ ok: true, json: async () => ({ remaining: 5, resetAt: "2026-11-29T12:00:00.000Z" }) }),
  })
  assert.equal(result.remaining, 5)
  assert.equal(result.resetAt, "2026-11-29T12:00:00.000Z")
})

test("quota normalization computes remaining from limit and usage", () => {
  assert.equal(normalizeQuota({ limit: 10, used: 3 }).remaining, 7)
  assert.equal(normalizeQuota({ remaining: 0 }).remaining, 0)
})

test("benchmark packs are deterministic and weighted", () => {
  assert.deepEqual(PACKS.basic, ["text", "json"])
  assert.deepEqual(PACKS.reasoning, ["text", "json", "arithmetic", "sequence", "negation", "constraint", "probability"])
  assert.deepEqual(PACKS.coding, ["text", "json", "off-by-one", "null-guard", "async-error"])
  assert.equal(CASES.json.weight, 2)
  assert.equal(CASES.tools.weight, 3)
})

test("benchmark gives a perfect score when every case passes", async () => {
  const adapter = {
    async test(_model, { prompt }) {
      if (prompt.includes('"items"')) return { ok: true, text: '{"ok":true,"marker":"LG_BENCH_OK","items":[1,2,3]}', latencyMs: 10 }
      if (prompt.includes("17 * 23")) return { ok: true, text: "391", latencyMs: 10 }
      if (prompt.includes("2, 3, 5, 8, 13")) return { ok: true, text: "21", latencyMs: 10 }
      if (prompt.includes("glip")) return { ok: true, text: "no", latencyMs: 10 }
      if (prompt.includes("Who finishes second")) return { ok: true, text: "B", latencyMs: 10 }
      if (prompt.includes("probability their sum is 7")) return { ok: true, text: "1/6", latencyMs: 10 }
      return { ok: true, text: "LG_BENCH_OK", latencyMs: 10 }
    },
  }
  const report = await runBenchmark({ adapter, model: { key: "acme/one" }, pack: "reasoning" })
  assert.equal(report.ok, true)
  assert.equal(report.score, 100)
  assert.equal(report.earned, report.possible)
})

test("benchmark keeps liveness separate from a low quality score", async () => {
  const adapter = {
    async test(_model, { prompt }) {
      if (prompt.includes('"items"')) return { ok: true, text: "not json", latencyMs: 10 }
      return { ok: true, text: "LG_BENCH_OK", latencyMs: 10 }
    },
  }
  const report = await runBenchmark({ adapter, model: { key: "acme/one" }, pack: "basic" })
  assert.equal(report.ok, true)
  assert.equal(report.score, 33)
})

test("coding benchmark validates fixes without executing generated code", async () => {
  const adapter = {
    async test(_model, { prompt }) {
      if (prompt.includes("sum from 1 through n")) return { ok: true, text: JSON.stringify({ code: "function sumTo(n) { let sum = 0; for (let i = 1; i <= n; i++) sum += i; return sum; }" }) }
      if (prompt.includes("null or undefined")) return { ok: true, text: JSON.stringify({ code: "function first(items) { if (!Array.isArray(items)) return null; return items[0]; }" }) }
      if (prompt.includes("malformed JSON")) return { ok: true, text: JSON.stringify({ code: "async function loadJSON(url) { try { const response = await fetch(url); if (!response.ok) return null; return await response.json(); } catch { return null; } }" }) }
      if (prompt.includes('"items"')) return { ok: true, text: '{"ok":true,"marker":"LG_BENCH_OK","items":[1,2,3]}' }
      return { ok: true, text: "LG_BENCH_OK" }
    },
  }
  const report = await runBenchmark({ adapter, model: { key: "acme/one" }, pack: "coding" })
  assert.equal(report.score, 100)
  assert.equal(report.cases.length, 5)
})

test("a provider failure stops a benchmark immediately", async () => {
  const adapter = { async test() { return { ok: false, reason: "status-429" } } }
  const report = await runBenchmark({ adapter, model: { key: "acme/one" }, pack: "reasoning" })
  assert.equal(report.ok, false)
  assert.equal(report.score, 0)
  assert.equal(report.cases.length, 1)
  assert.equal(report.cases[0].providerFailure, true)
})

test("health stores benchmark results without marking a live model dead", () => {
  const health = emptyHealth("test")
  record(health, "acme/one", {
    ok: true,
    reason: "benchmark:basic",
    benchmarks: { pack: "basic", score: 33, earned: 1, possible: 3, cases: [] },
  })
  assert.equal(health.models["acme/one"].ok, true)
  assert.equal(health.models["acme/one"].benchmarks.score, 33)
})

test("public benchmark data is cached, normalized and conservatively matched", async () => {
  const previousHome = process.env.LIFEGUARD_HOME
  const dir = mkdtempSync(join(tmpdir(), "lifeguard-public-"))
  process.env.LIFEGUARD_HOME = dir
  const at = Date.parse("2026-11-29T12:00:00.000Z")
  const swe = {
    leaderboards: [
      { name: "Verified", results: [
        { name: "Acme Coder 1 (high)", model_display: "Acme Coder 1", agent: "mini-SWE-agent", resolved: 72.5, date: "2026-02-01", checked: true, "mini-swe-agent_version": "2.0" },
        { name: "Other Agent + Acme Coder 1", model_display: "Acme Coder 1", agent: "Other", resolved: 99, date: "2026-02-01" },
      ] },
    ],
  }
  const lcb = {
    models: [{ model_name: "acme-coder-1", model_repr: "Acme-Coder-1", model_style: "Chat", link: "https://example.com/model" }],
    performances: [
      { model: "Acme-Coder-1", "pass@1": 80, date: at - 86_400_000 },
      { model: "Acme-Coder-1", "pass@1": 100, date: at },
    ],
  }
  try {
    const data = await loadPublicBenchmarks({
      force: true,
      now: () => at,
      fetchImpl: async (url) => ({
        ok: true,
        text: async () => JSON.stringify(url.includes("SWE-bench") ? swe : lcb),
      }),
    })
    assert.equal(data.sources["swe-bench-verified-bash"].length, 1)
    assert.equal(data.sources["livecodebench-code-generation"][0].score, 90)
    assert.equal(existsSync(publicBenchmarksCachePath()), true)
    const report = comparePublicBenchmarks({ model: { key: "acme/coder-1", name: "Acme Coder 1", id: "coder-1" }, data })
    assert.equal(report.matches.length, 2)
    assert.equal(report.ambiguous.length, 0)
    assert.equal(selectPublicScore(report, "swe-bench-verified-bash").score, 72.5)
    assert.equal(selectPublicScore(report, "livecodebench-code-generation").score, 90)
    assert.throws(() => comparePublicBenchmarks({ model: {}, data, source: "missing" }), /unknown public benchmark/)
  } finally {
    if (previousHome === undefined) delete process.env.LIFEGUARD_HOME
    else process.env.LIFEGUARD_HOME = previousHome
    rmSync(dir, { recursive: true, force: true })
  }
})

test("ambiguous public benchmark matches require an explicit model name", () => {
  const data = {
    fetchedAt: "2026-11-29T12:00:00.000Z",
    stale: false,
    source: "network",
    sources: {
      "swe-bench-verified-bash": [
        { modelName: "Acme Coder (high)", displayName: "Acme Coder", score: 70, samples: 500, date: "2026-02-01" },
        { modelName: "Acme Coder (medium)", displayName: "Acme Coder", score: 60, samples: 500, date: "2026-02-01" },
      ],
      "livecodebench-code-generation": [],
    },
  }
  const model = { key: "acme/coder", name: "Acme Coder", id: "coder" }
  const report = comparePublicBenchmarks({ model, data })
  assert.deepEqual(report.ambiguous, ["swe-bench-verified-bash"])
  assert.equal(selectPublicScore(report, "swe-bench-verified-bash"), null)
  const explicit = comparePublicBenchmarks({ model, data, benchmarkModel: "Acme Coder (high)" })
  assert.equal(explicit.matches.length, 1)
  assert.equal(explicit.matches[0].matchType, "manual")
})

test("public benchmark reports can be stored without changing liveness", () => {
  const health = emptyHealth("test")
  record(health, "acme/one", { ok: true, reason: "ok" })
  recordPublicBenchmarks(health, "acme/one", { fetchedAt: "2026-11-29T12:00:00.000Z", stale: false, matches: [], ambiguous: [] })
  assert.equal(health.models["acme/one"].ok, true)
  assert.equal(health.models["acme/one"].publicBenchmarks.stale, false)
  assert.ok(health.models["acme/one"].publicBenchmarks.checkedAt)
})

test("default policy allows a tool-capable model", () => {
  const result = evaluatePolicy({ policy: defaultPolicy(), model: { key: "acme/one", providerID: "acme", tools: true, free: true } })
  assert.equal(result.allowed, true)
  assert.deepEqual(result.violations, [])
})

test("policy enforces provider/model deny lists and allowlists", () => {
  const model = { key: "acme/one", providerID: "acme", tools: true, free: true }
  const denied = evaluatePolicy({ policy: { ...defaultPolicy(), denyProviders: ["acme"] }, model })
  assert.ok(denied.violations.some((entry) => entry.code === "provider-denied"))
  const notAllowed = evaluatePolicy({ policy: { ...defaultPolicy(), allowModels: ["other/*"] }, model })
  assert.ok(notAllowed.violations.some((entry) => entry.code === "model-not-allowed"))
  const wildcardAllowed = evaluatePolicy({ policy: { ...defaultPolicy(), allowModels: ["acme/*"] }, model })
  assert.equal(wildcardAllowed.allowed, true)
})

test("policy quality floor rejects unknown and low scores", () => {
  const model = { key: "acme/one", providerID: "acme", tools: true, free: true }
  const unknown = evaluatePolicy({ policy: { ...defaultPolicy(), qualityFloor: 70 }, model, health: emptyHealth() })
  assert.ok(unknown.violations.some((entry) => entry.code === "quality-unknown"))
  const health = emptyHealth()
  health.models["acme/one"] = { benchmarks: { score: 55 } }
  const low = evaluatePolicy({ policy: { ...defaultPolicy(), qualityFloor: 70 }, model, health })
  assert.ok(low.violations.some((entry) => entry.code === "quality-below-floor"))
})

test("policy can enforce public benchmark and real-task quality floors", () => {
  const model = { key: "acme/one", providerID: "acme", tools: true, free: true }
  const health = emptyHealth()
  health.models["acme/one"] = {
    publicBenchmarks: {
      fetchedAt: new Date().toISOString(),
      stale: false,
      matches: [{ benchmark: "swe-bench-verified-bash", modelName: "Acme One", score: 80, date: "2026-02-01" }],
    },
    tasks: Array.from({ length: 5 }, (_, index) => ({
      ok: index < 4,
      outcome: index < 4 ? "succeeded" : "failed",
      at: new Date(Date.now() - index * 1_000).toISOString(),
      steps: 2,
      retries: 0,
      toolFailures: 0,
      switches: 0,
      latencyMs: 100,
    })),
  }
  const allowed = evaluatePolicy({
    policy: { ...defaultPolicy(), publicQualityFloor: 75, taskQualityFloor: 70 },
    model,
    health,
  })
  assert.equal(allowed.allowed, true)
  const lowPublic = evaluatePolicy({
    policy: { ...defaultPolicy(), publicQualityFloor: 85 },
    model,
    health,
  })
  assert.ok(lowPublic.violations.some((entry) => entry.code === "public-quality-below-floor"))
  const lowTask = evaluatePolicy({
    policy: { ...defaultPolicy(), taskQualityFloor: 90 },
    model,
    health,
  })
  assert.ok(lowTask.violations.some((entry) => entry.code === "task-quality-below-floor"))
  const unknownTask = evaluatePolicy({
    policy: { ...defaultPolicy(), taskQualityFloor: 70, taskMinSamples: 10 },
    model,
    health,
  })
  assert.ok(unknownTask.violations.some((entry) => entry.code === "task-quality-unknown"))
})

test("budget blocks paid models but never free models", () => {
  const paid = { key: "acme/paid", providerID: "acme", tools: true, free: false }
  const free = { key: "acme/free", providerID: "acme", tools: true, free: true }
  const policy = { ...defaultPolicy(), maxMonthlyUsd: 10 }
  assert.ok(evaluatePolicy({ policy, model: paid, monthlySpend: 10 }).violations.some((entry) => entry.code === "budget-exhausted"))
  assert.equal(evaluatePolicy({ policy, model: free, monthlySpend: 10 }).allowed, true)
})

test("free-only windows handle overnight ranges", () => {
  const paid = { key: "acme/paid", providerID: "acme", tools: true, free: false }
  const policy = { ...defaultPolicy(), timezone: "UTC", freeOnlyHours: [{ start: "22:00", end: "06:00" }] }
  const night = evaluatePolicy({ policy, model: paid, now: new Date("2026-11-29T23:00:00.000Z") })
  const noon = evaluatePolicy({ policy, model: paid, now: new Date("2026-11-29T12:00:00.000Z") })
  assert.equal(night.allowed, true)
  assert.ok(noon.violations.some((entry) => entry.code === "outside-free-hours"))
})

test("policy requires tools when configured", () => {
  const result = evaluatePolicy({
    policy: { ...defaultPolicy(), requireTools: true },
    model: { key: "acme/no-tools", providerID: "acme", tools: false, free: true },
  })
  assert.ok(result.violations.some((entry) => entry.code === "tools-required"))
})

test("policy config round-trips through disk", () => {
  const dir = mkdtempSync(join(tmpdir(), "lifeguard-policy-"))
  const path = join(dir, "policy.json")
  try {
    const saved = savePolicy({ ...defaultPolicy(), maxMonthlyUsd: 12, qualityFloor: 75 }, path)
    assert.equal(saved.maxMonthlyUsd, 12)
    assert.equal(loadPolicy(path).qualityFloor, 75)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("shadow skips a policy-denied model", () => {
  const models = [
    { key: "acme/denied", providerID: "acme", tools: true, free: false, output: 1, context: 1000 },
    { key: "other/free", providerID: "other", tools: true, free: true, output: 0, context: 1000 },
  ]
  const report = shadow({
    chain: ["acme/denied", "other/free"],
    models,
    policy: { ...defaultPolicy(), denyProviders: ["acme"] },
  })
  assert.equal(report.selected.key, "other/free")
  assert.ok(report.skipped[0].reasons.includes("policy-provider-denied"))
})

test("alias resolver prefers exact IDs, then explicit aliases, then canonical IDs", () => {
  const models = [
    { key: "new/one", canonicalModelID: "canonical/one" },
    { key: "new/two", canonicalModelID: "canonical/one" },
  ]
  assert.equal(resolveAlias("new/one", { models }).source, "exact")
  assert.equal(resolveAlias("old/one", { models, aliases: { aliases: { "old/one": "new/one" } } }).resolved, "new/one")
  assert.equal(resolveAlias("canonical/one", { models }).source, "ambiguous")
  assert.equal(resolveAlias("missing/one", { models }).resolved, null)
})

test("alias config round-trips through disk", () => {
  const dir = mkdtempSync(join(tmpdir(), "lifeguard-alias-"))
  const path = join(dir, "aliases.json")
  try {
    const config = addAlias(defaultAliases(), "old/one", "new/one", path)
    const saved = saveAliases(config, path)
    assert.equal(loadAliases(path).aliases["old/one"], "new/one")
    assert.equal(saved.version, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("health sync merges observations and keeps the newest verdict", () => {
  const local = emptyHealth("opencode")
  local.checkedAt = "2026-11-29T10:00:00.000Z"
  local.models["acme/one"] = {
    ok: true,
    checkedAt: "2026-11-29T10:00:00.000Z",
    observations: [{ ok: true, at: "2026-11-29T10:00:00.000Z", latencyMs: 100 }],
  }
  const remote = emptyHealth("opencode")
  remote.checkedAt = "2026-11-29T11:00:00.000Z"
  remote.models["acme/one"] = {
    ok: false,
    reason: "status-429",
    checkedAt: "2026-11-29T11:00:00.000Z",
    observations: [{ ok: false, at: "2026-11-29T11:00:00.000Z", latencyMs: 200 }],
  }
  const merged = mergeHealth(local, remote)
  assert.equal(merged.models["acme/one"].ok, false)
  assert.equal(merged.models["acme/one"].observations.length, 2)
  assert.equal(merged.checkedAt, "2026-11-29T11:00:00.000Z")
})

test("health sync merges real tasks and keeps the newest public benchmark report", () => {
  const local = emptyHealth("opencode")
  local.models["acme/one"] = {
    ok: true,
    checkedAt: "2026-11-29T10:00:00.000Z",
    tasks: [{ ok: true, at: "2026-11-29T10:00:00.000Z", outcome: "succeeded" }],
    publicBenchmarks: { checkedAt: "2026-11-29T10:00:00.000Z", matches: [] },
  }
  const remote = emptyHealth("opencode")
  remote.models["acme/one"] = {
    ok: true,
    checkedAt: "2026-11-29T11:00:00.000Z",
    tasks: [{ ok: false, at: "2026-11-29T11:00:00.000Z", outcome: "failed" }],
    publicBenchmarks: { checkedAt: "2026-11-29T11:00:00.000Z", matches: [{ benchmark: "swe-bench-verified-bash", score: 80 }] },
  }
  const merged = mergeHealth(local, remote)
  assert.equal(merged.models["acme/one"].tasks.length, 2)
  assert.equal(merged.models["acme/one"].publicBenchmarks.matches[0].score, 80)
})

test("sync config stores machine identity but no endpoint or token", () => {
  const dir = mkdtempSync(join(tmpdir(), "lifeguard-sync-"))
  const path = join(dir, "sync.json")
  try {
    const saved = saveSyncConfig({ ...defaultSyncConfig(), machineID: "laptop", harnesses: ["opencode"] }, path)
    const text = JSON.stringify(saved)
    assert.equal(loadSyncConfig(path).machineID, "laptop")
    assert.ok(!text.includes("http"))
    assert.ok(!text.includes("Bearer"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("rate limiter expires buckets and caps concurrency", () => {
  const limiter = createRateLimiter({ limit: 2, windowMs: 10, maxBuckets: 2 })
  assert.equal(limiter.check("a"), false)
  assert.equal(limiter.check("a"), false)
  assert.equal(limiter.check("a"), true)
  assert.equal(limiter.check("b"), false)
  assert.equal(limiter.check("c"), false)
  assert.ok(limiter.size() <= 2)
})

test("aggregator rejects oversized bodies without killing the server", async () => {
  const aggregator = createAggregator({ maxBytes: 32, rateLimit: 0 })
  const server = createServer(aggregator.handler)
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const response = await fetch(`${base}/v1/feeds`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ large: "x".repeat(100) }) })
    assert.equal(response.status, 413)
    assert.equal((await fetch(`${base}/health`)).status, 200)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test("private sync rejects non-JSON posts", async () => {
  const sync = createPrivateSync({ token: "secret", rateLimit: 0 })
  const server = createServer(sync.handler)
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const response = await fetch(`${base}/v1/private/health?harness=opencode`, {
      method: "POST",
      headers: { Authorization: "Bearer secret", "Content-Type": "text/plain" },
      body: "{}",
    })
    assert.equal(response.status, 415)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test("private sync server requires a token and merges pushed health", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lifeguard-private-sync-"))
  const file = join(dir, "store.json")
  const sync = createPrivateSync({ file, token: "secret" })
  const server = createServer(sync.handler)
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const denied = await fetch(`${base}/v1/private/health?harness=opencode`)
    assert.equal(denied.status, 401)
    const health = emptyHealth("opencode")
    health.models["acme/one"] = { ok: true, checkedAt: "2026-11-29T10:00:00.000Z" }
    const pushed = await fetch(`${base}/v1/private/health?harness=opencode`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer secret" },
      body: JSON.stringify({ machineID: "laptop", harness: "opencode", health }),
    })
    assert.equal(pushed.status, 202)
    const pulled = await fetch(`${base}/v1/private/health?harness=opencode`, { headers: { Authorization: "Bearer secret" } })
    const body = await pulled.json()
    assert.equal(body.health.models["acme/one"].ok, true)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

test("private sync server rejects prototype-polluting harness IDs", async () => {
  const sync = createPrivateSync({ token: "secret" })
  const server = createServer(sync.handler)
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const response = await fetch(`${base}/v1/private/health?harness=opencode`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer secret" },
      body: JSON.stringify({ machineID: "laptop", harness: "__proto__", health: { models: {} } }),
    })
    assert.equal(response.status, 400)
    assert.equal(Object.getPrototypeOf(sync.store().harnesses), Object.prototype)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test("health sync ignores prototype-polluting model keys", () => {
  const local = emptyHealth("test")
  const remote = JSON.parse('{"version":3,"harness":"test","models":{"__proto__":{"ok":true},"acme/one":{"ok":true}}}')
  const merged = mergeHealth(local, remote)
  assert.deepEqual(Object.keys(merged.models), ["acme/one"])
  assert.equal(Object.getPrototypeOf(merged.models), Object.prototype)
})

test("composite action passes inputs through env and invokes the source script", () => {
  const action = readFileSync(new URL("../action.yml", import.meta.url), "utf8")
  assert.match(action, /LIFEGUARD_ARGS: \$\{\{ inputs\.args \}\}/)
  assert.match(action, /node "\$ACTION_PATH\/bin\/lifeguard\.mjs"/)
  assert.equal(action.includes("${{ inputs.args }}'"), false)
})
test("health paths reject traversal and updates are atomic", async () => {
  const previousHome = process.env.LIFEGUARD_HOME
  const dir = mkdtempSync(join(tmpdir(), "lifeguard-health-"))
  process.env.LIFEGUARD_HOME = dir
  try {
    assert.throws(() => defaultPath("../../../tmp/x"), /invalid harness/)
    const path = join(dir, "health-test.json")
    updateHealth(path, (health) => record(health, "acme/one", { ok: true, reason: "ok" }))
    updateHealth(path, (health) => record(health, "acme/two", { ok: false, reason: "status-429" }))
    const loaded = JSON.parse(readFileSync(path, "utf8"))
    assert.deepEqual(Object.keys(loaded.models), ["acme/one", "acme/two"])
    assert.equal(readdirSync(dir).some((name) => name.includes(".tmp-")), false)

    writeFileSync(path, "{broken")
    const recovered = updateHealth(path, (health) => record(health, "acme/three", { ok: true }))
    assert.deepEqual(Object.keys(recovered.models), ["acme/three"])
    assert.ok(readdirSync(dir).some((name) => name.includes(".broken-")))
  } finally {
    if (previousHome === undefined) delete process.env.LIFEGUARD_HOME
    else process.env.LIFEGUARD_HOME = previousHome
    rmSync(dir, { recursive: true, force: true })
  }
})

test("aggregator refuses a non-loopback bind without a token", () => {
  const previousHost = process.env.HOST
  const previousToken = process.env.LIFEGUARD_AGGREGATOR_TOKEN
  process.env.HOST = "0.0.0.0"
  delete process.env.LIFEGUARD_AGGREGATOR_TOKEN
  try {
    assert.throws(() => startAggregator(), /requires LIFEGUARD_AGGREGATOR_TOKEN/)
  } finally {
    if (previousHost === undefined) delete process.env.HOST
    else process.env.HOST = previousHost
    if (previousToken === undefined) delete process.env.LIFEGUARD_AGGREGATOR_TOKEN
    else process.env.LIFEGUARD_AGGREGATOR_TOKEN = previousToken
  }
})

test("dashboard serves HTML and a read-only overview", async () => {
  const previousHome = process.env.LIFEGUARD_HOME
  const dir = mkdtempSync(join(tmpdir(), "lifeguard-dashboard-"))
  process.env.LIFEGUARD_HOME = dir
  const health = emptyHealth("test")
  health.models["acme/one"] = { ok: true, checkedAt: "2026-11-29T10:00:00.000Z", detail: "private-provider-detail" }
  const { save } = await import("../src/health.mjs")
  save(join(dir, "health-test.json"), health)
  const server = createServer(createDashboard({
    harness: "test",
    catalogOptions: { force: true, fetchImpl: fakeCatalogFetch },
  }))
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const html = await fetch(base)
    assert.equal(html.status, 200)
    assert.match(await html.text(), /model-lifeguard dashboard/)
    const overview = await (await fetch(`${base}/api/overview`)).json()
    assert.equal(overview.harness, "test")
    assert.equal(overview.health.summary.total, 1)
    assert.ok(Array.isArray(overview.doctor.issues))
    assert.ok(Array.isArray(overview.quality))
    assert.equal(overview.catalog.available, true)
    assert.equal(overview.catalog.stale, false)
    assert.equal(JSON.stringify(overview).includes("private-provider-detail"), false)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    if (previousHome === undefined) delete process.env.LIFEGUARD_HOME
    else process.env.LIFEGUARD_HOME = previousHome
    rmSync(dir, { recursive: true, force: true })
  }
})

test("dashboard token protects the API", async () => {
  const previousHome = process.env.LIFEGUARD_HOME
  const dir = mkdtempSync(join(tmpdir(), "lifeguard-dashboard-"))
  process.env.LIFEGUARD_HOME = dir
  const server = createServer(createDashboard({
    harness: "test",
    token: "secret",
    allowQueryToken: true,
    catalogOptions: { force: true, fetchImpl: fakeCatalogFetch },
  }))
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const denied = await fetch(`${base}/api/overview`)
    assert.equal(denied.status, 401)
    assert.match(denied.headers.get("content-type"), /^application\/json/)
    assert.equal(denied.headers.get("www-authenticate"), "Bearer")
    const allowed = await fetch(`${base}/api/overview?token=secret`)
    assert.equal(allowed.status, 200)
    assert.equal(allowed.headers.get("referrer-policy"), "no-referrer")
    assert.match(allowed.headers.get("content-security-policy"), /default-src 'self'/)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    if (previousHome === undefined) delete process.env.LIFEGUARD_HOME
    else process.env.LIFEGUARD_HOME = previousHome
    rmSync(dir, { recursive: true, force: true })
  }
})

test("dashboard returns 200 with a partial overview when the catalog is unavailable", async () => {
  const previousHome = process.env.LIFEGUARD_HOME
  const dir = mkdtempSync(join(tmpdir(), "lifeguard-dashboard-"))
  process.env.LIFEGUARD_HOME = dir
  const server = createServer(createDashboard({
    harness: "test",
    catalogOptions: { force: true, fetchImpl: async () => { throw new Error("offline") } },
  }))
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const response = await fetch(`${base}/api/overview`)
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.catalog.available, false)
    assert.equal(body.catalog.fetchedAt, null)
    assert.ok(body.doctor.issues.some((issue) => issue.code === "catalog-unavailable"))
    assert.equal(body.drift.skipped, "catalog unavailable")
    const html = await (await fetch(base)).text()
    assert.match(html, /catalog-banner/)
    assert.match(html, /Katalog nedostupný/)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    if (previousHome === undefined) delete process.env.LIFEGUARD_HOME
    else process.env.LIFEGUARD_HOME = previousHome
    rmSync(dir, { recursive: true, force: true })
  }
})

test("bearer comparison accepts the token and rejects wrong schemes", () => {
  assert.equal(checkBearer("Bearer correct-token", "correct-token"), true)
  assert.equal(checkBearer("Bearer wrong-token", "correct-token"), false)
  assert.equal(checkBearer("Basic correct-token", "correct-token"), false)
  assert.equal(checkBearer(undefined, "correct-token"), false)
  assert.equal(checkSecret("a", "a-very-different-length-secret"), false)
})

test("probe lock is exclusive and owner-aware", () => {
  const dir = mkdtempSync(join(tmpdir(), "lifeguard-lock-"))
  const path = join(dir, "probe.lock")
  try {
    const owner = acquire(path)
    assert.equal(isLocked(path), true)
    assert.throws(() => acquire(path), (error) => error.code === "EEXIST")
    assert.equal(release(path, "wrong-owner"), false)
    assert.equal(isLocked(path), true)
    assert.equal(release(path, owner), true)
    assert.equal(isLocked(path), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("abandoned lock cleanup keeps live processes and removes dead ones", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lifeguard-lock-"))
  const path = join(dir, "probe.lock")
  try {
    const liveOwner = acquire(path)
    assert.equal(clearIfAbandoned(0, path), false)
    assert.equal(release(path, liveOwner), true)

    const deadOwner = "dead-owner"
    const { writeFileSync } = await import("node:fs")
    writeFileSync(path, JSON.stringify({ pid: 999_999_999, owner: deadOwner, at: new Date().toISOString() }))
    assert.equal(clearIfAbandoned(0, path), true)
    assert.equal(isLocked(path), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("feed payloads round timestamps and clamp future reports", () => {
  const payload = sanitizeFeedPayload({
    schema: "model-lifeguard.feed/v1",
    generatedAt: "2026-11-28T16:23:45.000Z",
    models: [{
      providerID: "acme",
      modelID: "one",
      ok: true,
      checkedAt: "9999-01-01T00:00:00.000Z",
      samples: 1,
      successRate: 1,
    }],
  }, { now: "2026-11-28T16:00:00.000Z" })
  assert.equal(payload.generatedAt, "2026-11-28T16:00:00.000Z")
  assert.equal(payload.models[0].checkedAt, "2026-11-28T16:00:00.000Z")
})

test("drift reports a move from free to paid", () => {
  const before = makeSnapshot([{ key: "acme/one", input: 0, output: 0, context: 1000, tools: true, released: 0 }])
  const after = makeSnapshot([{ key: "acme/one", input: 1, output: 2, context: 1000, tools: true, released: 0 }])
  const report = compareSnapshots(before, after)
  assert.equal(report.changed.length, 1)
  assert.ok(report.changed[0].changes.some((entry) => entry.percent === 100))
})

test("future-dated and empty catalog caches are ignored", async () => {
  const previousHome = process.env.LIFEGUARD_HOME
  const dir = mkdtempSync(join(tmpdir(), "lifeguard-catalog-"))
  process.env.LIFEGUARD_HOME = dir
  try {
    writeFileSync(catalogCachePath(), JSON.stringify({ fetchedAt: "9999-01-01T00:00:00.000Z", data: { acme: { models: {} } } }))
    await assert.rejects(catalog({ force: true, fetchImpl: async () => { throw new Error("offline") } }), /catalog-unavailable/)
    writeFileSync(catalogCachePath(), JSON.stringify({ fetchedAt: new Date().toISOString(), data: {} }))
    await assert.rejects(catalog({ force: true, fetchImpl: async () => { throw new Error("offline") } }), /catalog-unavailable/)
  } finally {
    if (previousHome === undefined) delete process.env.LIFEGUARD_HOME
    else process.env.LIFEGUARD_HOME = previousHome
    rmSync(dir, { recursive: true, force: true })
  }
})

test("invalid policy timezone is a violation, not an exception", () => {
  const result = evaluatePolicy({
    policy: { ...defaultPolicy(), timezone: "Not/AZone" },
    model: { key: "acme/one", providerID: "acme", tools: true, free: true },
    health: emptyHealth(),
  })
  assert.equal(result.allowed, false)
  assert.ok(result.violations.some((entry) => entry.code === "policy-invalid-timezone"))
})

test("policy save rejects invalid timezone and free hours", () => {
  const dir = mkdtempSync(join(tmpdir(), "lifeguard-policy-"))
  const path = join(dir, "policy.json")
  try {
    assert.throws(() => savePolicy({ ...defaultPolicy(), timezone: "Not/AZone" }, path), /timezone/)
    assert.throws(() => savePolicy({ ...defaultPolicy(), freeOnlyHours: [{ start: "x", end: "y" }] }, path), /free-only/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("account selection rotates across all usable accounts", () => {
  const config = { providers: { acme: [
    { id: "a", env: "KEY_A" }, { id: "b", env: "KEY_B" }, { id: "c", env: "KEY_C" },
  ] } }
  const state = { providers: {} }
  const env = { KEY_A: "a", KEY_B: "b", KEY_C: "c" }
  const first = selectAccount(config, state, "acme", { env })
  const second = selectAccount(config, state, "acme", { env })
  const third = selectAccount(config, state, "acme", { env })
  assert.deepEqual([first.account.id, second.account.id, third.account.id], ["a", "b", "c"])
})

test("bearer comparison accepts lowercase scheme", () => {
  assert.equal(checkBearer("bearer secret", "secret"), true)
})

test("MCP advertises the package version and drift reads never seed a baseline", async () => {
  const response = await handleRequest({ jsonrpc: "2.0", id: 1, method: "initialize" })
  const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version
  assert.equal(response.result.serverInfo.version, version)
  const calls = []
  await handleRequest(
    { jsonrpc: "2.0", id: 2, method: "resources/read", params: { uri: "lifeguard://drift" } },
    { call: async (command, args) => { calls.push([command, args]); return { models: [] } } },
  )
  assert.deepEqual(calls, [["drift", ["--no-save-baseline"]]])
})

test("probe respects concurrency and retries inconclusive results", async () => {
  let inFlight = 0
  let maxInFlight = 0
  let attempts = 0
  const adapter = {
    async test(model) {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      attempts++
      await new Promise((resolve) => setTimeout(resolve, 5))
      inFlight--
      return model.key === "acme/two" && attempts < 3
        ? { ok: undefined, reason: "timeout" }
        : { ok: true, reason: "ok" }
    },
  }
  const models = ["acme/one", "acme/two", "acme/three", "acme/four", "acme/five"].map((key) => ({ key }))
  const results = await probe({ adapter, models, concurrency: 2, retries: 1 })
  assert.equal(maxInFlight, 2)
  assert.equal(Object.keys(results).length, 5)
  assert.equal(results["acme/two"].ok, true)
})

test("sync push and pull use injected fetch", async () => {
  const previousHome = process.env.LIFEGUARD_HOME
  const dir = mkdtempSync(join(tmpdir(), "lifeguard-sync-"))
  process.env.LIFEGUARD_HOME = dir
  writeFileSync(join(dir, "health-opencode.json"), JSON.stringify(emptyHealth("opencode")))
  const calls = []
  try {
    const pushed = await pushHealth({
      url: "https://sync.example.com",
      token: "secret",
      machineID: "laptop",
      harness: "opencode",
      fetchImpl: async (url, options) => { calls.push([url, options]); return { ok: true, status: 202 } },
    })
    assert.equal(pushed.ok, true)
    assert.match(calls[0][1].headers.Authorization, /^Bearer /)

    const pulled = await pullHealth({
      url: "https://sync.example.com",
      token: "secret",
      harness: "opencode",
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ health: { version: 3, harness: "opencode", checkedAt: "2026-11-29T10:00:00.000Z", models: { "acme/one": { ok: true } } } }),
      }),
    })
    assert.equal(pulled.ok, true)
    assert.equal(pulled.models, 1)
  } finally {
    if (previousHome === undefined) delete process.env.LIFEGUARD_HOME
    else process.env.LIFEGUARD_HOME = previousHome
    rmSync(dir, { recursive: true, force: true })
  }
})

test("non-loopback dashboard requires a token", () => {
  const previousHost = process.env.HOST
  const previousToken = process.env.LIFEGUARD_DASHBOARD_TOKEN
  process.env.HOST = "0.0.0.0"
  delete process.env.LIFEGUARD_DASHBOARD_TOKEN
  try {
    assert.throws(() => startDashboard(), /requires LIFEGUARD_DASHBOARD_TOKEN/)
  } finally {
    if (previousHost === undefined) delete process.env.HOST
    else process.env.HOST = previousHost
    if (previousToken === undefined) delete process.env.LIFEGUARD_DASHBOARD_TOKEN
    else process.env.LIFEGUARD_DASHBOARD_TOKEN = previousToken
  }
})

test("HTTP helpers enforce HTTPS and attach a timeout signal", async () => {  assert.throws(() => assertSecureUrl("http://example.com/feed"), /plaintext HTTP/)
  assert.equal(assertSecureUrl("https://example.com/feed").protocol, "https:")
  assert.equal(assertSecureUrl("http://127.0.0.1:8787").protocol, "http:")
  assert.equal(assertSecureUrl("http://example.com/feed", { allowInsecure: true }).protocol, "http:")
  let signal
  await fetchWithTimeout("https://example.com", {}, { timeoutMs: 1234, fetchImpl: async (_url, options) => { signal = options.signal; return { ok: true } } })
  assert.ok(signal instanceof AbortSignal)
})

test("feed publishing refuses plaintext remote endpoints before fetch", async () => {
  let called = false
  await assert.rejects(
    publishFeed({ models: [] }, { url: "http://example.com/feed", fetchImpl: async () => { called = true; return { ok: true } } }),
    /plaintext HTTP/,
  )
  assert.equal(called, false)
})

test("dashboard query token is allowed only when explicitly enabled", async () => {  const previousHome = process.env.LIFEGUARD_HOME
  const dir = mkdtempSync(join(tmpdir(), "lifeguard-dashboard-"))
  process.env.LIFEGUARD_HOME = dir
  const server = createServer(createDashboard({
    harness: "test",
    token: "secret",
    allowQueryToken: false,
    catalogOptions: { force: true, fetchImpl: fakeCatalogFetch },
  }))
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    assert.equal((await fetch(`${base}/api/overview?token=secret`)).status, 401)
    assert.equal((await fetch(`${base}/api/overview`, { headers: { Authorization: "Bearer secret" } })).status, 200)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    if (previousHome === undefined) delete process.env.LIFEGUARD_HOME
    else process.env.LIFEGUARD_HOME = previousHome
    rmSync(dir, { recursive: true, force: true })
  }
})
