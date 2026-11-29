// Reading the local OpenCode configuration without changing it.

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"

export function opencodeConfigPath() {
  return join(homedir(), ".config", "opencode", "opencode.json")
}

export function chainFromOpencodeConfig(path = opencodeConfigPath()) {
  if (!existsSync(path)) return []
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"))
    const entry = raw?.plugins?.find((item) => item?.package === "./model-fallback")
    if (Array.isArray(entry?.options?.chain)) return entry.options.chain
    return Array.isArray(raw?.fallback?.models) ? raw.fallback.models : []
  } catch {
    return []
  }
}
