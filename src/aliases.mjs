// Model alias resolution.
//
// Providers rename models. A chain that contains yesterday's ID should not
// silently rot. User aliases are explicit; models.dev canonical IDs provide a
// second, read-only source of suggestions.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { homedir } from "node:os"

function baseDir() {
  return process.env.LIFEGUARD_HOME ?? join(homedir(), ".model-lifeguard")
}

export function aliasConfigPath() {
  return join(baseDir(), "aliases.json")
}

export function defaultAliases() {
  return { version: 1, aliases: {} }
}

export function loadAliases(path = aliasConfigPath()) {
  if (!existsSync(path)) return defaultAliases()
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"))
    return { ...defaultAliases(), ...raw, aliases: raw?.aliases ?? {} }
  } catch {
    return defaultAliases()
  }
}

export function saveAliases(config, path = aliasConfigPath()) {
  const next = { ...defaultAliases(), ...config, version: 1, aliases: config?.aliases ?? {} }
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(next, null, 2))
  return next
}

export function addAlias(config, from, to, path = aliasConfigPath()) {
  if (!from?.includes("/") || !to?.includes("/")) throw new Error("aliases need provider/model references")
  return saveAliases({ ...config, aliases: { ...config.aliases, [from]: to } }, path)
}

export function removeAlias(config, from, path = aliasConfigPath()) {
  const aliases = { ...config.aliases }
  delete aliases[from]
  return saveAliases({ ...config, aliases }, path)
}

export function resolveAlias(key, { models = [], aliases = defaultAliases() } = {}) {
  if (models.some((model) => model.key === key)) return { key, resolved: key, source: "exact", candidates: [] }

  const explicit = aliases?.aliases?.[key]
  if (explicit) {
    const exists = models.some((model) => model.key === explicit)
    return { key, resolved: exists ? explicit : null, source: "config", candidates: exists ? [] : [explicit] }
  }

  const canonical = models.filter((model) => model.canonicalModelID === key)
  if (canonical.length === 1) return { key, resolved: canonical[0].key, source: "canonical", candidates: [] }
  if (canonical.length > 1) return { key, resolved: null, source: "ambiguous", candidates: canonical.map((model) => model.key) }

  return { key, resolved: null, source: "unknown", candidates: [] }
}

export function aliasReport(chain, { models = [], aliases = defaultAliases() } = {}) {
  return chain.map((key) => resolveAlias(key, { models, aliases })).filter((entry) => entry.source !== "exact")
}
