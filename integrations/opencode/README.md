# OpenCode passive-health plugin

Records real OpenCode step outcomes into the same health file used by the CLI.
It does not store prompts, answers, session IDs, project names or raw provider
error text.

## Install

From the repository root, add the plugin to `opencode.json(c)`:

```jsonc
{
  "plugins": ["./integrations/opencode"]
}
```

The path is relative to the config file. If the config lives elsewhere, use an
absolute path or a `file://` URL.

## What it records

- `session.step.ended` → successful observation with model and step latency
- `session.step.failed` → failed observation only when the error is a provider
  failure (429, quota, auth, gone model, 5xx, timeout)
- `session.idle` → completed real-task outcome with steps, retries, tool
  failures, model switches and latency

A context overflow, content filter or user abort stays inconclusive and does not
change the previous verdict. Interrupted idle turns are not counted as task
failures. Real-task history is stored separately from liveness observations.

## Safety

- synthetic sessions titled `lifeguard probe …` are ignored, so a result is not
  counted twice
- writes are serialized through a promise queue
- each assistant message is recorded at most once per plugin process
- raw provider error text is discarded; only the category and `retryAfterMs`
  survive
- the plugin is opt-in by installation; nothing is published automatically

The community feed remains separately disabled and requires `feed --enable` plus
`feed --publish`.
