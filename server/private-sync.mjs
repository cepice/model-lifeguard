// Private multi-machine sync server.
//
// Token-protected by design. It stores full health files, so it must never be
// exposed as a public community endpoint.

import { createServer } from "node:http"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { mergeHealth } from "../src/sync.mjs"
import { checkBearer } from "../src/auth.mjs"
import { safeID } from "../src/keys.mjs"
import { createRateLimiter } from "../src/rate-limit.mjs"

function send(response, status, body, headers = {}) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    ...headers,
  })
  response.end(JSON.stringify(body))
}

function loadStore(file) {
  if (!file || !existsSync(file)) return { version: 1, harnesses: {} }
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"))
    const harnesses = {}
    for (const [key, value] of Object.entries(raw?.harnesses ?? {})) {
      if (safeID(key) && value?.health?.models && typeof value.health.models === "object") {
        harnesses[key] = value
      }
    }
    return { version: 1, harnesses }
  } catch {
    return { version: 1, harnesses: {} }
  }
}

function readBody(request, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    request.on("data", (chunk) => {
      size += chunk.length
      if (size > maxBytes) {
        request.resume()
        reject(Object.assign(new Error("payload too large"), { status: 413 }))
        return
      }
      chunks.push(chunk)
    })
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    request.on("error", reject)
  })
}

export function createPrivateSync({ file, token = process.env.LIFEGUARD_SYNC_TOKEN, maxBytes = 2 * 1024 * 1024, rateLimit = 60 } = {}) {
  if (!token) throw new Error("private sync requires LIFEGUARD_SYNC_TOKEN")
  let store = loadStore(file)
  const stats = { startedAt: new Date().toISOString(), pushes: 0, pulls: 0, rejected: 0 }
  const limiter = createRateLimiter({ limit: rateLimit })

  const persist = () => {
    if (!file) return
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.tmp-${process.pid}`
    writeFileSync(temp, JSON.stringify(store, null, 2))
    renameSync(temp, file)
  }

  const handler = async (request, response) => {
    if (limiter.check(request.socket.remoteAddress ?? "unknown")) {
      send(response, 429, { error: "rate limited" }, { "Retry-After": "60" })
      return
    }
    if (!checkBearer(request.headers.authorization, token)) {
      stats.rejected++
      send(response, 401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" })
      return
    }
    const url = new URL(request.url ?? "/", "http://localhost")

    if (request.method === "GET" && url.pathname === "/health") {
      send(response, 200, { ok: true, ...stats, harnesses: Object.keys(store.harnesses) })
      return
    }

    if (request.method === "POST" && url.pathname === "/v1/private/health") {
      if (!/^application\/json\b/i.test(request.headers["content-type"] ?? "")) {
        send(response, 415, { error: "content-type must be application/json" })
        return
      }
      try {
        const raw = JSON.parse(await readBody(request, maxBytes))
        const machineID = safeID(raw?.machineID)
        const harness = safeID(raw?.harness)
        if (!machineID || !harness) throw Object.assign(new Error("invalid machineID or harness"), { status: 400 })
        if (!raw?.health?.models || typeof raw.health.models !== "object") {
          throw Object.assign(new Error("invalid health payload"), { status: 400 })
        }
        const current = store.harnesses[harness]?.health
        const merged = mergeHealth(current, raw.health)
        store.harnesses[harness] = { machineID, updatedAt: new Date().toISOString(), health: merged }
        persist()
        stats.pushes++
        send(response, 202, { ok: true, harness, models: Object.keys(merged.models).length })
      } catch (error) {
        stats.rejected++
        send(response, error.status ?? 400, { error: String(error.message ?? error) })
      }
      return
    }

    if (request.method === "GET" && url.pathname === "/v1/private/health") {
      const harness = safeID(url.searchParams.get("harness"))
      if (!harness || !store.harnesses[harness]) {
        send(response, 404, { error: "harness not found" })
        return
      }
      stats.pulls++
      send(response, 200, { harness, health: store.harnesses[harness].health, updatedAt: store.harnesses[harness].updatedAt })
      return
    }

    send(response, 404, { error: "not found" })
  }

  return { handler, stats, store: () => store }
}

export function startPrivateSync(options = {}) {
  const sync = createPrivateSync(options)
  const port = Number(process.env.PORT ?? 8789)
  const host = process.env.HOST ?? "127.0.0.1"
  const server = createServer(sync.handler)
  server.listen(port, host, () => console.log(`model-lifeguard private sync listening on http://${host}:${port}`))
  return server
}
