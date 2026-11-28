import assert from "node:assert/strict"
import test from "node:test"

import { classifyText, looksAnswered } from "../src/errors.mjs"
import { record, isDead, stale, summary, emptyHealth } from "../src/health.mjs"
import { discover } from "../src/discover.mjs"
import { flatten, looksFree } from "../src/catalog.mjs"
import { tally } from "../src/probe.mjs"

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

test("a timeout is inconclusive, not dead", () => {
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
