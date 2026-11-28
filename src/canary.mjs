// Capability canaries.
//
// "Reply OK" only proves that a model can emit tokens. An agent needs more: JSON,
// instruction following and tool calls. A model can pass a liveness probe and
// still be useless in a real loop, so these tests are deliberately small and
// deterministic.

const TEXT_MARKER = "LG_TEXT_OK"
const TOOL_MARKER = "LG_TOOL_OK"

function textOf(result) {
  return String(result?.text ?? "").trim()
}

function hasMarker(result, marker) {
  return new RegExp(marker, "i").test(textOf(result))
}

function parseJsonLoose(text) {
  const cleaned = textOf({ text }).replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")
  const start = cleaned.indexOf("{")
  const end = cleaned.lastIndexOf("}")
  if (start < 0 || end <= start) return undefined
  try {
    return JSON.parse(cleaned.slice(start, end + 1))
  } catch {
    return undefined
  }
}

export const CANARIES = {
  text: {
    id: "text",
    prompt: `Reply with exactly ${TEXT_MARKER} and nothing else.`,
    validate: (result) => hasMarker(result, TEXT_MARKER),
  },
  json: {
    id: "json",
    prompt: `Return only a valid JSON object: {"lifeguard":true,"marker":"${TEXT_MARKER}"}`,
    validate: (result) => {
      const value = parseJsonLoose(textOf(result))
      return value?.lifeguard === true && value?.marker === TEXT_MARKER
    },
  },
  tools: {
    id: "tools",
    prompt: `Use your shell tool to run: printf ${TOOL_MARKER}
Then reply with exactly ${TOOL_MARKER} and nothing else.`,
    validate: (result) => {
      const called = typeof result?.toolCalls === "number" ? result.toolCalls > 0 : hasMarker(result, TOOL_MARKER)
      return called && hasMarker(result, TOOL_MARKER)
    },
  },
}

export function suiteNames() {
  return Object.keys(SUITES)
}

export const SUITES = {
  basic: ["text", "json"],
  agent: ["text", "json", "tools"],
}

/**
 * @param adapter   harness adapter with test(model, { prompt, timeoutMs })
 * @param model     { providerID, id, key }
 * @param options   suite: "basic" | "agent"; timeoutMs per canary
 */
export async function runCanaries({ adapter, model, suite = "basic", timeoutMs = 90_000, onResult }) {
  const ids = SUITES[suite] ? [...SUITES[suite]] : [suite]
  const capabilities = {}
  const tests = []
  let alive = false

  for (const id of ids) {
    const canary = CANARIES[id]
    if (!canary) throw new Error(`unknown canary "${id}"`)

    const result = await adapter.test(model, { prompt: canary.prompt, timeoutMs })
    // A provider refusal is not a capability failure — the model is dead. Stop.
    if (result?.ok === false) {
      tests.push({ id, ok: false, reason: result.reason, detail: result.detail, providerFailure: true })
      capabilities[id] = false
      const report = {
        ok: false,
        reason: result.reason,
        detail: result.detail,
        latencyMs: result.latencyMs,
        capabilities,
        tests,
      }
      onResult?.(report)
      return report
    }

    if (result?.ok === true) {
      const passed = canary.validate(result)
      capabilities[id] = passed
      tests.push({
        id,
        ok: passed,
        latencyMs: result.latencyMs,
        toolCalls: result.toolCalls,
      })
      if (id === "text") alive = true
    } else {
      capabilities[id] = null
      tests.push({ id, ok: null, reason: result?.reason, detail: result?.detail })
    }
    onResult?.(tests.at(-1))
  }

  const failed = Object.entries(capabilities)
    .filter(([, value]) => value === false)
    .map(([id]) => id)
  const report = {
    ok: alive,
    reason: failed.length ? `capability-failed:${failed.join(",")}` : alive ? "ok" : "inconclusive",
    capabilities,
    tests,
    latencyMs: tests[0]?.latencyMs,
  }
  return report
}
