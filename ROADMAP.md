# Roadmap

## Status

- **0.5** — opt-in privacy-safe feed publisher: done
- **0.6** — community aggregator and query API: done
- **0.7** — passive health from real sessions: done
- **0.8** — quota API and account pools: done
- **0.9** — deterministic quality benchmarks: done
- **1.0** — policy engine: done
- **1.1** — dashboard, alias resolver and private multi-machine sync: done

## 0.6 — community intelligence

- **Aggregator service** for `model-lifeguard.feed/v1`: accept opt-in payloads,
  deduplicate, and expose a query API such as
  `GET /models?provider=openrouter&region=eu&minSamples=20`.
- **Global reliability view** built from coarse, anonymised signals. Never store
  prompts, answers, keys, accounts or exact timestamps.
- **Region-aware reporting** only if the user explicitly supplies a coarse region
  such as `eu`, `us`, `asia`. No IP geolocation.
- **Contribution receipts** so a publisher can see what was accepted without
  revealing identity.

## 0.7 — passive health

- Report real successes and failures from harness hooks instead of relying only
  on synthetic probes.
- Keep prompt and response text out of the report: record only model, outcome,
  error category, latency bucket and round time.
- Add an OpenCode plugin adapter that writes passive observations into the health
  file under the same schema.

## 0.8 — quota and account pools

- Read remaining quota from provider APIs where available.
- Support several keys per provider and rotate before switching to a different
  model.
- Estimate time to exhaustion from observed burn rate.

## 0.9 — quality, not just liveness

- Benchmark packs: coding, tool use, structured output, long context, instruction
  following.
- Quality-adjusted cost: "twice the price but 30% fewer retries" should be
  visible.
- Keep benchmarks explicit and opt-in; never silently spend money on them.

## 1.0 — policy engine

- User-authored rules: free-only hours, maximum monthly spend, preferred
  providers, quality floor, allowed model families.
- `lifeguard policy check` before adopting a model.
- Explainability: every suggestion carries the rule or observation that caused
  it.

## Later

- Local dashboard with health timeline, drift and cost.
- Provider alias resolver for renamed models.
- Multi-machine health sharing inside a private network.
- Enterprise controls: signed payloads, retention limits, allowlists.
