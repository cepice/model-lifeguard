// Community feed aggregator.
//
// A small, dependency-free HTTP service for model-lifeguard.feed/v1. It accepts
// only sanitized payloads, stores the latest report per model/harness/region and
// exposes a read-only query API. No prompts, accounts or credentials are stored.

import { createServer } from "node:http"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { mergeFeed, sanitizeFeedPayload } from "../src/feed.mjs"
import { checkBearer } from "../src/auth.mjs"

const DEFAULT_MAX_BYTES = 256 * 1024

function send(response, status, body, headers = {}) {
  const text = body === undefined ? "" : JSON.stringify(body)
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    ...headers,
  })
  response.end(text)
}

function loadStore(file) {
  if (!file || !existsSync(file)) return { schema: "model-lifeguard.feed/v1", generatedAt: null, models: [] }
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"))
    if (!Array.isArray(raw?.models)) throw new Error("invalid store")
    return raw
  } catch {
    return { schema: "model-lifeguard.feed/v1", generatedAt: null, models: [] }
  }
}

function readBody(request, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    request.on("data", (chunk) => {
      size += chunk.length
      if (size > maxBytes) {
        reject(Object.assign(new Error("payload too large"), { status: 413 }))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    request.on("error", reject)
  })
}

function queryModels(store, params) {
  const provider = params.get("provider")
  const model = params.get("model")
  const harness = params.get("harness")
  const region = params.get("region")
  const ok = params.get("ok")
  const minSamples = Number(params.get("minSamples") ?? 0)
  const limit = Math.max(1, Math.min(500, Number(params.get("limit") ?? 200)))

  const models = store.models.filter((entry) => {
    if (provider && entry.providerID !== provider) return false
    if (model && entry.modelID !== model) return false
    if (harness && entry.harness !== harness) return false
    if (region && entry.region !== region.toLowerCase()) return false
    if (ok === "true" && !entry.ok) return false
    if (ok === "false" && entry.ok) return false
    if (Number.isFinite(minSamples) && entry.samples < minSamples) return false
    return true
  })
  return models.slice(0, limit)
}

export function createAggregator({
  file,
  token = process.env.LIFEGUARD_AGGREGATOR_TOKEN,
  corsOrigin = process.env.LIFEGUARD_AGGREGATOR_CORS_ORIGIN,
  maxBytes = DEFAULT_MAX_BYTES,
  rateLimit = 60,
  now = () => new Date().toISOString(),
} = {}) {
  let store = loadStore(file)
  const stats = { startedAt: now(), accepted: 0, rejected: 0, requests: 0 }
  const buckets = new Map()

  const persist = () => {
    if (!file) return
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.tmp-${process.pid}`
    writeFileSync(temp, JSON.stringify(store, null, 2))
    renameSync(temp, file)
  }

  const limited = (request) => {
    if (rateLimit <= 0) return false
    const key = request.socket.remoteAddress ?? "unknown"
    const current = buckets.get(key)
    const at = Date.now()
    if (!current || current.resetAt <= at) {
      buckets.set(key, { count: 1, resetAt: at + 60_000 })
      return false
    }
    current.count++
    return current.count > rateLimit
  }

  const handler = async (request, response) => {
    stats.requests++
    if (corsOrigin) response.setHeader("Access-Control-Allow-Origin", corsOrigin)
    response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
    response.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization")

    if (request.method === "OPTIONS") {
      response.writeHead(204)
      response.end()
      return
    }
    if (limited(request)) {
      send(response, 429, { error: "rate limited" }, { "Retry-After": "60" })
      return
    }

    const url = new URL(request.url ?? "/", "http://localhost")
    if (request.method === "GET" && url.pathname === "/health") {
      send(response, 200, { ok: true, models: store.models.length, ...stats })
      return
    }

    if (token && !checkBearer(request.headers.authorization, token)) {
      stats.rejected++
      send(response, 401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" })
      return
    }

    if (request.method === "POST" && url.pathname === "/v1/feeds") {
      try {
        const text = await readBody(request, maxBytes)
        let raw
        try {
          raw = JSON.parse(text)
        } catch {
          throw Object.assign(new Error("invalid JSON"), { status: 400 })
        }
        const payload = sanitizeFeedPayload(raw)
        store = mergeFeed(store, payload, now())
        persist()
        stats.accepted++
        send(response, 202, {
          ok: true,
          accepted: payload.models.length,
          total: store.models.length,
        })
      } catch (error) {
        stats.rejected++
        send(response, error.status ?? 400, { error: String(error.message ?? error) })
      }
      return
    }

    if (request.method === "GET" && url.pathname === "/v1/models") {
      send(response, 200, {
        schema: "model-lifeguard.feed/v1",
        generatedAt: store.generatedAt,
        models: queryModels(store, url.searchParams),
      })
      return
    }

    if (request.method === "GET" && url.pathname === "/v1/stats") {
      send(response, 200, {
        ...stats,
        models: store.models.length,
        alive: store.models.filter((model) => model.ok).length,
        dead: store.models.filter((model) => !model.ok).length,
      })
      return
    }

    send(response, 404, { error: "not found" })
  }

  return { handler, stats, store: () => store }
}

export function startAggregator(options = {}) {
  const host = process.env.HOST ?? "127.0.0.1"
  const token = options.token ?? process.env.LIFEGUARD_AGGREGATOR_TOKEN
  const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1"
  if (!loopback && !token) throw new Error("non-loopback aggregator requires LIFEGUARD_AGGREGATOR_TOKEN")
  const aggregator = createAggregator({ ...options, token })
  const port = Number(process.env.PORT ?? 8787)
  const server = createServer(aggregator.handler)
  server.listen(port, host, () => {
    console.log(`model-lifeguard aggregator listening on http://${host}:${port}`)
  })
  return server
}
