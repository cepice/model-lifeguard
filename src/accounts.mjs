// Provider account pools and quota status.
//
// Keys are never stored by model-lifeguard. Config contains only account labels
// and environment-variable names. The pool picks a usable account before a model
// fallback has to happen.

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { atomicWrite } from "./fs.mjs"

function baseDir() {
  return process.env.LIFEGUARD_HOME ?? join(homedir(), ".model-lifeguard")
}

export function accountConfigPath() {
  return join(baseDir(), "accounts.json")
}

export function accountStatePath() {
  return join(baseDir(), "account-state.json")
}

export function defaultAccountConfig() {
  return { version: 1, providers: {} }
}

export function defaultAccountState() {
  return { version: 1, providers: {} }
}

function readJson(path, fallback) {
  if (!existsSync(path)) return fallback
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return fallback
  }
}

function writeJson(path, value) {
  atomicWrite(path, JSON.stringify(value, null, 2))
}

export function loadAccountConfig(path = accountConfigPath()) {
  const raw = readJson(path, defaultAccountConfig())
  return { ...defaultAccountConfig(), ...raw, providers: raw?.providers ?? {} }
}

export function saveAccountConfig(config, path = accountConfigPath()) {
  const next = { ...defaultAccountConfig(), ...config, providers: config?.providers ?? {} }
  writeJson(path, next)
  return next
}

export function loadAccountState(path = accountStatePath()) {
  const raw = readJson(path, defaultAccountState())
  return { ...defaultAccountState(), ...raw, providers: raw?.providers ?? {} }
}

export function saveAccountState(state, path = accountStatePath()) {
  const next = { ...defaultAccountState(), ...state, providers: state?.providers ?? {} }
  writeJson(path, next)
  return next
}

function safeID(value) {
  return typeof value === "string" && /^[\w.-]{1,80}$/.test(value) ? value : undefined
}

function safeEnv(value) {
  return typeof value === "string" && /^[A-Z_][A-Z0-9_]{0,120}$/.test(value) ? value : undefined
}

export function addAccount(config, provider, account, path = accountConfigPath()) {
  const providerID = safeID(provider)
  const id = safeID(account?.id)
  const env = safeEnv(account?.env)
  if (!providerID || !id || !env) throw new Error("account needs a valid --provider, --id and --env")
  const accounts = [...(config.providers[providerID] ?? [])]
  const next = { id, env, ...(account?.endpoint ? { endpoint: String(account.endpoint) } : {}) }
  const index = accounts.findIndex((entry) => entry.id === id)
  if (index >= 0) accounts[index] = next
  else accounts.push(next)
  return saveAccountConfig({ ...config, providers: { ...config.providers, [providerID]: accounts } }, path)
}

export function removeAccount(config, provider, id, path = accountConfigPath()) {
  const providerID = safeID(provider)
  const accountID = safeID(id)
  if (!providerID || !accountID) throw new Error("account remove needs --provider and --id")
  const accounts = (config.providers[providerID] ?? []).filter((entry) => entry.id !== accountID)
  const providers = { ...config.providers }
  if (accounts.length) providers[providerID] = accounts
  else delete providers[providerID]
  return saveAccountConfig({ ...config, providers }, path)
}

export function listAccounts(config) {
  return Object.entries(config.providers ?? {}).flatMap(([providerID, accounts]) =>
    accounts.map((account) => ({
      providerID,
      id: account.id,
      env: account.env,
      configured: Boolean(process.env[account.env]),
      endpoint: account.endpoint ?? null,
    })),
  )
}

export function selectAccount(config, state, provider, { now = Date.now(), env = process.env } = {}) {
  const accounts = config?.providers?.[provider] ?? []
  const providerState = state?.providers?.[provider] ?? { cursor: 0, accounts: {} }
  const usable = accounts.filter((account) => {
    if (!env[account.env]) return false
    const status = providerState.accounts?.[account.id]
    if (status?.cooldownUntil && Date.parse(status.cooldownUntil) > now) return false
    if (typeof status?.remaining === "number" && status.remaining <= 0) return false
    return true
  })
  if (!usable.length) return undefined

  const cursor = Number(providerState.cursor ?? 0)
  const startIndex = accounts.findIndex((account) => account.id === providerState.lastUsed)
  const ordered = startIndex >= 0
    ? [...accounts.slice(startIndex + 1), ...accounts.slice(0, startIndex + 1)]
    : accounts
  const account = ordered.find((entry) => usable.includes(entry))
  if (!account) return undefined
  const nextCursor = Number.isFinite(cursor) ? (Math.max(0, Math.floor(cursor)) + 1) % Math.max(1, accounts.length) : 1
  state.providers[provider] = {
    ...providerState,
    cursor: nextCursor,
    lastUsed: account.id,
    accounts: providerState.accounts ?? {},
  }
  return { account, key: env[account.env] }
}

export function recordAccountStatus(state, provider, accountID, status, at = new Date().toISOString()) {
  const providerState = state.providers[provider] ?? { cursor: 0, accounts: {} }
  providerState.accounts ??= {}
  providerState.accounts[accountID] = { ...status, checkedAt: at }
  state.providers[provider] = providerState
  return state
}
