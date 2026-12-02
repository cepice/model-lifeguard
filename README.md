# model-lifeguard

**Know which models are alive, free and cheapest — then keep your agent running when one dies.**

Every fallback chain rots. Free tiers expire, promo models vanish, prices change. A
chain written today is partly dead in a month, and you find out one failed request
at a time.

`model-lifeguard` is the missing half of a fallback chain: the part that **checks**.

```bash
npx model-lifeguard probe      # which free models actually answer, right now
npx model-lifeguard discover   # what is newer or cheaper than what you use
npx model-lifeguard status     # health, reliability and quality evidence
npx model-lifeguard public --model openai/gpt-4o  # compare published benchmark scores
```

## The problem

Automatic model fallback already exists — for OpenCode, Codex, [CC], and as
gateways in front of all of them. What none of them do is tell you **which models
are still worth putting in the chain**.

So chains are written by hand, from memory, and never revisited:

- a free model is quietly rate limited → every turn wastes a request on it
- a cheaper model appears → nobody notices
- a promo ends → the chain silently gets more expensive

`model-lifeguard` produces a **health file** and a **report**. Your fallback
plugin reads the health file and skips what is dead. You read the report and
decide what to adopt.

## What makes it harness-independent

The catalog comes from [models.dev](https://models.dev) — 300+ providers, prices,
release dates, tool support — not from any one harness. The probe runs *through*
a harness, so it measures what you would actually get.

| Harness | How it is tested | Status |
| --- | --- | --- |
| OpenCode | server HTTP API, one session per model | working |
| Codex | `codex exec -m <model>` | working |
| [CC] | `claude -p --model <model>` | working |
| Pi | `pi --print --model <model> <prompt>` | working |
| Gemini CLI | `gemini -p <prompt> -m <model> --approval-mode plan` | working |
| Goose | `goose run --provider <p> --model <model> -t <prompt>` | working |
| [DSH] | no per-run model override | diagnostics only |
| T3 Code | a control surface, not a harness | use the harness below it |
| anything else | one adapter file, ~60 lines | [add one](src/adapters/) |

Pi's print mode prints the final answer and exits, which fits the same one-shot
shape as Codex and [CC]. Gemini CLI uses `-p` for headless mode and plan
approval so a probe cannot modify the workspace. Goose takes a provider and a
model together, because its model lookup is scoped to a provider. [DSH] is detected but not probed: its headless profile
uses the composed default model and has no per-run `--model` flag, so a probe
would test the wrong model. T3 Code drives other harnesses, so configure the
harness it runs rather than T3 itself.

### Why Aider is not supported

Aider's one-shot mode (`aider --message`, `-m`) edits files and can commit
automatically. A probe must be a harmless liveness check, so running Aider
would risk changing the working tree or creating a commit. Its model selection
also depends on configuration rather than a clean per-run flag, so the probe
could test a different model than the one being measured.

Adding Aider would need a dedicated adapter with `--no-auto-commits`,
auto-confirm disabled, and an empty working directory. Until then it is
deliberately left out.

Adding a harness means adding one factory to `src/adapters/index.mjs`.

## Install

```bash
npm install -g model-lifeguard
# or run without installing
npx model-lifeguard probe
```

Requires Node 20+. No dependencies.

## Commands

### `probe`

Tests models and writes the health file.

```bash
lifeguard probe                      # free models, through the first detected harness
lifeguard probe --harness codex      # a specific harness
lifeguard probe --paid               # include paid models
lifeguard probe --limit 20           # just the first 20
lifeguard probe --concurrency 2      # be gentle with free tiers
```

```
probing 8 model(s) through opencode, 3 at a time (free only)
DEAD opencode/hy4-flash-free (status-429)
OK   opencode-go/hungerg-free
...
5 alive, 3 dead, 0 inconclusive -> ~/.model-lifeguard/health-opencode.json
```

A model is marked **dead** when the provider refused: an HTTP status (401, 402,
403, 404, 429, 5xx), a quota or credit message, a rate limit, a timeout, or a
model that no longer exists. A harness crash or an unreadable response is
**inconclusive** and keeps the previous verdict, so one bad run cannot disable a
model that works.

### `discover`

Compares the catalog against your chain.

```bash
lifeguard discover
lifeguard discover --chain "openai/gpt-6.2,anthropic/sonnet-5"
lifeguard discover --days 30
```

```
chain: 31 entries
providers considered: opencode-go, openrouter, refuseless, tokenharbor, opencode
cheapest paid output in chain: $0.08/Mtok
verdict: 4 cheaper, 52 free, 148 new

Cheaper than the chain (4):
  openrouter/upstage/solar-mini-4-5  $0.01/$0.04 per Mtok
  openrouter/inclusionai/ling-3.0-tiny  $0.015/$0.045 per Mtok
```

By default it only considers providers already in your chain, so it does not list
hundreds of models behind credentials you do not have. Use `--providers` to widen
it.

It never edits your config. Deciding which model spends your money is not a
script's call.

### `status`

```bash
lifeguard status
lifeguard status --harness codex --json
```

Every definite probe is kept as a bounded observation, so `status` can now show a
reliability ranking for the last seven days:

```
reliability (best first, last 7 days):
  100  limited   opencode-go/hungerg-free  2 sample(s)  p95 2490ms
```

A score below 80 or an active failure streak becomes `degraded`. The latest
verdict still decides whether a plugin skips the model.

### `doctor`

Lints a chain before it costs real requests.

```bash
lifeguard doctor
lifeguard doctor --max-attempts 10 --min-context 200000
```

It reports, with concrete fixes:

- providers this harness cannot reach
- duplicates and malformed entries
- models without tool support
- models that were dead at the last probe
- paid models placed after the retry budget
- chains longer than OpenCode's ten-attempt allowance
- context windows below your `--min-context`

```text
ERROR unreachable-paid openrouter/~z-ai/glm-flash-latest: Entry 10 is paid but
      OpenCode allows only 10 attempts per step.
      fix: Move it to position 10 or earlier.
```

`doctor` exits non-zero when it finds an error, so it can be used in CI.

### `canary`

`"Reply OK"` only proves that a model emits tokens. A canary checks whether it
can do agent work.

```bash
lifeguard canary --model opencode-go/hungerg-free --suite basic
lifeguard canary --model opencode-go/hungerg-free --suite agent
```

| Suite | Checks |
| --- | --- |
| `basic` | exact text instruction, valid JSON |
| `agent` | basic plus an actual tool call |

```
canary opencode-go/hungerg-free (basic) through opencode
  PASS text 2490ms
  PASS json 2481ms
```

Results are stored under `capabilities` in the health file. A tool call may show
`SKIP` when the harness requires interactive permission approval — that means
"not verified", not "broken". Provider refusals stop the suite immediately.

### `explain`

Reconstructs why a session ended on a different model. OpenCode only.

```bash
lifeguard explain                         # current OPENCODE_SESSION_ID
lifeguard explain ses_e0002cc40ffed86oey41VB2diC
lifeguard explain --json
```

```
session: ses_e0002cc40... — Rodokmen
outcome: completed
models: opencode-go/hungerg-free → opencode-go/hy4-flash-free
switches: 3, failures: 0, retries: 0

switches:
  opencode-go/hungerg-free → opencode-go/beam-free
  opencode-go/beam-free → opencode-go/hungerg-free
  opencode-go/hungerg-free → opencode-go/hy4-flash-free
```

### Quota and reset tracking

A 429 with `retryAfterMs` or a `Retry-After` header now becomes an absolute
`blockedUntil` timestamp. It is stored in the health file and shown as a
countdown by `status`:

```
quota cooldowns:
  opencode/hy4-flash-free  ready in 8h 33m (status-429)
```

`doctor` reports the same entries as `quota-blocked`, and a successful probe
clears the cooldown. A known reset is respected; a model is not retried just
because a few minutes passed.

### `drift`

Compares the current `models.dev` catalog with the last saved snapshot and
reports added, removed and materially changed models.

```bash
lifeguard drift                 # first run saves a baseline
lifeguard drift --save          # compare, then replace the baseline
lifeguard drift --threshold 10  # only price moves of 10%+ 
```

```
drift: 2 added, 1 removed, 3 changed
previous snapshot: 2026-11-28T16:10:49.044Z

changed:
  ~ openrouter/x  output: 0.08 → 0.12 (+50%)
```

The snapshot lives at `~/.model-lifeguard/catalog-snapshot.json`. It is data,
not configuration — nothing in your harness changes.

### `shadow`

Predicts what would happen on the next failure, without writing health data or
editing configuration.

```bash
lifeguard shadow
lifeguard shadow --from opencode-go/hungerg-free
lifeguard shadow --probe          # test candidates, still save nothing
lifeguard shadow --probe --paid   # allow paid models in the probe
```

```
shadow: from opencode-go/hungerg-free
would switch to: opencode-go/hy4-flash-free (position 2)
estimated: free, reliability 100/100

no health file or configuration was changed.
```

Skipped candidates are listed with reasons: `dead`, `quota-blocked`,
`provider-unavailable`, `no-tools`, `low-reliability` or `beyond-retry-budget`.
`--probe` holds the same cooperative lock as `probe`, but never calls `save()`.

## MCP server

Any MCP-capable agent can use the diagnostic layer directly.

```bash
lifeguard mcp
# or from a checkout
node /path/to/model-lifeguard/bin/lifeguard.mjs mcp
```

OpenCode configuration for a local checkout:

```jsonc
{
  "mcp": {
    "servers": {
      "model-lifeguard": {
        "type": "local",
        "command": ["node", "C:/path/to/model-lifeguard/bin/lifeguard.mjs", "mcp"]
      }
    }
  }
}
```

After an npm release, `["npx", "model-lifeguard", "mcp"]` works the same way.

The server exposes:

- tools: `lifeguard_status`, `lifeguard_doctor`, `lifeguard_discover`,
  `lifeguard_shadow`, `lifeguard_explain`, `lifeguard_drift`
- resources: `lifeguard://health`, `lifeguard://drift`
- prompts: `diagnose-model-failure`, `audit-fallback-chain`

`probe` and `canary` are deliberately **not** exposed: merely listing MCP tools
must never be able to spend money.

## Notifications

```bash
lifeguard notify --health --dry-run
lifeguard notify --health --provider ntfy --topic my-private-topic
lifeguard notify --drift --provider webhook --url https://example.com/hook
lifeguard notify --title "Model alert" --message "Primary is out of quota"
```

Providers:

- `desktop` — native Windows/macOS/Linux notification
- `ntfy` — POST to `https://ntfy.sh/<topic>` or a custom `--url`
- `webhook` — JSON POST with `source`, `title`, `message`, `level` and `at`

`--health` and `--drift` build the message automatically. `--dry-run` prints the
payload without contacting anything. Webhook URLs and topics are treated as
secrets: they are never printed.

A cron can send a weekly summary:

```cron
0 4 * * 1   lifeguard probe && lifeguard notify --health --provider ntfy --topic my-private-topic
```

## Opt-in community health feed

The feed is **disabled by default** and publishing is a separate, explicit step.

```bash
lifeguard feed                 # show enabled/disabled
lifeguard feed --enable        # opt in
lifeguard feed --preview       # inspect exactly what would be shared
lifeguard feed --publish --url https://example.com/feed
lifeguard feed --disable       # opt out
```

For a file instead of HTTP:

```bash
lifeguard feed --publish --output health-feed.json
```

The payload uses the portable schema `model-lifeguard.feed/v1`:

```json
{
  "schema": "model-lifeguard.feed/v1",
  "generatedAt": "2026-11-28T22:50:42.729Z",
  "models": [
    {
      "providerID": "opencode",
      "modelID": "hy4-flash-free",
      "harness": "opencode",
      "ok": false,
      "reason": "rate_limit",
      "checkedAt": "2026-11-28T22:00:00.000Z",
      "samples": 3,
      "successRate": 0.333,
      "quotaBlocked": true,
      "latencyBucket": "1-3s"
    }
  ]
}
```

Privacy rules are enforced in code, not just documented:

- no prompts, answers or raw provider error bodies
- no API keys, account IDs, session IDs, project names or filesystem paths
- timestamps rounded to the hour
- latency reduced to a bucket (`lt-1s`, `1-3s`, `3-10s`, `gte-10s`)
- reasons reduced to categories (`rate_limit`, `quota`, `auth`, `gone`, `server`, `timeout`, `error`)
- old observations dropped after 48 hours by default
- capabilities excluded unless explicitly enabled in `feed.json`

The endpoint and token are supplied at publish time and never printed:

```bash
export LIFEGUARD_FEED_URL="https://example.com/feed"
export LIFEGUARD_FEED_TOKEN="optional-bearer-token"
lifeguard feed --publish
```

The repository includes an optional `feed.yml` workflow. It runs only when the
repository variable `LIFEGUARD_FEED_ENABLED` is `true`; the destination is read
from the `LIFEGUARD_FEED_URL` secret. No secret means no feed job.

## Community aggregator

A dependency-free server for collected feeds is included under `server/`.

```bash
npm run serve
# HOST=127.0.0.1 PORT=8787 by default
```

Endpoints:

- `POST /v1/feeds` — validate, sanitize and merge a feed
- `GET /v1/models?provider=opencode&ok=false` — query community observations
- `GET /v1/stats` — accepted/rejected and alive/dead totals
- `GET /health` — liveness

Set `LIFEGUARD_AGGREGATOR_TOKEN` to require a bearer token and
`LIFEGUARD_AGGREGATOR_FILE` for a persistent JSON store. Request bodies are
limited to 256 KiB, feeds to 1,000 models, and the server applies a per-IP rate
limit. See `server/README.md` for deployment details.

## Passive health from real sessions

`integrations/opencode` is an optional OpenCode plugin that records real step
outcomes into `health-opencode.json`:

```jsonc
{
  "plugins": ["./integrations/opencode"]
}
```

It listens to `session.step.ended`, `session.step.failed` and `session.idle`.
Step events feed liveness and reliability. Completed idle turns feed a separate
real-task quality history: outcome, steps, retries, tool failures, model switches
and latency. Prompts, answers, project names, session IDs and raw provider text
are never stored. Interrupted turns are not counted as model failures. Synthetic
`lifeguard probe` sessions are ignored so results are not counted twice. Writes
are serialized and each event is recorded once per process.

See `integrations/opencode/README.md`.

## Automatic model fallback (optional)

`integrations/opencode-fallback` switches OpenCode to the next model when a
provider fails. It reads the same health file as the CLI and skips dead or
cooling-down candidates.

```jsonc
{
  "plugins": [
    {
      "package": "./integrations/opencode-fallback",
      "options": {
        "chain": ["provider/model", "provider/fallback"],
        "resume": false
      }
    }
  ]
}
```

`resume` is **off by default**: the plugin does not add "Continue the task"
messages to the chat. The retry hook switches model and retries the same step.

`tier` picks what may be spent: `free` (never pay), `balanced` (free first,
default), `cheap-paid` (paid only, cheapest output price first) or `paid`
(paid only, chain order). A context-overflow error switches to a model with a
larger window instead of failing the turn.

A free daily cap (`free-models-per-day`) is shared by every free model, so one
hit blocks the whole free tier for the cooldown window instead of failing model
by model. Set `preferPaid: true` to skip free models entirely.

A model you pick by hand is never replaced, and a paid model never drops to a
free one: `respectUserChoice` and `neverDowngradeToFree` both default to true.
A free tier is a different quality class, so a silent downgrade would change the
answer you are paying for. Set either option to `false` to opt out.

An exhausted account fails for every model it serves, so a quota, credit, auth
or gone-model error cools the **whole provider**, not just that model. The next
attempt waits `quotaRetryDelayMs` (default 250 ms) instead of the usual retry
delay, and a relaxed pick prefers providers that are not cooling down. Before
this, the chain walked through every `opencode-go` model at three seconds each
while OpenCode kept showing "working".
If you explicitly enable `resume`, duplicate failure events are ignored so the
same prompt is not queued twice. See
`integrations/opencode-fallback/README.md`.

## Quota API and account pools

API keys stay in environment variables. `accounts.json` stores only local labels
and variable names, never key values.

```bash
lifeguard account add --provider openrouter --id main --env OPENROUTER_API_KEY
lifeguard account add --provider openrouter --id backup --env OPENROUTER_API_KEY_2
lifeguard account list
lifeguard account status --provider openrouter
lifeguard account next --provider openrouter
```

`status` reads OpenRouter's credits endpoint and stores remaining quota, reset
information and cooldowns in `account-state.json`. A generic provider can use a
custom quota endpoint:

```bash
lifeguard account add --provider my-gateway --id main --env MY_GATEWAY_KEY \
  --endpoint https://gateway.example.com/usage
```

`next` performs round-robin selection and skips accounts with missing keys,
active cooldowns or zero remaining quota. It prints only the account label, never
the key. This gives a fallback layer a usable account before it has to change the
model.

## Deterministic quality benchmarks

Liveness is not quality. `bench` runs small, repeatable packs and stores the
result under `benchmarks` in the health file.

```bash
lifeguard bench --model opencode-go/hungerg-free --pack basic
lifeguard bench --model opencode-go/hungerg-free --pack reasoning
lifeguard bench --model opencode-go/hungerg-free --pack coding
lifeguard bench --model opencode-go/hungerg-free --pack agent
lifeguard bench --model provider/paid-model --pack basic --allow-paid
```

| Pack | Checks |
| --- | --- |
| `basic` | exact instruction, structured JSON |
| `reasoning` | basic + arithmetic, sequence, negation, ordering constraints, probability |
| `coding` | basic + deterministic off-by-one, null-guard and async-error fixes |
| `agent` | basic + a real tool call |

```
benchmark opencode-go/hungerg-free (basic) through opencode
  PASS text
  PASS json
score: 100/100 (3/3)
```

Rules:

- paid models require `--allow-paid`
- generated code is **never executed**
- no user data is sent
- a low score does not mark a live model dead; liveness and quality stay separate
- tool checks may be `SKIP` when the harness needs interactive permission

These are capability checks, not a claim about general model quality. The
coding pack checks source text deterministically; it never executes generated
code.

## Public benchmark reference scores

You can compare a model with published results without running those benchmarks:

```bash
lifeguard public --model openai/gpt-4o
lifeguard public --model anthropic/claude-sonnet-4 --source swe-bench-verified-bash
lifeguard public --model openai/gpt-4o --benchmark-model "GPT 4o" --save
lifeguard public --model openai/gpt-4o --refresh --json
```

Two sources are supported:

| Source | What it measures | Important condition |
| --- | --- | --- |
| `swe-bench-verified-bash` | SWE-bench Verified % resolved | Only comparable `mini-SWE-agent` rows; the agent scaffold is part of the score |
| `livecodebench-code-generation` | LiveCodeBench pass@1 | Mean over the official release_v6 per-question JSON; the published set is historical |

The command stores no model calls and spends no tokens. Data is cached for 12
hours under `~/.model-lifeguard/public-benchmarks-cache.json`. `--save` stores
the report under the model's `publicBenchmarks` health entry so policy, doctor,
shadow, status and the dashboard can use it later.

Matching is conservative. Provider/model IDs, display names, canonical IDs and
families are normalized, but if multiple leaderboard rows match, no score is
selected automatically. Use `--benchmark-model` with the exact published name.
Every match keeps its source URL, date, sample count, checked flag and evaluation
conditions.

These scores are **reference data**, not a local evaluation, not a guarantee of
quality, and not directly comparable across different scaffolds or datasets.

## Policy engine

`policy.json` expresses user-authored constraints. It never chooses a model on
its own; it answers whether a candidate is allowed.

```bash
lifeguard policy init
lifeguard policy set --timezone Europe/Prague --max-monthly-usd 10 --quality-floor 70
lifeguard policy set --public-quality-floor 65 --public-benchmark swe-bench-verified-bash
lifeguard policy set --task-quality-floor 80 --task-min-samples 5
lifeguard policy set --free-hours 22:00-06:00 --deny-provider refuseless
lifeguard policy set --allow-model "opencode-go/*,openrouter/z-ai/*"
lifeguard policy show
lifeguard policy check --chain "opencode-go/hungerg-free,refuseless/deepseek-v4.1-flash-fast" \
  --monthly-spend 11
```

Example policy:

```json
{
  "version": 1,
  "timezone": "Europe/Prague",
  "maxMonthlyUsd": 10,
  "qualityFloor": 70,
  "publicQualityFloor": null,
  "publicBenchmark": "swe-bench-verified-bash",
  "taskQualityFloor": null,
  "taskMinSamples": 5,
  "freeOnlyHours": [{ "start": "22:00", "end": "06:00" }],
  "preferProviders": ["opencode-go"],
  "denyProviders": ["refuseless"],
  "allowModels": [],
  "denyModels": [],
  "requireTools": true
}
```

Rules:

- `freeOnlyHours` supports overnight ranges and uses an IANA timezone
- `maxMonthlyUsd` blocks paid models once supplied spend reaches the budget;
  `LIFEGUARD_MONTHLY_SPEND_USD` can provide it automatically
- `qualityFloor` uses the latest stored local benchmark score; missing scores
  are rejected rather than guessed
- `publicQualityFloor` uses a stored, unambiguous public reference score and
  rejects missing or stale data
- `taskQualityFloor` uses completed real-task outcomes and requires
  `taskMinSamples`; interrupted turns do not count
- provider/model allowlists and denylists support `*` and `?` wildcards
- `doctor` reports policy violations as errors
- `shadow` skips policy-denied candidates and shows the exact rule

`policy check` exits non-zero when any candidate is denied, so it is safe in CI.

## Alias resolver

Providers rename models. `alias` keeps a stale chain usable and suggests a
replacement instead of silently dropping the entry.

```bash
lifeguard alias list
lifeguard alias add --from old/deepseek-flash --to opencode/deepseek-v4.1-flash-free
lifeguard alias resolve --from old/deepseek-flash
lifeguard alias check --chain "old/deepseek-flash,opencode-go/hungerg-free"
```

Resolution order:

1. exact catalog ID
2. explicit alias from `aliases.json`
3. `canonical_model_id` published by models.dev

`doctor` reports `alias-available` with the concrete replacement. Ambiguous
canonical matches are reported as `alias-ambiguous` and are never auto-applied.

## Private multi-machine sync

The community feed is public and sanitized. Sync is the opposite: full health
files between machines you control, protected by a bearer token.

```bash
lifeguard sync init --machine-id laptop --harness opencode
export LIFEGUARD_SYNC_URL="https://sync.example.com"
export LIFEGUARD_SYNC_TOKEN="replace-me"
lifeguard sync push --harness opencode
lifeguard sync pull --harness opencode
```

Run the private relay:

```bash
LIFEGUARD_SYNC_TOKEN=replace-me \
LIFEGUARD_SYNC_FILE=/var/lib/model-lifeguard/private.json \
HOST=127.0.0.1 PORT=8789 \
npm run serve-private
```

`sync.json` stores only the machine ID and harness list — no endpoint and no
token. Observations from machines are merged and deduplicated; the newest
verdict wins and history is bounded. The relay refuses to start without a token.

## Local dashboard

A read-only web view over health, chain issues, reliability, local and public
quality evidence, real-task outcomes, drift, accounts and policy.

```bash
lifeguard dashboard
# http://127.0.0.1:8788
```

Defaults to loopback only, with no external assets. For a non-loopback bind,
`LIFEGUARD_DASHBOARD_TOKEN` is mandatory:

```bash
LIFEGUARD_DASHBOARD_TOKEN=replace-me HOST=0.0.0.0 PORT=8788 \
lifeguard dashboard
```

Open with `?token=replace-me` or send `Authorization: Bearer replace-me`. There
are no write endpoints.

## GitHub Action

The repository includes a composite action at `action.yml`:

```yaml
- uses: cepice/model-lifeguard@v1.9.0
  with:
    command: doctor
    args: "--json"
```

For a local checkout:

```yaml
- uses: ./path/to/model-lifeguard
  with:
    command: discover
```

`ci.yml` runs the tests and package dry-run. `scheduled.yml` uploads a weekly
`discover`/`doctor` report as an artifact, with no secrets required. A scheduled
`probe` needs a self-hosted runner with the harness CLI and its credentials;
GitHub-hosted runners do not have them.

## Using the health file from a fallback plugin

This is the point of the whole thing. Any plugin can read it:

```js
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"

const health = JSON.parse(
  readFileSync(join(homedir(), ".model-lifeguard", "health-opencode.json"), "utf8"),
)

const dead = new Set(
  Object.entries(health.models)
    .filter(([, entry]) => entry.ok === false)
    .map(([key]) => key),
)

// then, when picking the next model:
if (dead.has(candidateKey)) continue
```

The file is plain JSON, so this works in any language and any harness:

```json
{
  "version": 3,
  "harness": "opencode",
  "checkedAt": "2026-11-28T13:44:02.110Z",
  "models": {
    "opencode/hy4-flash-free": {
      "ok": false,
      "reason": "status-429",
      "detail": "Free usage limit reached.",
      "checkedAt": "2026-11-28T13:44:02.110Z",
      "quota": {
        "blockedUntil": "2026-11-28T22:17:02.110Z",
        "retryAfterMs": 30780000,
        "reason": "status-429",
        "checkedAt": "2026-11-28T13:44:02.110Z"
      },
      "observations": [
        {
          "ok": false,
          "reason": "status-429",
          "at": "2026-11-28T13:44:02.110Z"
        }
      ]
    },
    "opencode-go/hungerg-free": {
      "ok": true,
      "reason": "capability-failed:tools",
      "checkedAt": "2026-11-28T15:57:51.548Z",
      "latencyMs": 2490,
      "capabilities": {
        "text": true,
        "json": true,
        "checkedAt": "2026-11-28T15:57:51.548Z"
      },
      "observations": []
    }
  }
}
```

## The probe lock

A probe has to reach the model it is testing. If a fallback plugin is active it
will switch the probe session away, and the verdict becomes meaningless.

So `probe` creates `~/.model-lifeguard/probe.lock` for its duration, and
cooperating plugins stand down while it exists:

```js
import { existsSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"

const probing = () => existsSync(join(homedir(), ".model-lifeguard", "probe.lock"))
```

A lock older than 30 minutes is treated as abandoned and cleared automatically, so
a crashed probe cannot silence your fallback forever.

Use `--no-lock` if you know your harness has no fallback plugin.

## Scheduling it

Free tiers change weekly; prices change monthly. Two crons is enough:

```cron
0 4 * * 1   lifeguard probe    >> ~/.model-lifeguard/probe.log 2>&1
0 4 * * 2   lifeguard drift    >> ~/.model-lifeguard/drift.log 2>&1
0 5 1 * *   lifeguard discover >> ~/.model-lifeguard/discover.log 2>&1
```

On Windows, a scheduled task or OpenCode's own automations work the same way.

### Windows: scheduled task without a flashing console

A scheduled task that runs in your session opens a console window every time it
fires. Run it every 30 minutes and a terminal keeps popping up over your work.

Use the bundled installer. It registers the task so it starts hidden:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/windows/install-probe-task.ps1
```

Options:

| Flag | Default | Meaning |
| --- | --- | --- |
| `-TaskName` | `Model-lifeguard probe` | name of the scheduled task |
| `-IntervalMinutes` | `30` | how often the probe runs |
| `-Harness` | `opencode` | harness adapter to probe |
| `-Concurrency` | `3` | models tested at once, keep it low |
| `-SkillRoot` | repository root | where `bin/lifeguard.mjs` lives |
| `-LogPath` | `~/.model-lifeguard/probe.log` | where output goes |
| `-RunNow` | off | start the task once to verify it |
| `-Remove` | off | unregister the task and delete the wrappers |

It writes two files under `~/.model-lifeguard` (or `LIFEGUARD_HOME`):

- `probe.cmd` - the probe command, with the log redirect
- `probe-hidden.vbs` - starts it with window style `0`, so nothing appears

The task itself is registered with `<Hidden>true</Hidden>`, so it also stays out
of the Task Scheduler UI, and it runs on battery so a laptop does not silently
skip it.

To undo everything:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/windows/install-probe-task.ps1 -Remove
```

If you write your own task instead, do not point it straight at `node` or
`cmd.exe`. Those show a window. Point it at `wscript.exe` with a small VBS
wrapper that passes window style `0`.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `LIFEGUARD_HOME` | `~/.model-lifeguard` | where health files and the lock live |

## Reliability and security hardening

State files are written atomically with private permissions. A corrupt health
file is moved aside as `*.broken-*` and replaced with an empty one instead of
breaking every command. Concurrent probe/passive writes are serialized.

`probe`, `canary`, `bench` and `shadow --probe` use an exclusive, owner-aware
lock file. A second probe refuses to start, a stale lock is removed only when
its PID is gone, and errors always release the lock.

HTTP servers enforce bearer tokens in constant time, per-IP rate limits, JSON
content types, body limits, security headers and bounded request bodies. The
aggregator and dashboard refuse a non-loopback bind without a token. A dashboard
query token is accepted only on loopback; use `Authorization: Bearer …`
elsewhere. Never put the token in a URL you intend to log or share.

Outbound requests have a 15-second timeout by default (`--timeout`). Remote
HTTP endpoints that would receive credentials are rejected unless they are
loopback or `--allow-insecure` is passed explicitly.

Catalog data is cached on disk and survives outages. Stale data is reported, and
`drift --save` refuses it unless `--force` is given. Empty or future-dated
catalogs are rejected.

## Limitations

- **Liveness is not quality.** A model can answer every probe and still write
  bad code. Local packs, real-task outcomes and public benchmark scores are
  separate signals; none proves general quality.
- **Free tiers rate limit.** Probing 30 models at once will trip limits and
  produce false "dead" verdicts. Keep `--concurrency` low.
- **Prices come from models.dev**, which can lag a provider's own pricing page.
  Treat `discover` as a hint to check, not as billing truth.
- **Codex and [CC] cannot be probed through an API**, so each model costs a
  process start. Prefer `--limit` there.
- **Public benchmark scores are not apples-to-apples by default.** SWE-bench
  includes an agent scaffold; LiveCodeBench's published release is historical.
  Read the stored conditions before using a floor.

## License

MIT
