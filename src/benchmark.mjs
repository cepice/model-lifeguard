// Small, deterministic benchmark packs.
//
// These are not a claim about general model quality. They are cheap, repeatable
// checks for the capabilities an agent loop actually needs. No generated code is
// executed and no user data is sent.

const TEXT_MARKER = "LG_BENCH_OK"
const TOOL_MARKER = "LG_BENCH_TOOL_OK"

function textOf(result) {
  return String(result?.text ?? "").trim()
}

function includes(result, value) {
  return textOf(result).toLowerCase().includes(String(value).toLowerCase())
}

function jsonObject(result) {
  const text = textOf(result).replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")
  const start = text.indexOf("{")
  const end = text.lastIndexOf("}")
  if (start < 0 || end <= start) return undefined
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    return undefined
  }
}

export const CASES = {
  text: {
    id: "text",
    prompt: `Reply with exactly ${TEXT_MARKER} and nothing else.`,
    validate: (result) => includes(result, TEXT_MARKER),
    weight: 1,
  },
  json: {
    id: "json",
    prompt: `Return only valid JSON: {"ok":true,"marker":"${TEXT_MARKER}","items":[1,2,3]}`,
    validate: (result) => {
      const value = jsonObject(result)
      return value?.ok === true && value?.marker === TEXT_MARKER && Array.isArray(value?.items) && value.items.length === 3
    },
    weight: 2,
  },
  arithmetic: {
    id: "arithmetic",
    prompt: "What is 17 * 23? Reply with only the number.",
    validate: (result) => /^391\b/.test(textOf(result)),
    weight: 1,
  },
  sequence: {
    id: "sequence",
    prompt: "Continue the sequence with one number only: 2, 3, 5, 8, 13,",
    validate: (result) => /^21\b/.test(textOf(result)),
    weight: 1,
  },
  negation: {
    id: "negation",
    prompt: "All glips are zorns. No zorn is blue. Can a glip be blue? Reply only yes or no.",
    validate: (result) => /^no\b/i.test(textOf(result)),
    weight: 2,
  },
  tools: {
    id: "tools",
    prompt: `Use your shell tool to run: printf ${TOOL_MARKER}\nThen reply with exactly ${TOOL_MARKER} and nothing else.`,
    validate: (result) => {
      const called = typeof result?.toolCalls === "number" ? result.toolCalls > 0 : includes(result, TOOL_MARKER)
      return called && includes(result, TOOL_MARKER)
    },
    weight: 3,
  },
}

export const PACKS = {
  basic: ["text", "json"],
  reasoning: ["text", "json", "arithmetic", "sequence", "negation"],
  agent: ["text", "json", "tools"],
}

export function packNames() {
  return Object.keys(PACKS)
}

export async function runBenchmark({ adapter, model, pack = "basic", timeoutMs = 90_000, onResult }) {
  const ids = PACKS[pack] ? [...PACKS[pack]] : [pack]
  const cases = []
  let earned = 0
  let possible = 0

  for (const id of ids) {
    const testCase = CASES[id]
    if (!testCase) throw new Error(`unknown benchmark case: ${id}`)
    possible += testCase.weight
    const result = await adapter.test(model, { prompt: testCase.prompt, timeoutMs })

    if (result?.ok === false) {
      cases.push({ id, ok: false, providerFailure: true, reason: result.reason, weight: testCase.weight })
      onResult?.(cases.at(-1))
      return {
        ok: false,
        pack,
        score: 0,
        earned: 0,
        possible,
        cases,
        reason: result.reason,
      }
    }

    const passed = result?.ok === true && testCase.validate(result)
    if (passed) earned += testCase.weight
    cases.push({
      id,
      ok: result?.ok === true ? passed : null,
      latencyMs: result?.latencyMs,
      weight: testCase.weight,
      ...(result?.ok !== true ? { reason: result?.reason } : {}),
    })
    onResult?.(cases.at(-1))
  }

  return {
    ok: true,
    pack,
    score: Math.round((earned / possible) * 100),
    earned,
    possible,
    cases,
  }
}
