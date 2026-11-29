// Catalog drift detection.
//
// models.dev changes quietly: a model disappears, a price changes, a context
// window shrinks. Comparing a fresh catalog with the last snapshot turns those
// silent changes into a report.

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { atomicWrite } from "./fs.mjs"

const SNAPSHOT_VERSION = 1

export function snapshotPath() {
  const base = process.env.LIFEGUARD_HOME ?? join(homedir(), ".model-lifeguard")
  return join(base, "catalog-snapshot.json")
}

export function makeSnapshot(models = []) {
  const entries = {}
  for (const model of models) {
    if (!model?.key) continue
    entries[model.key] = {
      input: model.input ?? 0,
      output: model.output ?? 0,
      context: model.context ?? 0,
      tools: model.tools !== false,
      released: model.released ?? 0,
    }
  }
  return { version: SNAPSHOT_VERSION, savedAt: new Date().toISOString(), models: entries }
}

export function loadSnapshot(path = snapshotPath()) {
  if (!existsSync(path)) return undefined
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"))
    if (!raw?.models || typeof raw.models !== "object") return undefined
    return raw
  } catch {
    return undefined
  }
}

export function saveSnapshot(snapshot, path = snapshotPath()) {
  atomicWrite(path, JSON.stringify(snapshot, null, 2))
}

function percentChange(before, after) {
  if (!Number.isFinite(before) || !Number.isFinite(after)) return null
  if (before === 0 && after === 0) return null
  if (before === 0) return after > 0 ? 100 : after < 0 ? -100 : null
  return ((after - before) / before) * 100
}

/**
 * @param previous  old snapshot
 * @param current   fresh snapshot
 * @param threshold minimum percentage change worth reporting
 */
export function compareSnapshots(previous, current, threshold = 5) {
  const before = previous?.models ?? {}
  const after = current?.models ?? {}
  const added = []
  const removed = []
  const changed = []

  for (const [key, model] of Object.entries(after)) {
    if (!before[key]) {
      added.push({ key, input: model.input, output: model.output, context: model.context })
      continue
    }
    const old = before[key]
    const inputChange = percentChange(old.input, model.input)
    const outputChange = percentChange(old.output, model.output)
    const changes = []

    if (outputChange !== null && Math.abs(outputChange) >= threshold) {
      changes.push({
        field: "output",
        before: old.output,
        after: model.output,
        percent: Number(outputChange.toFixed(1)),
      })
    }
    if (inputChange !== null && Math.abs(inputChange) >= threshold) {
      changes.push({
        field: "input",
        before: old.input,
        after: model.input,
        percent: Number(inputChange.toFixed(1)),
      })
    }
    if (Number.isFinite(old.context) && Number.isFinite(model.context) && old.context !== model.context) {
      changes.push({ field: "context", before: old.context, after: model.context })
    }
    if (Boolean(old.tools) !== Boolean(model.tools)) {
      changes.push({ field: "tools", before: Boolean(old.tools), after: Boolean(model.tools) })
    }
    if (changes.length) changed.push({ key, changes })
  }

  for (const key of Object.keys(before)) {
    if (!after[key]) removed.push({ key })
  }

  added.sort((a, b) => a.key.localeCompare(b.key))
  removed.sort((a, b) => a.key.localeCompare(b.key))
  changed.sort((a, b) => a.key.localeCompare(b.key))

  return {
    checkedAt: current?.savedAt ?? null,
    previousAt: previous?.savedAt ?? null,
    threshold,
    added,
    removed,
    changed,
    counts: { added: added.length, removed: removed.length, changed: changed.length },
  }
}

export function formatDrift(report) {
  const lines = [
    `drift: ${report.counts.added} added, ${report.counts.removed} removed, ${report.counts.changed} changed`,
    `previous snapshot: ${report.previousAt ?? "none"}`,
  ]
  if (report.counts.removed) {
    lines.push("", "removed:")
    for (const entry of report.removed.slice(0, 20)) lines.push(`  - ${entry.key}`)
  }
  if (report.counts.changed) {
    lines.push("", "changed:")
    for (const entry of report.changed.slice(0, 20)) {
      for (const change of entry.changes) {
        const direction = change.percent !== undefined ? ` (${change.percent > 0 ? "+" : ""}${change.percent}%)` : ""
        lines.push(`  ~ ${entry.key}  ${change.field}: ${change.before} → ${change.after}${direction}`)
      }
    }
  }
  if (report.counts.added) {
    lines.push("", "added:")
    for (const entry of report.added.slice(0, 20)) lines.push(`  + ${entry.key}`)
  }
  return lines.join("\n")
}
