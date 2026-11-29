// Shared filesystem helpers for durable local state.

import { closeSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { dirname } from "node:path"

export function atomicWrite(path, data, { mode = 0o600 } = {}) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temp = `${path}.tmp-${process.pid}-${randomUUID()}`
  try {
    writeFileSync(temp, data, { mode })
    renameSync(temp, path)
  } finally {
    rmSync(temp, { force: true })
  }
}

/** Serialize a read-modify-write cycle across processes with a lock file. */
export function withFileLock(path, action, { timeoutMs = 5_000, retryMs = 20 } = {}) {
  const lock = `${path}.lock`
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const deadline = Date.now() + timeoutMs
  let fd
  while (fd === undefined) {
    try {
      fd = openSync(lock, "wx", 0o600)
    } catch (error) {
      if (error?.code !== "EEXIST" || Date.now() >= deadline) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, retryMs)
    }
  }
  try {
    return action()
  } finally {
    closeSync(fd)
    rmSync(lock, { force: true })
  }
}
