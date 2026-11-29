// A cooperative, ownership-aware lock.
//
// A probe has to reach the model it is testing. If a fallback plugin is active
// it will switch the probe session away, and the verdict becomes "switched-away"
// instead of a real answer. Plugins that know about lifeguard check this lock and
// stand down while it exists.

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { dirname, join } from "node:path"
import { homedir } from "node:os"

export function lockPath() {
  const base = process.env.LIFEGUARD_HOME ?? join(homedir(), ".model-lifeguard")
  return join(base, "probe.lock")
}

export function isLocked(path = lockPath()) {
  return existsSync(path)
}

function readLock(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return undefined
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === "EPERM"
  }
}

/** Create the lock exclusively and return its owner token. */
export function acquire(path = lockPath()) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const owner = randomUUID()
  const fd = openSync(path, "wx", 0o600)
  try {
    writeFileSync(fd, JSON.stringify({ pid: process.pid, owner, at: new Date().toISOString() }))
  } finally {
    closeSync(fd)
  }
  return owner
}

/** Remove only the lock created by this owner. */
export function release(path = lockPath(), owner) {
  if (!owner) return false
  const current = readLock(path)
  if (!current || current.owner !== owner) return false
  rmSync(path, { force: true })
  return true
}

/**
 * Clear a lock only when its process is gone. A live long-running probe is
 * never removed merely because it is old.
 */
export function clearIfAbandoned(maxAgeMs = 30 * 60_000, path = lockPath()) {
  if (!existsSync(path)) return false
  const current = readLock(path)
  if (current && pidAlive(current.pid)) return false
  if (current) {
    release(path, current.owner)
    return true
  }
  try {
    if (Date.now() - statSync(path).mtimeMs < maxAgeMs) return false
  } catch {
    return false
  }
  rmSync(path, { force: true })
  return true
}
