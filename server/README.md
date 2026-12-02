# model-lifeguard aggregator

A small dependency-free HTTP service for the opt-in community health feed. This is **not** an LLM inference proxy: it does not serve `/compat/*/v1` or `/chat/completions`. OpenCode providers should use their actual inference endpoints.

## Run

```bash
npm run serve
```

Defaults:

- `HOST=127.0.0.1`
- `PORT=8787`
- `LIFEGUARD_AGGREGATOR_TOKEN` — optional bearer token; when set, every route
  except `/health` and `OPTIONS` requires it
- `LIFEGUARD_AGGREGATOR_CORS_ORIGIN` — optional browser origin allowed by CORS;
  unset means no cross-origin browser access
- `LIFEGUARD_AGGREGATOR_FILE` — optional JSON store path; without it the store is
  memory-only

For a public deployment, bind explicitly and put the service behind TLS:

```bash
HOST=0.0.0.0 PORT=8787 \
LIFEGUARD_AGGREGATOR_TOKEN=replace-me \
LIFEGUARD_AGGREGATOR_FILE=/var/lib/model-lifeguard/store.json \
npm run serve
```

## API

### `POST /v1/feeds`

Accepts `model-lifeguard.feed/v1`. The body is limited to 256 KiB and at most
1,000 models. Every field is validated and sanitized again server-side.

```bash
curl -X POST http://127.0.0.1:8787/v1/feeds \
  -H 'Content-Type: application/json' \
  --data-binary @health-feed.json
```

Response: `202 {"ok":true,"accepted":1,"total":42}`.

### `GET /v1/models`

Filters:

- `provider=opencode`
- `model=hy4-flash-free`
- `harness=opencode`
- `region=eu`
- `ok=true|false`
- `minSamples=20`
- `limit=200` (maximum 500)

```bash
curl 'http://127.0.0.1:8787/v1/models?provider=opencode&ok=false'
```

### `GET /v1/stats`

Returns accepted/rejected counts and current alive/dead totals.

### `GET /health`

Process liveness and current model count. Does not require the bearer token.

## Privacy and abuse controls

- no prompts, answers, account IDs, session IDs, project names or raw errors
- in-memory per-IP rate limit: 60 requests/minute by default
- optional bearer token for the whole API
- JSON store writes are atomic (`temp` + rename)
- no request bodies or authorization headers are logged

The store keeps the newest report per `provider/model/harness/region`. It is a
small community service, not a high-volume database. For heavy traffic, replace
the JSON store with a real database while keeping the same validation boundary.
