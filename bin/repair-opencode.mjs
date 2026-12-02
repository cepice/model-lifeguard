import { opencodeConfigPath, repairOpencodeConfig } from "../src/opencode-config.mjs"
try {
  const args = process.argv.slice(2)
  let path = opencodeConfigPath()
  let apply = false
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--apply") apply = true
    else if (args[i] === "--config" && args[i + 1] && !args[i + 1].startsWith("--")) path = args[++i]
    else throw new Error("Usage: node bin/repair-opencode.mjs [--config PATH] [--apply]")
  }
  const { changes, backup } = repairOpencodeConfig(path, { apply })
  console.log("Config: " + path)
  for (const { id, url } of changes) console.log((apply ? "Repaired " : "Would repair ") + id + " -> " + url)
  if (!changes.length) console.log("No known unsupported aggregator routes found.")
  if (backup) console.log("Backup (keep private): " + backup)
  if (changes.length && !apply) console.log("Dry run. Close OpenCode and repeat with --apply if no separate compatibility proxy is intended.")
} catch (error) {
  console.error(error instanceof SyntaxError ? "Invalid JSON; config left unchanged. JSONC requires manual repair." : "Repair failed: " + (error.code ?? error.message))
  process.exitCode = 1
}
