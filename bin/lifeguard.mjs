#!/usr/bin/env node
import { existsSync } from "node:fs"

import { catalog, catalogInfo, flatten, formatCost, looksFree } from "../src/catalog.mjs"
import { discover, verdict } from "../src/discover.mjs"
import { defaultPath, load, record, recordPublicBenchmarks, save, stale, summary, updateHealth } from "../src/health.mjs"
import { detect, get, known } from "../src/adapters/index.mjs"
import { acquire, clearIfAbandoned, release } from "../src/lock.mjs"
import { probe, tally } from "../src/probe.mjs"
import { runCanaries, suiteNames, SUITES } from "../src/canary.mjs"
import { doctor, formatIssue } from "../src/doctor.mjs"
import { explain, formatExplain } from "../src/explain.mjs"
import { reliabilityReport } from "../src/reliability.mjs"
import { compareSnapshots, formatDrift, loadSnapshot, makeSnapshot, saveSnapshot } from "../src/drift.mjs"
import { shadow, formatShadow } from "../src/shadow.mjs"
import { formatCountdown } from "../src/quota.mjs"
import { startMcpServer } from "../src/mcp.mjs"
import { formatDriftNotification, formatHealthNotification, sendNotification } from "../src/notify.mjs"
import { buildFeed, defaultFeedConfig, feedEnabled, feedSummary, loadFeedConfig, publishFeed, saveFeedConfig, writeFeed } from "../src/feed.mjs"
import { addAccount, listAccounts, loadAccountConfig, loadAccountState, recordAccountStatus, removeAccount, saveAccountState, selectAccount } from "../src/accounts.mjs"
import { fetchProviderQuota } from "../src/provider-quota.mjs"
import { packNames, runBenchmark, PACKS } from "../src/benchmark.mjs"
import { PUBLIC_BENCHMARKS, comparePublicBenchmarks, formatPublicBenchmarkReport, loadPublicBenchmarks } from "../src/public-benchmarks.mjs"
import { qualityReport } from "../src/quality.mjs"
import { defaultPolicy, evaluatePolicy, loadPolicy, policyPath, policySummary, savePolicy } from "../src/policy.mjs"
import { addAlias, aliasConfigPath, aliasReport, loadAliases, removeAlias, resolveAlias, saveAliases } from "../src/aliases.mjs"
import { defaultSyncConfig, loadSyncConfig, pullHealth, pushHealth, saveSyncConfig, syncConfigPath } from "../src/sync.mjs"
import { chainFromOpencodeConfig, diagnoseOpencodeConfig, readOpencodeConfig } from "../src/opencode-config.mjs"
import { startDashboard } from "../server/dashboard.mjs"
import { safeID } from "../src/keys.mjs"

const USAGE = `model-lifeguard — know what is alive, free and cheapest

Usage:
  lifeguard probe     [--harness <id>] [--all] [--paid] [--json] [--concurrency n]
  lifeguard discover  [--chain <a/b,c/d>] [--json] [--days n]
  lifeguard status    [--harness <id>] [--json]
  lifeguard doctor    [--harness <id>] [--max-attempts n] [--min-context n] [--json]
  lifeguard canary    [--harness <id>] --model <a/b> [--suite basic|agent] [--json]
  lifeguard bench     [--harness <id>] --model <a/b> [--pack basic|reasoning|coding|agent] [--allow-paid]
  lifeguard public    --model <a/b> [--source id] [--benchmark-model name] [--save] [--refresh] [--json]
  lifeguard explain   [session-id] [--harness opencode] [--json]
  lifeguard drift     [--providers a,b] [--save] [--threshold n] [--json]
  lifeguard shadow    [--harness <id>] [--chain a/b,c/d] [--from a/b] [--probe] [--json]
  lifeguard notify    [--health|--drift] [--provider desktop|ntfy|webhook] [--dry-run]
  lifeguard feed      [--enable|--disable|--preview|--publish] [--output path] [--url url]
  lifeguard account   [list|add|remove|status|next] [--provider p] [--id x] [--env VAR]
  lifeguard policy    [show|init|set|check] [--model a/b] [--chain a/b,c/d]
  lifeguard alias     [list|add|remove|resolve|check] [--from a/b] [--to a/b]
  lifeguard sync      [init|status|push|pull] [--machine-id x] [--harness opencode]
  lifeguard dashboard start a local read-only web dashboard
  lifeguard mcp       start an MCP server over stdio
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
  --pack name      benchmark pack: basic, reasoning, coding or agent
  --source id      public benchmark source (default: all)
  --benchmark-model name  exact public leaderboard model name when automatic matching is ambiguous
  --save           public: store the reference report in the harness health file
  --refresh        public: bypass the public benchmark cache
  --allow-paid     benchmark: permit a paid model to be tested
  --session id     session to explain (default: OPENCODE_SESSION_ID)
  --max-attempts n retry budget used by doctor (default 10)
  --min-context n  minimum context tokens checked by doctor
  --save           drift: write the current catalog as the new baseline
  --force          drift: allow saving a baseline from stale catalog data
  --threshold n    drift: minimum price change in percent (default 5)
  --from a/b       shadow: simulate a failure on this model
  --probe          shadow: also test candidates without saving anything
  --provider name  notify: desktop, ntfy or webhook
  --topic name     notify: ntfy topic
  --url url        notify: ntfy endpoint or webhook URL
  --title text     notify: custom title
  --message text   notify: custom message
  --health         notify: build message from the health file
  --drift          notify: build message from a fresh drift check
  --dry-run        notify: show payload without sending
  --enable         feed: opt in to community health sharing
  --disable        feed: opt out and stop future publishing
  --preview        feed: build and show the sanitized payload
  --publish        feed: publish the sanitized payload (requires --enable first)
  --output path    feed: write the payload to a file instead of POSTing
  --region eu      feed: optional coarse region label (never inferred)
  --provider p     account: provider ID
  --id x           account: local account label
  --env VAR        account: environment variable holding the API key
  --endpoint url   account: custom quota endpoint for generic providers
  --max-monthly-usd n  policy: paid-model budget
  --quality-floor n    policy: minimum local benchmark score
  --public-quality-floor n  policy: minimum public benchmark score
  --public-benchmark id    policy: swe-bench-verified-bash or livecodebench-code-generation
  --task-quality-floor n   policy: minimum real-task success score
  --task-min-samples n     policy: required real-task samples (default 5)
  --timezone zone      policy: IANA timezone for free-only windows
  --free-hours ranges  policy: e.g. 22:00-06:00,18:00-23:00
  --prefer-provider p  policy: preferred provider list (comma separated)
  --deny-provider p    policy: denied provider list
  --allow-model a/b    policy: model allowlist
  --deny-model a/b     policy: model denylist
  --monthly-spend n    policy check: current paid spend
  --from a/b           alias: old model reference
  --to a/b             alias: replacement model reference
  --machine-id x       sync: stable local machine label
  --harness opencode   sync: health file to push/pull
  --allow-insecure     allow plaintext HTTP for non-loopback endpoints
  --timeout ms         network timeout for sync, feed, notify and quota calls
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
  throw new Error(String(message))
}

function warnStaleCatalog() {
  const current = catalogInfo()
  if (current.available && current.stale) {
    console.warn(`warning: using stale catalog data from ${current.fetchedAt ?? "unknown date"}`)
  }
}

async function withProbeLock(useLock, action) {
  let owner
  if (useLock) {
    clearIfAbandoned()
    try {
      owner = acquire()
    } catch (error) {
      if (error?.code === "EEXIST") fail("another lifeguard probe is already running")
      throw error
    }
  }
  try {
    return await action()
  } finally {
    if (useLock) release(undefined, owner)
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

  // Hold cooperating fallback plugins off for the whole run. Without this a
  // plugin switches the probe session away and the verdict is meaningless.
  const useLock = args["no-lock"] !== true
  await withProbeLock(useLock, async () => {
    await runProbe({ adapter, path, args })
  })
}

async function runProbe({ adapter, path, args }) {
  const raw = await catalog()
  warnStaleCatalog()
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
    },
  })

  updateHealth(path, (latest) => {
    for (const [key, result] of Object.entries(results)) record(latest, key, result)
    latest.harness = adapter.id
    latest.checkedAt = new Date().toISOString()
  })

  const counts = tally(results)
  console.log(
    `\n${counts.alive} alive, ${counts.dead} dead, ${counts.unknown} inconclusive -> ${path}`,
  )
  if (args.json) console.log(JSON.stringify({ counts, results }, null, 2))
}

async function commandDiscover(args) {
  const chain = resolveChain(args)
  const raw = await catalog()
  warnStaleCatalog()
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
  if (!adapter) console.warn("warning: no harness detected; use --harness or read a specific health file")
  const path = defaultPath(adapter?.id)
  const health = load(path)
  const report = summary(health)
  const reliability = reliabilityReport(health, { minSamples: 1 })
  const quality = qualityReport(health)

  if (args.json) {
    console.log(JSON.stringify({ path, stale: stale(health), ...report, reliability, quality }, null, 2))
    return
  }

  console.log(`health: ${path}`)
  console.log(`checked: ${report.checkedAt ?? "never"}${stale(health) ? " (stale)" : ""}`)
  console.log(`models recorded: ${report.total}, alive ${report.alive.length}, dead ${report.dead.length}`)
  if (report.dead.length) {
    console.log("\ndead (skipped until they come back):")
    for (const entry of report.dead) console.log(`  ${entry.key}  ${entry.reason ?? ""}`)
  }
  if (report.blocked?.length) {
    console.log("\nquota cooldowns:")
    for (const entry of report.blocked) {
      console.log(`  ${entry.key}  ready in ${formatCountdown(entry.remainingMs)} (${entry.reason ?? "rate limit"})`)
    }
  }
  if (reliability.length) {
    console.log("\nreliability (best first, last 7 days):")
    for (const entry of reliability.slice(0, 15)) {
      const score = entry.score === null ? "  ?" : String(entry.score).padStart(3)
      const latency = entry.p95Ms === null ? "" : `  p95 ${Math.round(entry.p95Ms)}ms`
      console.log(`  ${score}  ${entry.status.padEnd(9)} ${entry.key}  ${entry.samples} sample(s)${latency}`)
    }
  }
  if (quality.length) {
    console.log("\nquality evidence:")
    for (const entry of quality.slice(0, 15)) {
      const parts = []
      if (entry.localBenchmark) parts.push(`local ${entry.localBenchmark.score}/100 (${entry.localBenchmark.pack})`)
      for (const match of entry.publicBenchmarks?.matches ?? []) parts.push(`${match.benchmark} ${match.score}${match.unit}`)
      if (entry.realTasks.samples) parts.push(`real tasks ${entry.realTasks.score}/100 (${entry.realTasks.samples})`)
      console.log(`  ${entry.key} — ${parts.join(", ")}`)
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
  if (!adapter) console.warn("warning: no harness detected; reachability checks are skipped")
  let models = []
  let catalogAvailable = true
  try {
    models = flatten(await catalog())
    warnStaleCatalog()
  } catch (error) {
    if (error?.code !== "catalog-unavailable") throw error
    catalogAvailable = false
    console.warn("warning: skipped catalog-dependent checks because the catalog is unavailable")
  }
  const health = load(defaultPath(adapter?.id))
  const policy = existsSync(policyPath()) ? loadPolicy() : undefined
  const aliases = existsSync(aliasConfigPath()) ? loadAliases() : undefined
  const monthlySpend = Number(args["monthly-spend"] ?? process.env.LIFEGUARD_MONTHLY_SPEND_USD ?? 0)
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
    policy,
    monthlySpend: Number.isFinite(monthlySpend) ? monthlySpend : 0,
    aliases,
    catalogAvailable,
  })

  if (adapter?.id === "opencode" || args.harness === "opencode" || !adapter) {
    try {
      for (const issue of diagnoseOpencodeConfig(readOpencodeConfig())) {
        report.issues.push(issue)
        report.counts[issue.severity]++
      }
      report.ok = report.counts.error === 0
    } catch (error) {
      if (error?.code !== "ENOENT") {
        report.issues.push({ severity: "warn", code: "opencode-config-unreadable", model: null, message: "Could not read OpenCode JSON configuration.", fix: "Inspect the correct config file." })
        report.counts.warn++
      }
    }
  }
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
  warnStaleCatalog()
  const byKey = new Map(models.map((model) => [model.key, model]))
  const path = defaultPath(adapter.id)
  const useLock = args["no-lock"] !== true

  await withProbeLock(useLock, async () => {
    const health = load(path)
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
          reason: report.reason,
          detail: report.detail ?? null,
          latencyMs: report.latencyMs,
          capabilities: report.capabilities,
        })
      }
      if (args.json) console.log(JSON.stringify(report, null, 2))
    }
    save(path, health)
  })
}

async function commandBenchmark(args) {
  const adapter = pickAdapter(args)
  const pack = typeof args.pack === "string" ? args.pack : "basic"
  if (!PACKS[pack]) fail(`unknown pack "${pack}". Known: ${packNames().join(", ")}`)
  if (typeof args.model !== "string") fail("benchmark needs --model provider/model")

  const key = args.model
  const slash = key.indexOf("/")
  const models = flatten(await catalog())
  warnStaleCatalog()
  const model = models.find((entry) => entry.key === key) ?? {
    providerID: key.slice(0, slash),
    id: key.slice(slash + 1),
    key,
  }
  if (!looksFree(model) && args["allow-paid"] !== true) {
    fail("this is a paid model. Re-run with --allow-paid if you want to spend tokens on the benchmark.")
  }

  const path = defaultPath(adapter.id)
  const useLock = args["no-lock"] !== true

  await withProbeLock(useLock, async () => {
    const health = load(path)
    console.log(`benchmark ${key} (${pack}) through ${adapter.id}`)
    const report = await runBenchmark({
      adapter,
      model,
      pack,
      timeoutMs: Number(args.timeout ?? 90_000),
      onResult: (entry) => {
        const mark = entry.ok === true ? "PASS" : entry.ok === false ? "FAIL" : "SKIP"
        console.log(`  ${mark} ${entry.id}${entry.reason ? ` (${entry.reason})` : ""}`)
      },
    })
    if (report.ok || report.reason) {
      record(health, key, {
        ok: report.ok,
        reason: report.ok ? `benchmark:${pack}` : report.reason,
        detail: null,
        benchmarks: report,
      })
      health.harness = adapter.id
      health.checkedAt = new Date().toISOString()
      save(path, health)
    }
    console.log(`score: ${report.score}/100 (${report.earned}/${report.possible})`)
    if (args.json) console.log(JSON.stringify(report, null, 2))
  })
}

async function commandPublicBenchmarks(args) {
  if (typeof args.model !== "string") fail("public benchmarks need --model provider/model")
  const key = args.model
  const slash = key.indexOf("/")
  if (slash <= 0 || slash === key.length - 1) fail("use a provider/model reference")
  let models = []
  try {
    models = flatten(await catalog())
    warnStaleCatalog()
  } catch (error) {
    if (error?.code !== "catalog-unavailable") throw error
    console.warn("warning: catalog unavailable; matching public benchmarks by model ID only")
  }
  const model = models.find((entry) => entry.key === key) ?? {
    providerID: key.slice(0, slash),
    id: key.slice(slash + 1),
    key,
  }
  const data = await loadPublicBenchmarks({ force: args.refresh === true })
  const report = comparePublicBenchmarks({
    model,
    data,
    source: typeof args.source === "string" ? args.source : undefined,
    benchmarkModel: typeof args["benchmark-model"] === "string" ? args["benchmark-model"] : undefined,
  })
  let savedPath = null
  if (args.save === true) {
    const adapter = args.harness ? get(args.harness) : detect()[0]
    if (!adapter) fail("saving public benchmark data needs a detected harness or --harness")
    savedPath = defaultPath(adapter.id)
    updateHealth(savedPath, (health) => {
      recordPublicBenchmarks(health, key, report)
      health.harness = adapter.id
    })
  }
  if (args.json) {
    console.log(JSON.stringify({ ...report, savedPath, available: Object.keys(PUBLIC_BENCHMARKS) }, null, 2))
  } else {
    console.log(formatPublicBenchmarkReport(report))
    if (savedPath) console.log(`\nsaved: ${savedPath}`)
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

async function commandDrift(args) {
  const chain = resolveChain(args)
  const raw = await catalog()
  warnStaleCatalog()
  const models = flatten(raw)
  const providers = typeof args.providers === "string"
    ? args.providers.split(",").map((entry) => entry.trim()).filter(Boolean)
    : [...new Set(chain.map((key) => key.split("/")[0]))]
  const providerSet = providers.length ? new Set(providers) : undefined
  const scoped = providerSet ? models.filter((model) => providerSet.has(model.providerID)) : models

  const current = makeSnapshot(scoped)
  const previous = loadSnapshot()
  const staleCatalog = catalogInfo().stale
  const wantsSave = args.save === true || (!previous && args["no-save-baseline"] !== true)
  const saveAllowed = wantsSave && (!staleCatalog || args.force === true)
  if (wantsSave && !saveAllowed) console.warn("warning: refusing to save a drift baseline from stale catalog data (use --force to override)")
  const threshold = Number(args.threshold ?? 5)
  const report = previous
    ? compareSnapshots(previous, current, Number.isFinite(threshold) ? threshold : 5)
    : { baseline: true, checkedAt: current.savedAt, previousAt: null, counts: { added: 0, removed: 0, changed: 0 } }

  if (saveAllowed) saveSnapshot(current)

  if (args.json) {
    console.log(JSON.stringify({ ...report, catalog: catalogInfo(), saved: saveAllowed, driftSaveSkipped: wantsSave && !saveAllowed }, null, 2))
    return
  }

  if (!previous) {
    console.log(saveAllowed
      ? `drift: baseline saved with ${Object.keys(current.models).length} model(s)`
      : "drift: baseline not saved because the catalog is stale")
    console.log("Run again after the catalog changes to see a comparison.")
    return
  }
  console.log(formatDrift(report))
  if (args.save === true) console.log(saveAllowed ? "\nnew baseline saved" : "\nbaseline not saved because the catalog is stale")
}

async function commandShadow(args) {
  const chain = resolveChain(args)
  if (!chain.length) fail("no chain configured. Use --chain provider/model,provider/model")
  const adapter = args.harness ? get(args.harness) : detect()[0]
  const models = flatten(await catalog())
  const health = load(defaultPath(adapter?.id))
  const policy = existsSync(policyPath()) ? loadPolicy() : undefined
  const monthlySpend = Number(args["monthly-spend"] ?? process.env.LIFEGUARD_MONTHLY_SPEND_USD ?? 0)
  const detectedProviders = adapter?.listProviders ? await adapter.listProviders() : undefined
  const configuredProviders = detectedProviders?.length ? detectedProviders : undefined
  const maxAttempts = Number(args["max-attempts"] ?? 10)
  const minScore = Number(args["min-score"] ?? 0)

  const report = shadow({
    chain,
    models,
    health,
    configuredProviders,
    from: typeof args.from === "string" ? args.from : null,
    maxAttempts: Number.isFinite(maxAttempts) && maxAttempts > 0 ? maxAttempts : 10,
    minScore: Number.isFinite(minScore) && minScore >= 0 ? minScore : 0,
    policy,
    monthlySpend: Number.isFinite(monthlySpend) ? monthlySpend : 0,
  })

  if (args.probe === true) {
    if (!adapter) fail("no harness available for --probe")
    const from = typeof args.from === "string" ? chain.indexOf(args.from) : -1
    const keys = from >= 0
      ? [...chain.slice(from + 1), ...chain.slice(0, from)]
      : [...chain]
    const byKey = new Map(models.map((model) => [model.key, model]))
    const results = []
    const useLock = args["no-lock"] !== true
    await withProbeLock(useLock, async () => {
      for (const key of keys) {
        const model = byKey.get(key)
        if (!model) continue
        if (!looksFree(model) && args.paid !== true) continue
        const result = await adapter.test(model, { timeoutMs: Number(args.timeout ?? 60_000) })
        results.push({ key, ok: result.ok, reason: result.reason, latencyMs: result.latencyMs })
        console.log(`${result.ok === true ? "OK  " : result.ok === false ? "DEAD" : "SKIP"} ${key}${result.ok === false ? ` (${result.reason})` : ""}`)
        if (result.ok === true) break
      }
    })
    report.probe = {
      tested: results.length,
      firstWorking: results.find((entry) => entry.ok === true)?.key ?? null,
      results,
    }
  }

  if (args.json) console.log(JSON.stringify(report, null, 2))
  else {
    console.log(formatShadow(report))
    if (report.probe) {
      console.log("\nprobe (shadow, nothing saved):")
      console.log(`  first working: ${report.probe.firstWorking ?? "none"}`)
    }
  }
}

async function commandNotify(args) {
  const adapter = args.harness ? get(args.harness) : detect()[0]
  let payload

  if (args.health === true) {
    payload = formatHealthNotification(load(defaultPath(adapter?.id)))
  } else if (args.drift === true) {
    const chain = resolveChain(args)
    const models = flatten(await catalog())
    const providers = typeof args.providers === "string"
      ? args.providers.split(",").map((entry) => entry.trim()).filter(Boolean)
      : [...new Set(chain.map((key) => key.split("/")[0]))]
    const providerSet = providers.length ? new Set(providers) : undefined
    const current = makeSnapshot(providerSet ? models.filter((model) => providerSet.has(model.providerID)) : models)
    const previous = loadSnapshot()
    const threshold = Number(args.threshold ?? 5)
    const report = previous ? compareSnapshots(previous, current, Number.isFinite(threshold) ? threshold : 5) : null
    payload = report
      ? formatDriftNotification(report)
      : { title: "model-lifeguard drift", message: "No baseline yet. Run `lifeguard drift` once before enabling drift notifications.", level: "info" }
  } else {
    if (typeof args.title !== "string" || typeof args.message !== "string") {
      fail("notify needs --title and --message, or --health / --drift")
    }
    payload = { title: args.title, message: args.message, level: args.level ?? "info" }
  }

  const provider = typeof args.provider === "string" ? args.provider : "desktop"
  const result = await sendNotification({
    provider,
    ...payload,
    topic: typeof args.topic === "string" ? args.topic : undefined,
    url: typeof args.url === "string" ? args.url : undefined,
    dryRun: args["dry-run"] === true,
    timeoutMs: Number(args.timeout ?? 15_000),
    allowInsecure: args["allow-insecure"] === true,
  })

  if (args.json) console.log(JSON.stringify(result, null, 2))
  else if (result.dryRun) console.log(`${result.title}\n${result.message}\n\n(dry run, nothing sent)`)
  else console.log(`${result.provider}: ${result.ok ? "sent" : "failed"} (${result.detail})`)
  if (!result.ok) process.exitCode = 1
}

async function commandSync(args) {
  if (typeof args.harness === "string" && !safeID(args.harness)) fail("invalid harness identifier")
  const subcommand = args._[1] ?? "status"
  let config = loadSyncConfig()

  if (subcommand === "init") {
    if (typeof args["machine-id"] !== "string") fail("sync init needs --machine-id")
    config = saveSyncConfig({ ...config, machineID: args["machine-id"], harnesses: [...new Set([...(config.harnesses ?? []), args.harness ?? "opencode"])] })
    if (args.json) console.log(JSON.stringify(config, null, 2))
    else console.log(`sync initialized: ${config.machineID} (${syncConfigPath()})`)
    return
  }

  if (subcommand === "status") {
    const status = {
      machineID: config.machineID,
      harnesses: config.harnesses,
      urlConfigured: Boolean(args.url || process.env.LIFEGUARD_SYNC_URL),
      tokenConfigured: Boolean(process.env.LIFEGUARD_SYNC_TOKEN),
    }
    if (args.json) console.log(JSON.stringify(status, null, 2))
    else {
      console.log(`machine: ${config.machineID ?? "not initialized"}`)
      console.log(`harnesses: ${config.harnesses.join(", ") || "none"}`)
      console.log(`endpoint: ${status.urlConfigured ? "configured" : "missing"}`)
      console.log(`token: ${status.tokenConfigured ? "configured" : "missing"}`)
    }
    return
  }

  if (subcommand === "push" || subcommand === "pull") {
    const harness = typeof args.harness === "string" ? args.harness : "opencode"
    const options = {
      url: typeof args.url === "string" ? args.url : process.env.LIFEGUARD_SYNC_URL,
      token: process.env.LIFEGUARD_SYNC_TOKEN,
      harness,
      timeoutMs: Number(args.timeout ?? 15_000),
      allowInsecure: args["allow-insecure"] === true,
      ...(subcommand === "push" ? { machineID: config.machineID } : {}),
    }
    const result = subcommand === "push" ? await pushHealth(options) : await pullHealth(options)
    if (args.json) console.log(JSON.stringify(result, null, 2))
    else console.log(`${subcommand}: ${result.ok ? "ok" : "failed"} (HTTP ${result.status})${result.models ? `, ${result.models} models` : ""}`)
    if (!result.ok) process.exitCode = 1
    return
  }

  fail(`unknown sync command: ${subcommand}`)
}

async function commandAlias(args) {
  const subcommand = args._[1] ?? "list"
  const models = flatten(await catalog())
  let config = loadAliases()

  if (subcommand === "add") {
    config = addAlias(config, args.from, args.to)
    if (args.json) console.log(JSON.stringify(config, null, 2))
    else console.log(`alias added: ${args.from} -> ${args.to}`)
    return
  }
  if (subcommand === "remove") {
    config = removeAlias(config, args.from)
    if (args.json) console.log(JSON.stringify(config, null, 2))
    else console.log(`alias removed: ${args.from}`)
    return
  }
  if (subcommand === "list") {
    if (args.json) console.log(JSON.stringify(config, null, 2))
    else {
      const entries = Object.entries(config.aliases)
      if (!entries.length) console.log("no aliases configured")
      else for (const [from, to] of entries) console.log(`${from} -> ${to}`)
    }
    return
  }
  if (subcommand === "resolve") {
    const key = args.from ?? args.model
    if (!key) fail("alias resolve needs --from provider/model")
    const result = resolveAlias(key, { models, aliases: config })
    if (args.json) console.log(JSON.stringify(result, null, 2))
    else console.log(result.resolved ? `${key} -> ${result.resolved} (${result.source})` : `${key}: no unique replacement`)
    return
  }
  if (subcommand === "check") {
    const report = aliasReport(resolveChain(args), { models, aliases: config })
    if (args.json) console.log(JSON.stringify(report, null, 2))
    else if (!report.length) console.log("all chain models resolve directly")
    else for (const entry of report) console.log(`${entry.key}: ${entry.resolved ?? "no unique replacement"} (${entry.source})`)
    return
  }
  fail(`unknown alias command: ${subcommand}`)
}

async function commandPolicy(args) {
  const subcommand = args._[1] ?? "show"
  const splitList = (value) => typeof value === "string" ? value.split(",").map((entry) => entry.trim()).filter(Boolean) : undefined

  if (subcommand === "init") {
    const policy = savePolicy(defaultPolicy())
    if (args.json) console.log(JSON.stringify(policy, null, 2))
    else console.log(`policy created: ${policyPath()}`)
    return
  }

  if (subcommand === "set") {
    const policy = loadPolicy()
    if (typeof args.timezone === "string") policy.timezone = args.timezone
    if (typeof args["max-monthly-usd"] === "string") policy.maxMonthlyUsd = Number(args["max-monthly-usd"])
    if (typeof args["quality-floor"] === "string") policy.qualityFloor = Number(args["quality-floor"])
    if (typeof args["public-quality-floor"] === "string") policy.publicQualityFloor = Number(args["public-quality-floor"])
    if (typeof args["public-benchmark"] === "string") policy.publicBenchmark = args["public-benchmark"]
    if (typeof args["task-quality-floor"] === "string") policy.taskQualityFloor = Number(args["task-quality-floor"])
    if (typeof args["task-min-samples"] === "string") policy.taskMinSamples = Number(args["task-min-samples"])
    if (typeof args["free-hours"] === "string") {
      policy.freeOnlyHours = args["free-hours"].split(",").map((range) => {
        const [start, end] = range.trim().split("-")
        return { start, end }
      }).filter((window) => window.start && window.end)
    }
    for (const [flag, field] of [
      ["prefer-provider", "preferProviders"],
      ["deny-provider", "denyProviders"],
      ["allow-model", "allowModels"],
      ["deny-model", "denyModels"],
    ]) {
      const value = splitList(args[flag])
      if (value) policy[field] = value
    }
    const saved = savePolicy(policy)
    if (args.json) console.log(JSON.stringify(saved, null, 2))
    else console.log(`policy updated: ${policyPath()}`)
    return
  }

  if (subcommand === "show") {
    const policy = loadPolicy()
    if (args.json) console.log(JSON.stringify(policy, null, 2))
    else console.log(JSON.stringify(policySummary(policy), null, 2))
    return
  }

  if (subcommand === "check") {
    const adapter = args.harness ? get(args.harness) : detect()[0]
    const health = load(defaultPath(adapter?.id))
    const models = flatten(await catalog())
    const byKey = new Map(models.map((model) => [model.key, model]))
    const keys = typeof args.model === "string"
      ? [args.model]
      : resolveChain(args)
    if (!keys.length) fail("policy check needs --model or a configured --chain")
    const policy = loadPolicy()
    const monthlySpend = Number(args["monthly-spend"] ?? process.env.LIFEGUARD_MONTHLY_SPEND_USD ?? 0)
    const results = keys.map((key) => {
      const slash = key.indexOf("/")
      const model = byKey.get(key) ?? { key, providerID: key.slice(0, slash), id: key.slice(slash + 1) }
      return evaluatePolicy({
        policy,
        model,
        health,
        monthlySpend: Number.isFinite(monthlySpend) ? monthlySpend : 0,
      })
    })
    if (args.json) console.log(JSON.stringify(results, null, 2))
    else for (const result of results) {
      console.log(`${result.allowed ? "ALLOW" : "DENY "} ${result.key}${result.preferred ? " (preferred provider)" : ""}`)
      for (const violation of result.violations) console.log(`      ${violation.code}: ${violation.message}`)
    }
    if (results.some((result) => !result.allowed)) process.exitCode = 1
    return
  }

  fail(`unknown policy command: ${subcommand}`)
}

async function commandAccount(args) {
  const subcommand = args._[1] ?? "list"
  let config = loadAccountConfig()

  if (subcommand === "add") {
    config = addAccount(config, args.provider, {
      id: args.id,
      env: args.env,
      endpoint: typeof args.endpoint === "string" ? args.endpoint : undefined,
    })
    if (args.json) console.log(JSON.stringify(listAccounts(config), null, 2))
    else console.log(`account added: ${args.provider}/${args.id} (env ${args.env})`)
    return
  }

  if (subcommand === "remove") {
    config = removeAccount(config, args.provider, args.id)
    if (args.json) console.log(JSON.stringify(listAccounts(config), null, 2))
    else console.log(`account removed: ${args.provider}/${args.id}`)
    return
  }

  if (subcommand === "list") {
    const accounts = listAccounts(config).filter((entry) => !args.provider || entry.providerID === args.provider)
    if (args.json) console.log(JSON.stringify(accounts, null, 2))
    else if (!accounts.length) console.log("no accounts configured")
    else for (const entry of accounts) console.log(`${entry.providerID}/${entry.id}  env=${entry.env}  key=${entry.configured ? "present" : "missing"}`)
    return
  }

  if (subcommand === "next") {
    if (typeof args.provider !== "string") fail("account next needs --provider")
    const state = loadAccountState()
    const selected = selectAccount(config, state, args.provider)
    saveAccountState(state)
    if (args.json) console.log(JSON.stringify({ provider: args.provider, account: selected?.account.id ?? null }, null, 2))
    else console.log(selected ? `next account: ${selected.account.id}` : "no usable account")
    return
  }

  if (subcommand === "status") {
    const state = loadAccountState()
    const accounts = listAccounts(config).filter((entry) => !args.provider || entry.providerID === args.provider)
    const results = []
    for (const entry of accounts) {
      let status
      if (!entry.configured) {
        status = { ok: false, reason: "missing-key" }
      } else {
        try {
          status = await fetchProviderQuota(entry.providerID, {
            key: process.env[entry.env],
            endpoint: entry.endpoint,
            timeoutMs: Number(args.timeout ?? 15_000),
            allowInsecure: args["allow-insecure"] === true,
          })
        } catch (error) {
          status = { ok: false, reason: `fetch-error:${String(error).slice(0, 60)}` }
        }
      }
      if (!status.ok && /status-(429|401|402|403)/.test(status.reason ?? "")) {
        status.cooldownUntil = new Date(Date.now() + (status.reason === "status-429" ? 5 * 60_000 : 30 * 60_000)).toISOString()
      }
      recordAccountStatus(state, entry.providerID, entry.id, status)
      results.push({ providerID: entry.providerID, id: entry.id, ...status })
    }
    saveAccountState(state)
    if (args.json) console.log(JSON.stringify(results, null, 2))
    else if (!results.length) console.log("no accounts configured")
    else for (const result of results) {
      const quota = result.ok ? `remaining=${result.remaining ?? "unknown"}` : result.reason
      console.log(`${result.providerID}/${result.id}: ${quota}`)
    }
    return
  }

  fail(`unknown account command: ${subcommand}`)
}

async function commandFeed(args) {
  let config = loadFeedConfig()
  if (typeof args.region === "string") config = saveFeedConfig({ ...config, region: args.region })
  if (args.enable === true) config = saveFeedConfig({ ...config, enabled: true })
  if (args.disable === true) config = saveFeedConfig({ ...config, enabled: false })

  if (args.enable === true || args.disable === true) {
    const state = config.enabled ? "enabled" : "disabled"
    if (args.json) console.log(JSON.stringify(config, null, 2))
    else console.log(`community health feed: ${state}`)
    if (!args.preview && !args.publish) return
  }

  if (!args.preview && !args.publish) {
    if (args.json) console.log(JSON.stringify(config, null, 2))
    else {
      console.log(`community health feed: ${config.enabled ? "enabled" : "disabled"}`)
      console.log("Disabled by default. Use --enable to opt in, --preview to inspect, --publish to share.")
    }
    return
  }

  const adapter = args.harness ? get(args.harness) : detect()[0]
  const health = load(defaultPath(adapter?.id))
  const payload = buildFeed(health, config)
  const summary = feedSummary(payload)
  const output = typeof args.output === "string" ? args.output : undefined
  let written
  let published

  if (args.publish === true && !config.enabled) {
    fail("community feed is disabled. Run `lifeguard feed --enable` first.")
  }

  if (output) written = writeFeed(payload, output)
  else if (args.publish === true) {
    const url = typeof args.url === "string" ? args.url : process.env.LIFEGUARD_FEED_URL
    if (!url) fail("feed publishing needs --url, --output or LIFEGUARD_FEED_URL")
    published = await publishFeed(payload, {
      url,
      token: process.env.LIFEGUARD_FEED_TOKEN,
      timeoutMs: Number(args.timeout ?? 15_000),
      allowInsecure: args["allow-insecure"] === true,
    })
    if (!published.ok) process.exitCode = 1
  }

  if (args.json) {
    console.log(JSON.stringify({ config, summary, ...(args.preview ? { payload } : {}), written, published }, null, 2))
  } else {
    console.log(`feed: ${summary.models} model(s), ${summary.alive} alive, ${summary.dead} dead`)
    if (args.preview) console.log(JSON.stringify(payload, null, 2))
    if (written) console.log(`written: ${written}`)
    if (published) console.log(`publish: ${published.ok ? "sent" : "failed"} (HTTP ${published.status})`)
    if (!args.preview && !written && !published) console.log("preview only; nothing sent")
  }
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
  } else if (command === "bench") {
    await commandBenchmark(args)
  } else if (command === "public") {
    await commandPublicBenchmarks(args)
  } else if (command === "explain") {
    await commandExplain(args)
  } else if (command === "drift") {
    await commandDrift(args)
  } else if (command === "shadow") {
    await commandShadow(args)
  } else if (command === "notify") {
    await commandNotify(args)
  } else if (command === "feed") {
    await commandFeed(args)
  } else if (command === "account") {
    await commandAccount(args)
  } else if (command === "policy") {
    await commandPolicy(args)
  } else if (command === "alias") {
    await commandAlias(args)
  } else if (command === "sync") {
    await commandSync(args)
  } else if (command === "dashboard") {
    if (typeof args.harness === "string" && !safeID(args.harness)) fail("invalid harness identifier")
    startDashboard({ harness: typeof args.harness === "string" ? args.harness : undefined })
  } else if (command === "mcp") {
    startMcpServer()
  } else if (command === "harnesses") {
    commandHarnesses()
  } else if (command === "chain") {
    commandChain(args)
  } else {
    console.log(USAGE)
    process.exitCode = 1
  }
} catch (error) {
  console.error(`lifeguard: ${String(error?.message ?? error)}`)
  process.exitCode = 1
}
