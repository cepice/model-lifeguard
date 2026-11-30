// Adapters for harnesses driven by a one-shot CLI prompt.
//
// Codex and [CC] both run a single prompt and exit, so they share one shape:
// build the argv, run it, classify whatever came back. Unlike OpenCode they
// cannot be probed through a server API, so each test costs a process start.

import { classifyText, looksAnswered } from "../errors.mjs"
import { findClaude, findCodex, findGemini, findGoose, findPi, run } from "../locate.mjs"

const PROMPT = "Reply with only: OK"

function makeCLIAdapter({ id, binary, args, parse }) {
  return {
    id,
    binary,

    // These harnesses do not publish a model list, so the catalog supplies it.
    async listModels() {
      return undefined
    },

    async test(model, { timeoutMs = 120_000, cwd, prompt = PROMPT } = {}) {
      const startedAt = Date.now()
      const result = run(binary, args(model, prompt), { timeoutMs, cwd })
      return { ...parse(result), latencyMs: Date.now() - startedAt, text: result.stdout }
    },
  }
}

export function createCodex() {
  const binary = findCodex()
  if (!binary) return undefined
  return makeCLIAdapter({
    id: "codex",
    binary,
    args: (model, prompt) => [
      "exec",
      "--skip-git-repo-check",
      "-m",
      model.id,
      prompt,
    ],
    parse: (result) => {
      const text = `${result.stdout}\n${result.stderr}`
      if (result.code === 0 && looksAnswered(result.stdout)) return { ok: true }
      const verdict = classifyText(text)
      // A non-zero exit with no recognisable provider error is inconclusive:
      // it may be a sandbox, a git check or an auth flow, not a dead model.
      if (verdict.ok === undefined && result.code !== 0) {
        return { ok: undefined, reason: `exit-${result.code}`, detail: text.slice(0, 200) }
      }
      return verdict
    },
  })
}

/**
 * Pi's print mode writes the final answer to stdout and exits. A failed or
 * aborted response exits nonzero and writes diagnostics to stderr, which is
 * exactly the shape the other one-shot adapters already handle.
 */
export function createPi() {
  const binary = findPi()
  if (!binary) return undefined
  return makeCLIAdapter({
    id: "pi",
    binary,
    args: (model, prompt) => ["--print", "--model", model.id, prompt],
    parse: (result) => {
      const text = `${result.stdout}\n${result.stderr}`
      if (result.code === 0 && looksAnswered(result.stdout)) return { ok: true }
      const verdict = classifyText(text)
      // A nonzero exit with no recognisable provider error is inconclusive:
      // it may be a missing credential or a sandbox, not a dead model.
      if (verdict.ok === undefined && result.code !== 0) {
        return { ok: undefined, reason: `exit-${result.code}`, detail: text.slice(0, 200) }
      }
      return verdict
    },
  })
}

/**
 * Gemini CLI: `-p/--prompt` forces non-interactive mode, `-m/--model` picks
 * the model. Plan approval mode keeps a probe from running tools in the
 * workspace, so a liveness check cannot modify files.
 */
export function createGemini() {
  const binary = findGemini()
  if (!binary) return undefined
  return makeCLIAdapter({
    id: "gemini",
    binary,
    args: (model, prompt) => ["-p", prompt, "-m", model.id, "--approval-mode", "plan"],
    parse: (result) => {
      const text = `${result.stdout}\n${result.stderr}`
      if (result.code === 0 && looksAnswered(result.stdout)) return { ok: true }
      const verdict = classifyText(text)
      if (verdict.ok === undefined && result.code !== 0) {
        return { ok: undefined, reason: `exit-${result.code}`, detail: text.slice(0, 200) }
      }
      return verdict
    },
  })
}

/**
 * Goose: `goose run -t <text>` runs one headless task. The provider is passed
 * too, because Goose resolves a model inside a provider and the catalog key
 * carries both parts.
 */
export function createGoose() {
  const binary = findGoose()
  if (!binary) return undefined
  return makeCLIAdapter({
    id: "goose",
    binary,
    args: (model, prompt) => ["run", "--provider", model.providerID, "--model", model.id, "-t", prompt],
    parse: (result) => {
      const text = `${result.stdout}\n${result.stderr}`
      if (result.code === 0 && looksAnswered(result.stdout)) return { ok: true }
      const verdict = classifyText(text)
      if (verdict.ok === undefined && result.code !== 0) {
        return { ok: undefined, reason: `exit-${result.code}`, detail: text.slice(0, 200) }
      }
      return verdict
    },
  })
}

export function createClaude() {
  const binary = findClaude()
  if (!binary) return undefined
  return makeCLIAdapter({
    id: "claude",
    binary,
    args: (model, prompt) => ["-p", prompt, "--model", model.id],
    parse: (result) => {
      const text = `${result.stdout}\n${result.stderr}`
      if (result.code === 0 && looksAnswered(result.stdout)) return { ok: true }
      const verdict = classifyText(text)
      if (verdict.ok === undefined && result.code !== 0) {
        return { ok: undefined, reason: `exit-${result.code}`, detail: text.slice(0, 200) }
      }
      return verdict
    },
  })
}
