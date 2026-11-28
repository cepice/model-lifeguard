// A cooperative lock.
//
// A probe has to reach the model it is testing. If a fallback plugin is active
// it will switch the probe session away, and the verdict becomes "switched-away"
// instead of a real answer. Plugins that know about lifeguard check this lock and
// stand down while it exists.
//
// Any plugin can honour it in one line:
//
//   import { existsSync } from "node:fs"
//   import { join } from "node:path"
//   import { homedir } from "node:os"
//   const probing = () => existsSync(join(homedir(), ".model-lifeguard", "probe.lock"))

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { homedir } from "node:os"

export function lockPath() {
  const base = process.env.LIFEGUARD_HOME ?? join(homedir(), ".model-lifeguard")
  return join(base, "probe.lock")
}

export function isLocked(path = lockPath()) {
  return existsSync(path)
}

export function acquire(path = lockPath()) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
}

export function release(path = lockPath()) {
  rmSync(path, { force: true })
}

/**
 * A lock left behind by a crashed run would silence every fallback plugin, so
 * one older than this is treated as abandoned and cleared.
 */
export function clearIfAbandoned(maxAgeMs = 30 * 60_000, path = lockPath()) {
  if (!existsSync(path)) return false
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"))
    const at = Date.parse(raw?.at ?? "")
    if (Number.isFinite(at) && Date.now() - at < maxAgeMs) return false
  } catch {
    // Unreadable lock: assume abandoned.
  }
  release(path)
  return true
}
