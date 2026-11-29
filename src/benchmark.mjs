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
  constraint: {
    id: "constraint",
    prompt: "A, B and C finish in order. B is not first. C is immediately after A. Who finishes second? Reply only A, B or C.",
    validate: (result) => /^b\b/i.test(textOf(result)),
    weight: 2,
  },
  probability: {
    id: "probability",
    prompt: "Two fair six-sided dice are rolled. What is the probability their sum is 7? Reply only a reduced fraction.",
    validate: (result) => /^1\s*\/\s*6\b/.test(textOf(result)),
    weight: 2,
  },
  "off-by-one": {
    id: "off-by-one",
    prompt: `Fix this JavaScript function so it returns the sum from 1 through n inclusive. Return only valid JSON with a "code" string.\nfunction sumTo(n) { let sum = 0; for (let i = 1; i < n; i++) sum += i; return sum; }`,
    validate: (result) => {
      const code = String(jsonObject(result)?.code ?? "")
      return /for\s*\([^)]*i\s*=\s*1[^)]*i\s*<=\s*n/i.test(code) && /sum\s*\+=\s*i/i.test(code) && /return\s+sum/i.test(code)
    },
    weight: 3,
  },
  "null-guard": {
    id: "null-guard",
    prompt: `Fix this JavaScript function so null or undefined returns null and an empty array returns undefined. Return only valid JSON with a "code" string.\nfunction first(items) { return items[0]; }`,
    validate: (result) => {
      const code = String(jsonObject(result)?.code ?? "")
      return /Array\.isArray\s*\(\s*items\s*\)/.test(code) && /return\s+null/i.test(code) && /items\s*\[\s*0\s*\]/.test(code)
    },
    weight: 3,
  },
  "async-error": {
    id: "async-error",
    prompt: `Fix this JavaScript function so malformed JSON and HTTP errors return null instead of rejecting. Return only valid JSON with a "code" string.\nasync function loadJSON(url) { const response = await fetch(url); return response.json(); }`,
    validate: (result) => {
      const code = String(jsonObject(result)?.code ?? "")
      return /try\s*\{/.test(code) && /catch\s*(?:\([^)]*\))?\s*\{/.test(code) && /response\.ok/.test(code) && /return\s+null/i.test(code)
    },
    weight: 3,
  },
}

export const PACKS = {
  basic: ["text", "json"],
  reasoning: ["text", "json", "arithmetic", "sequence", "negation", "constraint", "probability"],
  coding: ["text", "json", "off-by-one", "null-guard", "async-error"],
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
