// Notifications.
//
// Probe results are only useful if somebody hears about them. This module keeps
// delivery dependency-free: native desktop notification where possible, or a
// small JSON/HTTP request to ntfy or any webhook.

import { execFile } from "node:child_process"
import { formatCountdown } from "./quota.mjs"
import { assertSecureUrl, fetchWithTimeout } from "./http.mjs"

export function formatHealthNotification(health) {
  const dead = Object.entries(health?.models ?? {})
    .filter(([, entry]) => entry?.ok === false)
    .map(([key, entry]) => `${key} (${entry.reason ?? "failed"})`)
  const blocked = Object.entries(health?.models ?? {})
    .map(([key, entry]) => ({ key, until: entry?.quota?.blockedUntil }))
    .filter((entry) => entry.until && Date.parse(entry.until) > Date.now())
    .map((entry) => `${entry.key} (${formatCountdown(Date.parse(entry.until) - Date.now())})`)

  const lines = []
  if (dead.length) lines.push(`Dead: ${dead.slice(0, 8).join(", ")}${dead.length > 8 ? ` +${dead.length - 8} more` : ""}`)
  if (blocked.length) lines.push(`Cooling down: ${blocked.slice(0, 8).join(", ")}${blocked.length > 8 ? ` +${blocked.length - 8} more` : ""}`)
  if (!lines.length) lines.push("All recorded models are alive and outside quota cooldown.")

  return {
    title: "model-lifeguard health",
    message: lines.join("\n"),
    level: dead.length || blocked.length ? "warning" : "info",
  }
}

export function formatDriftNotification(report) {
  const changed = report?.changed?.slice(0, 8).flatMap((entry) =>
    entry.changes.map((change) => `${entry.key} ${change.field} ${change.before} → ${change.after}`),
  )
  const lines = []
  if (report?.removed?.length) lines.push(`Removed: ${report.removed.slice(0, 8).map((entry) => entry.key).join(", ")}`)
  if (changed?.length) lines.push(`Changed: ${changed.join(", ")}`)
  if (report?.added?.length) lines.push(`Added: ${report.added.slice(0, 8).map((entry) => entry.key).join(", ")}`)
  if (!lines.length) lines.push("No material catalog changes.")

  return {
    title: "model-lifeguard drift",
    message: lines.join("\n"),
    level: report?.removed?.length || report?.changed?.length ? "warning" : "info",
  }
}

function safePowerShell(value, envName) {
  // Pass values through the environment, not into the script text.
  process.env[envName] = String(value ?? "")
}

function desktopCommand(title, message, env) {
  if (process.platform === "win32") {
    safePowerShell(title, "LIFEGUARD_TITLE")
    safePowerShell(message, "LIFEGUARD_MESSAGE")
    const script = [
      "Add-Type -AssemblyName System.Windows.Forms",
      "$n = New-Object System.Windows.Forms.NotifyIcon",
      "$n.Icon = [System.Drawing.SystemIcons]::Information",
      "$n.BalloonTipTitle = $env:LIFEGUARD_TITLE",
      "$n.BalloonTipText = $env:LIFEGUARD_MESSAGE",
      "$n.Visible = $true",
      "$n.ShowBalloonTip(5000)",
      "Start-Sleep -Milliseconds 1200",
      "$n.Dispose()",
    ].join("; ")
    return {
      command: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
      env,
    }
  }
  if (process.platform === "darwin") {
    const quote = (value) => String(value ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"')
    return {
      command: "osascript",
      args: ["-e", `display notification "${quote(message)}" with title "${quote(title)}"`],
      env,
    }
  }
  return { command: "notify-send", args: [String(title), String(message)], env }
}

export async function sendDesktop({ title, message, spawn = execFile }) {
  const call = desktopCommand(title, message, process.env)
  return new Promise((resolve) => {
    spawn(call.command, call.args, { env: call.env, windowsHide: true, timeout: 15_000 }, (error) => {
      resolve({ provider: "desktop", ok: !error, detail: error ? String(error.message).slice(0, 200) : "sent" })
    })
  })
}

export async function sendNtfy({ title, message, topic, url, fetchImpl = fetch, timeoutMs = 15_000, allowInsecure = false }) {
  const endpoint = url || (topic ? `https://ntfy.sh/${encodeURIComponent(topic)}` : undefined)
  if (!endpoint) throw new Error("ntfy requires --topic or --url")
  assertSecureUrl(endpoint, { allowInsecure })
  const response = await fetchWithTimeout(endpoint, {
    method: "POST",
    headers: { "Content-Type": "text/plain", Title: String(title) },
    body: String(message),
  }, { timeoutMs, fetchImpl })
  return { provider: "ntfy", ok: response.ok, detail: `HTTP ${response.status}` }
}

export async function sendWebhook({ title, message, level = "info", url, fetchImpl = fetch, timeoutMs = 15_000, allowInsecure = false }) {
  if (!url) throw new Error("webhook requires --url")
  assertSecureUrl(url, { allowInsecure })
  const response = await fetchWithTimeout(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ source: "model-lifeguard", title, message, level, at: new Date().toISOString() }),
  }, { timeoutMs, fetchImpl })
  return { provider: "webhook", ok: response.ok, detail: `HTTP ${response.status}` }
}

export async function sendNotification({ provider = "desktop", title, message, level = "info", topic, url, dryRun = false, fetchImpl = fetch, spawn, timeoutMs = 15_000, allowInsecure = false }) {
  const payload = { title, message, level }
  if (dryRun) return { provider, ok: true, dryRun: true, ...payload }
  if (provider === "ntfy") return sendNtfy({ title, message, topic, url, fetchImpl, timeoutMs, allowInsecure })
  if (provider === "webhook") return sendWebhook({ title, message, level, url, fetchImpl, timeoutMs, allowInsecure })
  if (provider === "desktop") return sendDesktop({ title, message, ...(spawn ? { spawn } : {}) })
  throw new Error(`unknown notification provider: ${provider}`)
}
