#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"

import { catalog, flatten, formatCost, looksFree } from "../src/catalog.mjs"
import { discover, verdict } from "../src/discover.mjs"
import { defaultPath, load, record, save, stale, summary } from "../src/health.mjs"
import { detect, get, known } from "../src/adapters/index.mjs"
import { acquire, clearIfAbandoned, release } from "../src/lock.mjs"
import { probe, tally } from "../src/probe.mjs"
import { runCanaries, suiteNames, SUITES } from "../src/canary.mjs"
import { doctor, formatIssue } from "../src/doctor.mjs"
import { explain, formatExplain } from "../src/explain.mjs"
import { reliabilityReport } from "../src/reliability.mjs"

const USAGE = `model-lifeguard — know what is alive, free and cheapest

Usage:
  lifeguard probe     [--harness <id>] [--all] [--paid] [--json] [--concurrency n]
  lifeguard discover  [--chain <a/b,c/d>] [--json] [--days n]
  lifeguard status    [--harness <id>] [--json]
  lifeguard doctor    [--harness <id>] [--max-attempts n] [--min-context n] [--json]
  lifeguard canary    [--harness <id>] --model <a/b> [--suite basic|agent] [--json]
  lifeguard explain   [session-id] [--harness opencode] [--json]
  lifeguard harnesses
  lifeguard chain     [--harness <id>]

Options:
  --harness <id>   which harness to test through (default: first detected)
  --all            probe every model the catalog lists, not only free ones
  --paid           include paid models in the probe
  --chain a/b,c/d  the chain to compare against (default: read from OpenCode config)
  --days n         how recent counts as "new" for discover (default 90)
  --providers a,b  limit discover to these providers (default: those in the chain)
  --limit n        probe only the first n models
  --model a/b      model to canary-test; comma separated for several
  --suite basic    canary suite: basic (text, json) or agent (+ tool call)
  --session id     session to explain (default: OPENCODE_SESSION_ID)
  --max-attempts n retry budget used by doctor (default 10)
  --min-context n  minimum context tokens checked by doctor
  --json           machine-readable output
  --concurrency n  models tested at once (default 4)
`

function parseArgs(argv) {
  const args = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith("--")) {
      args._.push(arg)
      continue
    }
    const name = arg.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith("--")) {
      args[name] = true
    } else {
      args[name] = next
      i++
    }
  }
  return args
}

function fail(message) {
  console.error(`lifeguard: ${message}`)
  process.exit(1)
}

function opencodeConfigPath() {
  return join(homedir(), ".config", "opencode", "opencode.json")
}

/** The chain OpenCode is configured with, if any. */
function chainFromOpencodeConfig() {
  const path = opencodeConfigPath()
  if (!existsSync(path)) return []
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"))
    const entry = raw?.plugins?.find((item) => item?.package === "./model-fallback")
    const chain = entry?.options?.chain
    if (Array.isArray(chain)) return chain
    // Fall back to the model and its fallback list, if the config uses that shape.
    const models = raw?.fallback?.models
    return Array.isArray(models) ? models : []
  } catch {
    return []
  }
}

function resolveChain(args) {
  if (typeof args.chain === "string") {
    return args.chain.split(",").map((entry) => entry.trim()).filter(Boolean)
  }
  return chainFromOpencodeConfig()
}

function pickAdapter(args) {
  if (typeof args.harness === "string") return get(args.harness)
  const found = detect()
  if (!found.length) fail(`no supported harness found. Known: ${known().join(", ")}`)
  return found[0]
}

async function commandProbe(args) {
  const adapter = pickAdapter(args)
  const path = defaultPath(adapter.id)
  const health = load(path)

  // Hold cooperating fallback plugins off for the whole run. Without this a
  // plugin switches the probe session away and the verdict is meaningless.
  const useLock = args["no-lock"] !== true
  if (useLock) {
    clearIfAbandoned()
    acquire()
  }

  try {
    await runProbe({ adapter, path, health, args })
  } finally {
    if (useLock) release()
  }
}

async function runProbe({ adapter, path, health, args }) {
  const raw = await catalog()
  const all = flatten(raw)
  const supported = await adapter.listModels()
  const supportedKeys = supported ? new Set(supported.map((model) => model.key)) : undefined

  const wantPaid = args.paid === true || args.all === true
  let candidates = all.filter((model) => {
    if (!model.tools) return false
    if (supportedKeys && !supportedKeys.has(model.key)) return false
    if (wantPaid) return true
    return looksFree(model)
  })

  const limit = Number(args.limit ?? 0)
  if (Number.isFinite(limit) && limit > 0) candidates = candidates.slice(0, limit)

  if (!candidates.length) fail("nothing to probe: the catalog and the harness share no models")

  const concurrency = Number(args.concurrency ?? 4)
  console.log(
    `probing ${candidates.length} model(s) through ${adapter.id}, ${concurrency} at a time${wantPaid ? "" : " (free only)"}`,
  )

  const results = await probe({
    adapter,
    models: candidates,
    concurrency: Number.isFinite(concurrency) && concurrency > 0 ? concurrency : 4,
    onResult: (key, result) => {
      const mark = result.ok === true ? "OK  " : result.ok === false ? "DEAD" : "SKIP"
      const latency = Number.isFinite(result.latencyMs) ? ` ${Math.round(result.latencyMs)}ms` : ""
      console.log(`${mark} ${key}${latency}${result.ok === true ? "" : ` (${result.reason})`}`)
      record(health, key, result)
    },
  })

  health.harness = adapter.id
  health.checkedAt = new Date().toISOString()
  save(path, health)

  const counts = tally(results)
  console.log(
    `\n${counts.alive} alive, ${counts.dead} dead, ${counts.unknown} inconclusive -> ${path}`,
  )
  if (args.json) console.log(JSON.stringify({ counts, results }, null, 2))
}

async function commandDiscover(args) {
  const chain = resolveChain(args)
  const raw = await catalog()
  const models = flatten(raw)
  const days = Number(args.days ?? 90)

  // Scope to providers that can actually be reached. Without this the report
  // lists hundreds of models behind credentials nobody has.
  let providers
  if (typeof args.providers === "string") {
    providers = args.providers.split(",").map((entry) => entry.trim()).filter(Boolean)
  } else {
    const chainProviders = [...new Set(chain.map((key) => key.split("/")[0]))]
    providers = chainProviders.length ? chainProviders : undefined
  }

  const report = discover({
    models,
    chain,
    windowDays: Number.isFinite(days) ? days : 90,
    providers,
  })
  report.providers = providers ?? null

  if (args.json) {
    console.log(JSON.stringify(report, null, 2))
    return
  }

  console.log(`chain: ${report.chainSize} entries`)
  console.log(`providers considered: ${report.providers ? report.providers.join(", ") : "all"}`)
  console.log(`cheapest paid output in chain: ${report.paidBar === null ? "none (all free)" : `$${report.paidBar}/Mtok`}`)
  console.log(`verdict: ${verdict(report)}`)

  if (report.cheaper.length) {
    console.log(`\nCheaper than the chain (${report.cheaper.length}):`)
    for (const model of report.cheaper.slice(0, 20)) {
      console.log(`  ${model.key}  ${formatCost(model)}`)
    }
  }

  if (report.free.length) {
    console.log(`\nFree and not in the chain (${report.free.length}):`)
    for (const model of report.free.slice(0, 20)) {
      console.log(`  ${model.key}`)
    }
  }

  if (report.newer.length) {
    console.log(`\nReleased recently (${report.newer.length}):`)
    for (const model of report.newer.slice(0, 20)) {
      const date = model.released ? new Date(model.released).toISOString().slice(0, 10) : "unknown"
      console.log(`  ${model.key}  ${date}  ${formatCost(model)}`)
    }
  }
}

async function commandStatus(args) {
  const adapter = args.harness ? get(args.harness) : detect()[0]
  const path = defaultPath(adapter?.id)
  const health = load(path)
  const report = summary(health)
  const reliability = reliabilityReport(health, { minSamples: 1 })

  if (args.json) {
    console.log(JSON.stringify({ path, stale: stale(health), ...report, reliability }, null, 2))
    return
  }

  console.log(`health: ${path}`)
  console.log(`checked: ${report.checkedAt ?? "never"}${stale(health) ? " (stale)" : ""}`)
  console.log(`models recorded: ${report.total}, alive ${report.alive.length}, dead ${report.dead.length}`)
  if (report.dead.length) {
    console.log("\ndead (skipped until they come back):")
    for (const entry of report.dead) console.log(`  ${entry.key}  ${entry.reason ?? ""}`)
  }
  if (reliability.length) {
    console.log("\nreliability (best first, last 7 days):")
    for (const entry of reliability.slice(0, 15)) {
      const score = entry.score === null ? "  ?" : String(entry.score).padStart(3)
      const latency = entry.p95Ms === null ? "" : `  p95 ${Math.round(entry.p95Ms)}ms`
      console.log(`  ${score}  ${entry.status.padEnd(9)} ${entry.key}  ${entry.samples} sample(s)${latency}`)
    }
  }
}

function commandHarnesses() {
  const found = detect()
  if (!found.length) {
    console.log(`no supported harness detected. Known: ${known().join(", ")}`)
    return
  }
  for (const adapter of found) console.log(`${adapter.id}\t${adapter.binary}`)
}

async function commandChain(args) {
  const chain = resolveChain(args)
  if (!chain.length) {
    console.log("no chain configured")
    return
  }
  const models = flatten(await catalog())
  const byKey = new Map(models.map((model) => [model.key, model]))
  chain.forEach((key, index) => {
    const model = byKey.get(key)
    const cost = model ? formatCost(model) : "unknown in catalog"
    console.log(`${index + 1}. ${key}  ${cost}`)
  })
}

async function commandDoctor(args) {
  const chain = resolveChain(args)
  const adapter = args.harness ? get(args.harness) : detect()[0]
  const models = flatten(await catalog())
  const health = load(defaultPath(adapter?.id))
  const detectedProviders = adapter?.listProviders ? await adapter.listProviders() : undefined
  // An empty result usually means the provider API was briefly unavailable.
  // Treating that as "no provider is reachable" would produce dozens of lies.
  const configuredProviders = detectedProviders?.length ? detectedProviders : undefined

  const maxAttempts = Number(args["max-attempts"] ?? 10)
  const minContext = Number(args["min-context"] ?? 0)
  const report = doctor({
    chain,
    models,
    health,
    configuredProviders,
    maxAttempts: Number.isFinite(maxAttempts) && maxAttempts > 0 ? maxAttempts : 10,
    minContext: Number.isFinite(minContext) && minContext >= 0 ? minContext : 0,
  })

  if (args.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(
      `doctor: ${chain.length} entries, ${report.counts.error} error(s), ${report.counts.warn} warning(s), ${report.counts.info} info`,
    )
    for (const issue of report.issues) console.log(`\n${formatIssue(issue)}`)
  }
  if (!report.ok) process.exitCode = 1
}

async function commandCanary(args) {
  const adapter = pickAdapter(args)
  const suite = typeof args.suite === "string" ? args.suite : "basic"
  if (!SUITES[suite]) {
    fail(`unknown suite "${suite}". Known: ${suiteNames().join(", ")}`)
  }

  const requested = typeof args.model === "string"
    ? args.model.split(",").map((entry) => entry.trim()).filter(Boolean)
    : []
  const keys = requested.length ? requested : resolveChain(args).slice(0, 1)
  if (!keys.length) fail("no model to test. Use --model provider/model")

  const models = flatten(await catalog())
  const byKey = new Map(models.map((model) => [model.key, model]))
  const path = defaultPath(adapter.id)
  const health = load(path)

  const useLock = args["no-lock"] !== true
  if (useLock) {
    clearIfAbandoned()
    acquire()
  }

  try {
    for (const key of keys) {
      const slash = key.indexOf("/")
      const model = byKey.get(key) ?? {
        providerID: key.slice(0, slash),
        id: key.slice(slash + 1),
        key,
      }
      console.log(`canary ${key} (${suite}) through ${adapter.id}`)
      const report = await runCanaries({
        adapter,
        model,
        suite,
        timeoutMs: Number(args.timeout ?? 90_000),
      })

      for (const test of report.tests) {
        const mark = test.ok === true ? "PASS" : test.ok === false ? "FAIL" : "SKIP"
        const latency = Number.isFinite(test.latencyMs) ? ` ${Math.round(test.latencyMs)}ms` : ""
        console.log(`  ${mark} ${test.id}${latency}${test.reason ? ` (${test.reason})` : ""}`)
      }

      if (report.reason !== "inconclusive") {
        const liveness = report.ok || /^capability-failed:/.test(report.reason ?? "")
        record(health, key, {
          ok: liveness,
          reason: liveness ? report.reason : report.reason,
          detail: report.detail ?? null,
          latencyMs: report.latencyMs,
          capabilities: report.capabilities,
        })
      }
      if (args.json) console.log(JSON.stringify(report, null, 2))
    }
    save(path, health)
  } finally {
    if (useLock) release()
  }
}

async function commandExplain(args) {
  const adapter = args.harness ? get(args.harness) : detect()[0]
  if (!adapter?.getSession) {
    fail("explain currently requires OpenCode; use --harness opencode")
  }
  const sessionID =
    (typeof args.session === "string" ? args.session : undefined) ??
    args._[1] ??
    process.env.OPENCODE_SESSION_ID
  if (!sessionID) fail("no session given. Use: lifeguard explain <session-id>")

  const raw = await adapter.getSession(sessionID)
  const report = explain(raw)
  if (args.json) console.log(JSON.stringify(report, null, 2))
  else console.log(formatExplain(report))
}

const args = parseArgs(process.argv.slice(2))
const command = args._[0] ?? "status"

try {
  if (args.help || command === "help") {
    console.log(USAGE)
  } else if (command === "probe") {
    await commandProbe(args)
  } else if (command === "discover") {
    await commandDiscover(args)
  } else if (command === "status") {
    await commandStatus(args)
  } else if (command === "doctor") {
    await commandDoctor(args)
  } else if (command === "canary") {
    await commandCanary(args)
  } else if (command === "explain") {
    await commandExplain(args)
  } else if (command === "harnesses") {
    commandHarnesses()
  } else if (command === "chain") {
    commandChain(args)
  } else {
    console.log(USAGE)
    process.exit(1)
  }
} catch (error) {
  fail(String(error?.message ?? error))
}
