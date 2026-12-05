// Read and explicitly repair known invalid OpenCode endpoints.
import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync, statSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { randomUUID } from "node:crypto"

const direct = { refuseless: "https://api.refuseless.com/v1", tokenharbor: "https://tokenharbor.ai/v1" }

export function opencodeConfigPath() {
  const roots = []
  if (process.env.XDG_CONFIG_HOME) roots.push(join(process.env.XDG_CONFIG_HOME, "opencode", "opencode.json"))
  if (process.env.APPDATA) roots.push(join(process.env.APPDATA, "opencode", "opencode.json"))
  roots.push(join(homedir(), ".config", "opencode", "opencode.json"))
  return roots.find(path => existsSync(path)) ?? roots.at(-1)
}

export function readOpencodeConfig(path = opencodeConfigPath()) {
  return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""))
}

export function configuredChain(raw) {
  const plugins = [...(Array.isArray(raw?.plugins) ? raw.plugins : []), ...(Array.isArray(raw?.plugin) ? raw.plugin : [])]
  const entry = plugins.find(item => typeof item?.package === "string" &&
    /(?:^|\/)(?:model-fallback|opencode-fallback)\/?$/i.test(item.package.replace(/\\/g, "/")))
  if (Array.isArray(entry?.options?.chain)) return entry.options.chain
  return Array.isArray(raw?.fallback?.models) ? raw.fallback.models : []
}

export function chainFromOpencodeConfig(path = opencodeConfigPath()) {
  try { return configuredChain(readOpencodeConfig(path)) } catch { return [] }
}

function endpoints(raw) {
  const changes = []
  for (const [section, settings] of [["providers", "settings"], ["provider", "options"]]) {
    for (const [id, url] of Object.entries(direct)) {
      const current = raw?.[section]?.[id]?.[settings]?.baseURL
      const old = "http://127.0.0.1:8787/compat/" + id + "/v1"
      if (current === old || current === old + "/") changes.push({ section, settings, id, url })
    }
  }
  return changes
}

export function diagnoseOpencodeConfig(raw) {
  const issues = endpoints(raw).map(({ id, url }) => ({
    severity: "error", code: "unsupported-aggregator-endpoint", model: id,
    message: id + " points to the health-feed aggregator, not an inference API.",
    fix: "Use " + url + " or explicitly install a separate compatibility proxy.",
  }))
  const chain = configuredChain(raw).filter(x => typeof x === "string" && x.includes("/"))
  if (chain.length > 1 && new Set(chain.map(x => x.split("/")[0])).size === 1) issues.push({
    severity: "warn", code: "single-provider-chain", model: null,
    message: "Every fallback uses one provider; a provider outage defeats the entire chain.",
    fix: "Add configured alternatives of the appropriate cost tier.",
  })
  return issues
}

export function repairOpencodeConfig(path, { apply = false } = {}) {
  const original = readFileSync(path, "utf8")
  const raw = JSON.parse(original.replace(/^\uFEFF/, ""))
  const changes = endpoints(raw)
  if (!apply || !changes.length) return { changes, backup: null }
  for (const { id, section, settings, url } of changes) raw[section][id][settings].baseURL = url
  const suffix = randomUUID()
  const backup = path + ".lifeguard-backup-" + suffix
  const temp = path + ".lifeguard-tmp-" + suffix
  const mode = statSync(path).mode & 0o777
  writeFileSync(backup, original, { flag: "wx", mode: 0o600 })
  try {
    writeFileSync(temp, JSON.stringify(raw, null, 2) + "\n", { flag: "wx", mode })
    if (readFileSync(path, "utf8") !== original) throw new Error("Configuration changed; retry with OpenCode closed.")
    renameSync(temp, path)
  } finally {
    try { unlinkSync(temp) } catch (error) { if (error.code !== "ENOENT") throw error }
  }
  return { changes, backup }
}
