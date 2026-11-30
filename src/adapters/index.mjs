// Adapter registry. Adding a harness means adding one factory here.

import { create as opencode } from "./opencode.mjs"
import { createClaude, createCodex, createGemini, createGoose, createPi } from "./cli.mjs"

const FACTORIES = {
  opencode,
  codex: createCodex,
  claude: createClaude,
  pi: createPi,
  gemini: createGemini,
  goose: createGoose,
}

export function known() {
  return Object.keys(FACTORIES)
}

/** Every adapter whose binary is installed on this machine. */
export function detect() {
  const found = []
  for (const [id, factory] of Object.entries(FACTORIES)) {
    try {
      const adapter = factory()
      if (adapter) found.push(adapter)
    } catch {
      // A harness that fails to load is simply unavailable.
    }
  }
  return found
}

export function get(id) {
  const factory = FACTORIES[id]
  if (!factory) {
    throw new Error(`unknown harness "${id}". Known: ${known().join(", ")}`)
  }
  const adapter = factory()
  if (!adapter) {
    throw new Error(`harness "${id}" is not installed or not on PATH`)
  }
  return adapter
}
