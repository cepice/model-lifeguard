# model-lifeguard

**Know which models are alive, free and cheapest — then keep your agent running when one dies.**

Every fallback chain rots. Free tiers expire, promo models vanish, prices change. A
chain written today is partly dead in a month, and you find out one failed request
at a time.

`model-lifeguard` is the missing half of a fallback chain: the part that **checks**.

```bash
npx model-lifeguard probe      # which free models actually answer, right now
npx model-lifeguard discover   # what is newer or cheaper than what you use
npx model-lifeguard status     # what was dead last time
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
| anything else | one adapter file, ~60 lines | [add one](src/adapters/) |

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
  "version": 1,
  "harness": "opencode",
  "checkedAt": "2026-11-28T13:44:02.110Z",
  "models": {
    "opencode/hy4-flash-free": {
      "ok": false,
      "reason": "status-429",
      "detail": "Free usage limit reached.",
      "checkedAt": "2026-11-28T13:44:02.110Z"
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
0 5 1 * *   lifeguard discover >> ~/.model-lifeguard/discover.log 2>&1
```

On Windows, a scheduled task or OpenCode's own automations work the same way.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `LIFEGUARD_HOME` | `~/.model-lifeguard` | where health files and the lock live |

## Limitations

- **It reacts to provider failures, not quality.** A model that answers but
  answers badly is "alive". Judging quality needs benchmarks, not a probe.
- **Free tiers rate limit.** Probing 30 models at once will trip limits and
  produce false "dead" verdicts. Keep `--concurrency` low.
- **Prices come from models.dev**, which can lag a provider's own pricing page.
  Treat `discover` as a hint to check, not as billing truth.
- **Codex and [CC] cannot be probed through an API**, so each model costs a
  process start. Prefer `--limit` there.

## License

MIT
