---
name: model-lifeguard
description: Check which LLM models are alive, capable, reliable and cheapest; lint a fallback chain; explain why a session switched models; monitor quota resets and catalog drift; expose diagnostics to agents over MCP or send notifications; optionally publish a privacy-safe community health feed. Use when a model hits a rate limit, quota or credit error; when a fallback chain needs refreshing or debugging; when asked which models are free or cheapest right now; or when setting up recurring checks.
---

# model-lifeguard

Two questions this answers, both of which rot over time:

1. **Which models actually work right now?** Free tiers expire, promo models
   vanish. A chain written last month is partly dead.
2. **Is something newer or cheaper available?** You will not notice on your own.

## When to reach for it

- A model returned 429, "quota exceeded", "no credit", or "model not found".
- A fallback chain keeps wasting requests on models that never answer.
- The user asks which models are free, or cheapest, right now.
- A recurring check is wanted: "are those free promo models still active?"

## Commands

```bash
lifeguard probe                 # test free models, write the health file
lifeguard probe --paid          # include paid models
lifeguard probe --harness codex # test through a specific harness
lifeguard discover              # what is newer or cheaper than the chain
lifeguard status                # latest verdicts plus a reliability ranking
lifeguard doctor                # lint the chain and suggest concrete fixes
lifeguard canary --model a/b    # test text, JSON and optionally tool calls
lifeguard bench --model a/b     # deterministic quality pack (paid needs consent)
lifeguard public --model a/b     # compare published benchmark reference scores
lifeguard explain               # why did this session switch models?
lifeguard drift                 # did the model catalog change?
lifeguard shadow                # predict the next fallback, change nothing
lifeguard notify --health       # desktop/ntfy/webhook notification
lifeguard feed --preview         # inspect the opt-in community payload
lifeguard account status         # quota and account-pool health
lifeguard policy check            # enforce budget, hours, provider and quality rules
lifeguard alias check             # resolve renamed model IDs in a chain
lifeguard sync status             # private multi-machine health sync
lifeguard dashboard               # local read-only web view
lifeguard mcp                   # expose diagnostics over MCP stdio
lifeguard harnesses             # which harnesses are installed (opencode, codex, claude, pi, gemini, goose)
```

If `lifeguard` is not installed, run it with `npx model-lifeguard <command>`.

## Reading the result

`probe` prints one line per model and writes `~/.model-lifeguard/health-<harness>.json`.

- `OK` — answered.
- `DEAD` — the provider refused: status 401/402/403/404/429/5xx, quota, rate
  limit, timeout, or the model is gone.
- `SKIP` — inconclusive. A harness crash or an unreadable response is not
  evidence, so the previous verdict is kept. Never treat `SKIP` as dead.

## Feeding it into a fallback chain

The health file is plain JSON and any plugin can read it:

```js
const health = JSON.parse(readFileSync(healthPath, "utf8"))
const dead = new Set(
  Object.entries(health.models).filter(([, e]) => e.ok === false).map(([key]) => key),
)
if (dead.has(candidate)) continue
```

Skipping a dead model before sending a request is the whole value: it costs
nothing, whereas discovering it dead costs a round trip every turn.

## Reliability

Each definite probe is kept as an observation with latency and reason. `status`
turns the last seven days into a score, success rate, p50/p95 latency and a
status of `healthy`, `limited`, `degraded`, `dead` or `unknown`.

Use the score to order a chain, not to override the user. A user-chosen model must
remain the user's choice.

## Doctor

`doctor` checks a chain for providers without credentials, duplicates, missing
tool support, dead models, context windows that are too small, and paid models
placed beyond the harness's retry budget. It exits non-zero on errors, so it is
safe in CI.

```bash
lifeguard doctor
lifeguard doctor --max-attempts 10 --min-context 200000 --json
```

## Canary and explain

`canary --suite basic` checks a deterministic text marker and strict JSON.
`--suite agent` adds a real tool call; `SKIP` there means the harness needed
interactive permission, not that the model is broken.

`explain` uses an OpenCode session transcript to list switches, the provider
error that caused them, the final outcome and the cost. It needs no extra
logging.

## Quota, drift and shadow

A 429 carrying `retryAfterMs` or `Retry-After` becomes an absolute
`blockedUntil` in the health file. `status` shows the countdown and `doctor`
flags it as `quota-blocked`. Never retry such a model before that time.

`drift` saves a compact catalog snapshot under
`~/.model-lifeguard/catalog-snapshot.json` and reports added, removed and
repriced models. It changes no harness configuration.

`shadow` predicts the next fallback from the chain, health and provider list. It
skips dead, quota-blocked, unavailable, tool-less and over-budget candidates.
`--probe` tests candidates under the cooperative lock but still writes nothing.
Use it before changing a chain or running a paid probe.

## MCP and notifications

`lifeguard mcp` is a dependency-free JSON-RPC server over stdio. It exposes
`status`, `doctor`, `discover`, `shadow`, `explain` and `drift`, plus health and
drift resources. `probe` and `canary` are intentionally absent so listing tools
cannot spend money.

`lifeguard notify --health` or `--drift` sends a summary through `desktop`,
`ntfy` or `webhook`. Use `--dry-run` first. Webhook URLs and ntfy topics are
secrets and must not be printed.

The community health feed is disabled by default. `feed --enable` opts in,
`feed --preview` shows the sanitized payload, and `feed --publish` is the only
step that shares it. Never enable or publish it without explicit user consent.
The payload contains public model IDs and coarse health signals only; prompts,
answers, keys, session IDs, project names, raw timestamps and raw errors are
stripped in code.

State writes are atomic and private. Probes use an exclusive owner-aware lock.
HTTP servers use constant-time token checks, rate limits and bounded bodies.
Outbound calls have timeouts and reject plaintext remote endpoints that would
carry credentials; `--allow-insecure` is an explicit exception.
`drift --save` refuses stale catalog data unless `--force` is used.

The optional `integrations/opencode` plugin records passive health from real
session steps and completed turns into the same health file. Step outcomes feed
reliability; idle outcomes feed a separate real-task quality history. It ignores
synthetic probe sessions and never stores prompts, responses, project names or
raw provider errors.

The optional `integrations/opencode-fallback` plugin switches models silently
when a provider fails. It reads the health file and skips dead or cooling-down
models. After the cooldown expires it returns the session to the model it was
on before the fallback (`restorePreferred`, on by default), unless the user
picked another model in the meantime. `resume` is off by default, so it never injects a "Continue the task"
message into the chat; switching happens inside the retry hook. If explicitly
enabled, duplicate failure events are ignored so the same prompt is not queued
twice. A quota, credit, auth or gone-model error cools the whole provider, not
only one model, so an exhausted account is not retried model by model while the
UI shows "working". A hand-picked model is never replaced
(`respectUserChoice`) and a paid model never drops to a free one
(`neverDowngradeToFree`); both default to true. A `free-models-per-day` error
blocks the whole free tier for the cooldown window; `preferPaid: true` skips
free models entirely. `tier` is `free`, `balanced` (default), `cheap-paid` or
`paid`. A context-overflow error switches to a model with a larger window
(`growOnContextOverflow`, default true). Never override a user's model
choice unless they ask.

`public` compares a model with published SWE-bench Verified and LiveCodeBench
scores without running those benchmarks. Matching is conservative; ambiguous
leaderboard names require `--benchmark-model`. Use `--save` to store reference
data for policy, doctor and shadow. Public scores keep their source, date and
conditions and are never treated as a local evaluation.

`lifeguard account` manages environment-backed provider accounts. It can read
OpenRouter credits or a generic quota endpoint, store cooldowns and select the
next usable account. Never print or persist the key itself.

`lifeguard bench` runs deterministic capability packs. Paid models require
`--allow-paid`; generated code is never executed and a low score does not make a
live model "dead".

`lifeguard policy` enforces user-authored rules: free-only hours, monthly budget,
provider/model allowlists, denylists, tool support and a benchmark quality floor.
Never change policy or monthly spend without explicit user consent.

`lifeguard alias` resolves renamed model IDs from explicit mappings or models.dev
canonical IDs. Never apply an ambiguous alias automatically.

`lifeguard sync` shares full health files only with machines the user controls.
Endpoint and token must come from the environment, never from stored config.
`lifeguard dashboard` is read-only and defaults to loopback; a token is required
for any non-loopback bind.

The repository also ships a composite GitHub Action and a weekly report
workflow. Hosted runners can run catalog-only checks; probing a real harness
needs a self-hosted runner with its CLI and credentials.

## The probe lock

While `probe` runs it holds `~/.model-lifeguard/probe.lock`. A cooperating
fallback plugin must stand down during that time, otherwise it switches the probe
session away and every verdict becomes "switched-away".

```js
const probing = () => existsSync(join(homedir(), ".model-lifeguard", "probe.lock"))
```

Check it at the top of the retry handler and return early when it exists. The lock
is cleared automatically if older than 30 minutes.

## Discover

`discover` compares the catalog (models.dev, 300+ providers) against a chain and
reports three things:

- **cheaper** — paid models below the chain's cheapest output price
- **free** — free models not in the chain
- **newer** — released within `--days` (default 90)

It never edits configuration. Report the findings and let the user decide, because
changing which model spends money is their call, not a script's.

By default it only considers providers already in the chain, so it does not list
hundreds of models behind credentials nobody has.

## Scheduling

Free tiers change weekly, prices monthly:

```cron
0 4 * * 1   lifeguard probe    >> ~/.model-lifeguard/probe.log 2>&1
0 5 1 * *   lifeguard discover >> ~/.model-lifeguard/discover.log 2>&1
```

On Windows, use `scripts/windows/install-probe-task.ps1`. It registers a
scheduled task that runs the probe every 30 minutes with a hidden window, so
no console flashes up on the desktop. Never point a scheduled task straight at
`node` or `cmd.exe`, those open a visible console window on every run.

## Harnesses that are deliberately not adapted

- **Aider**: its `--message` mode edits files and can auto-commit, so it is not a
  safe liveness probe. It would need `--no-auto-commits`, auto-confirm off, and
  an empty working directory.
- **[DSH]**: detected, but its headless profile has no per-run `--model`, so a
  probe would test the composed default instead of the requested model.
- **T3 Code**: a control surface over other harnesses, not a harness itself.

## Limits to state plainly

- It measures **liveness, basic capability, real-task outcomes and published
  reference scores separately**. A model that passes a canary can still write bad
  code. Local packs are deterministic smoke tests; public benchmarks have their
  own scaffolds, dates and conditions.
- Probing many models at once trips free-tier limits and produces false deaths.
  Keep concurrency at 2–4.
- Prices come from models.dev and can lag the provider's own page.
