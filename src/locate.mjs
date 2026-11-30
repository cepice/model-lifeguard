// Locating harness binaries without hard-coding a version.

import { execFileSync } from "node:child_process"
import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"

/** Newest directory first, so a version bump does not break the adapter. */
function newestDir(root, exeName) {
  if (!existsSync(root)) return undefined
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
  for (const dir of dirs) {
    const exe = join(root, dir, exeName)
    if (existsSync(exe)) return exe
  }
  return undefined
}

export function onPath(name) {
  try {
    const out = execFileSync(process.platform === "win32" ? "where" : "which", [name], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
    const first = out.split(/\r?\n/).map((line) => line.trim()).find(Boolean)
    return first || undefined
  } catch {
    return undefined
  }
}

/** OpenCode ships its CLI under a versioned directory inside the desktop app. */
export function findOpencode() {
  const fromPath = onPath("opencode") ?? onPath("opencode-cli")
  if (fromPath) return fromPath
  const appData = process.env.APPDATA
  if (appData) {
    const found = newestDir(join(appData, "ai.opencode.desktop", "cli"), "opencode-cli.exe")
    if (found) return found
  }
  return undefined
}

export function findCodex() {
  return onPath("codex") ?? onPath("codex.cmd")
}

export function findClaude() {
  return onPath("claude") ?? onPath("claude.cmd")
}

/** Pi is a minimal coding agent with a one-shot print mode. */
export function findPi() {
  return onPath("pi") ?? onPath("pi.cmd")
}

/**
 * DSH has no per-run model override: its headless profile uses the composed
 * default model. It is still worth detecting so the user can be told that,
 * instead of silently probing the wrong model.
 */
export function findDsh() {
  return onPath("dsh") ?? onPath("dsh.cmd")
}

/** Gemini CLI in headless mode. */
export function findGemini() {
  return onPath("gemini") ?? onPath("gemini.cmd")
}

/** Goose runs a single headless task with `goose run -t`. */
export function findGoose() {
  return onPath("goose") ?? onPath("goose.exe")
}

/** Run a command and capture everything, never throwing on a non-zero exit. */
export function run(command, args, { timeoutMs = 90_000, cwd } = {}) {
  try {
    const stdout = execFileSync(command, args, {
      encoding: "utf8",
      timeout: timeoutMs,
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    return { code: 0, stdout: String(stdout ?? ""), stderr: "" }
  } catch (error) {
    return {
      code: typeof error?.status === "number" ? error.status : 1,
      stdout: String(error?.stdout ?? ""),
      stderr: String(error?.stderr ?? "") + String(error?.message ?? ""),
    }
  }
}
