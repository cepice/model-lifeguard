import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, readFileSync, rmSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createServer } from "node:http"
import { createAggregator } from "../server/aggregator.mjs"
import { diagnoseOpencodeConfig, repairOpencodeConfig, configuredChain } from "../src/opencode-config.mjs"
import { isTransportError, allowedFallbackTier } from "../src/fallback-guard.mjs"
import { retryAfterMs, restoreDecision } from "../src/fallback-restore.mjs"

const fixture = () => ({
  plugins: [{ package: "file:///C:/Users/example/Default%20Project/model-lifeguard/integrations/opencode-fallback", options: { chain: ["refuseless/a", "refuseless/b"] } }],
  providers: {
    refuseless: { settings: { baseURL: "http://127.0.0.1:8787/compat/refuseless/v1", apiKey: "{file:.secrets/refuseless-api-key}" }, models: { a: {} } },
    tokenharbor: { settings: { baseURL: "http://127.0.0.1:8787/compat/tokenharbor/v1" } },
    other: { settings: { baseURL: "http://127.0.0.1:9999/v1" } },
  },
})
function config(t, raw = fixture()) {
  const dir = mkdtempSync(join(tmpdir(), "lifeguard recovery "))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, "opencode.json")
  writeFileSync(path, JSON.stringify(raw))
  return { dir, path }
}
test("Windows file URL and single-provider outage diagnosed", () => {
  const raw = fixture()
  assert.deepEqual(configuredChain(raw), ["refuseless/a", "refuseless/b"])
  assert.deepEqual(diagnoseOpencodeConfig(raw).map(i => i.code), [
    "unsupported-aggregator-endpoint", "unsupported-aggregator-endpoint", "single-provider-chain",
  ])
})
test("preview does not modify config; explicit repair backs up and preserves unrelated fields", t => {
  const { dir, path } = config(t)
  const before = readFileSync(path, "utf8")
  assert.equal(repairOpencodeConfig(path).changes.length, 2)
  assert.equal(readFileSync(path, "utf8"), before)
  assert.equal(readdirSync(dir).length, 1)
  const result = repairOpencodeConfig(path, { apply: true })
  assert.equal(readFileSync(result.backup, "utf8"), before)
  const expected = fixture()
  expected.providers.refuseless.settings.baseURL = "https://api.refuseless.com/v1"
  expected.providers.tokenharbor.settings.baseURL = "https://tokenharbor.ai/v1"
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), expected)
  assert.equal(repairOpencodeConfig(path, { apply: true }).backup, null)
  assert.equal(readdirSync(dir).length, 2)
})
test("alternate provider/options shape; custom proxies untouched", t => {
  const { path } = config(t, { provider: {
    tokenharbor: { options: { baseURL: "http://127.0.0.1:8787/compat/tokenharbor/v1/" } },
    refuseless: { options: { baseURL: "http://localhost:9000/v1" } },
  } })
  assert.equal(repairOpencodeConfig(path, { apply: true }).changes.length, 1)
  const raw = JSON.parse(readFileSync(path, "utf8"))
  assert.equal(raw.provider.tokenharbor.options.baseURL, "https://tokenharbor.ai/v1")
  assert.equal(raw.provider.refuseless.options.baseURL, "http://localhost:9000/v1")
})
test("invalid config fails closed", t => {
  const { dir, path } = config(t)
  writeFileSync(path, "{invalid")
  assert.throws(() => repairOpencodeConfig(path, { apply: true }), SyntaxError)
  assert.equal(readFileSync(path, "utf8"), "{invalid")
  assert.equal(readdirSync(dir).length, 1)
})
test("listening aggregator is not a working inference proxy", async t => {
  const server = createServer(createAggregator({ rateLimit: 0 }).handler)
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  const base = "http://127.0.0.1:" + server.address().port
  assert.equal((await fetch(base + "/health")).status, 200)
  assert.equal((await fetch(base + "/compat/tokenharbor/v1/chat/completions", { method: "POST", body: "{}" })).status, 404)
})
test("transport failure variants are recognized", () => {
  for (const error of [{ code: "ECONNREFUSED" }, { cause: { code: "ENOTFOUND" } }, { message: "Unable to connect" }, { code: "ECONNRESET" }, { code: "ETIMEDOUT" }]) assert.equal(isTransportError(error), true)
  assert.equal(isTransportError({ message: "user cancelled" }), false)
})
test("free mode never spends even under explicit paid opt-in", () => {
  assert.equal(allowedFallbackTier({ tier: "free", free: false, allowPaidFallbackFromFree: true }), false)
  assert.equal(allowedFallbackTier({ tier: "free", free: true }), true)
})
test("balanced free origin cannot silently become paid", () => {
  assert.equal(allowedFallbackTier({ tier: "balanced", free: false, freeOrigin: true }), false)
  assert.equal(allowedFallbackTier({ tier: "balanced", free: true, freeOrigin: true }), true)
  assert.equal(allowedFallbackTier({ tier: "balanced", free: false, freeOrigin: true, allowPaidFallbackFromFree: true }), true)
  assert.equal(allowedFallbackTier({ tier: "paid", free: true }), false)
})
test("provider reset headers set the cooldown", () => {
  const now = Date.parse("2026-12-17T12:00:00Z")
  assert.equal(retryAfterMs({ retryAfterMs: 5000 }, now), 5000)
  assert.equal(retryAfterMs({ response: { headers: { "retry-after": "120" } } }, now), 120000)
  assert.equal(retryAfterMs({ headers: { "Retry-After": "Thu, 17 Dec 2026 12:01:00 GMT" } }, now), 60000)
  assert.equal(retryAfterMs({ headers: { "x-ratelimit-reset": String(now / 1000 + 30) } }, now), 30000)
  assert.equal(retryAfterMs({}, now), undefined)
})
test("preferred model returns only after cooldown and never over a user pick", () => {
  const base = { preferred: "a/x", current: "b/y", switchedTo: "b/y", now: 1000 }
  assert.equal(restoreDecision({ ...base, blockedUntil: 2000 }).action, "wait")
  assert.equal(restoreDecision({ ...base, blockedUntil: 500 }).action, "restore")
  assert.equal(restoreDecision({ ...base, busy: true }).action, "wait")
  assert.equal(restoreDecision({ ...base, current: "c/z" }).action, "forget")
  assert.equal(restoreDecision({ ...base, current: "a/x" }).action, "forget")
  assert.equal(restoreDecision({ ...base, dead: true }).action, "wait")
  assert.equal(restoreDecision({ ...base, unavailable: true }).action, "wait")
  assert.equal(restoreDecision({ ...base, freeBlocked: true }).action, "wait")
  assert.equal(restoreDecision({ ...base, listed: false }).action, "wait")
  assert.equal(restoreDecision(base).action, "restore")
  assert.equal(restoreDecision({}).action, "forget")
})
