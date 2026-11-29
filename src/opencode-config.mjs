// Reading the local OpenCode configuration without changing it.

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"

export function opencodeConfigPath() {
  const roots = []
  if (process.env.XDG_CONFIG_HOME) roots.push(join(process.env.XDG_CONFIG_HOME, "opencode", "opencode.json"))
  if (process.env.APPDATA) roots.push(join(process.env.APPDATA, "opencode", "opencode.json"))
  roots.push(join(homedir(), ".config", "opencode", "opencode.json"))
  return roots.find((path) => existsSync(path)) ?? roots.at(-1)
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
