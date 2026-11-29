// A dependency-free MCP server.
//
// MCP is JSON-RPC over stdio. Keeping the transport here small means the package
// still has zero runtime dependencies and works with any MCP-capable harness.
// Only read-oriented commands are exposed; a model must not spend money merely
// because an agent listed the available tools.

import { execFile } from "node:child_process"
import { readFileSync } from "node:fs"
import { createInterface } from "node:readline"
import { fileURLToPath, pathToFileURL } from "node:url"

const CLI = fileURLToPath(new URL("../bin/lifeguard.mjs", import.meta.url))
const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version
const PROTOCOL_VERSION = "2024-11-05"

export const TOOLS = [
  {
    name: "lifeguard_status",
    description: "Latest model health, quota cooldowns and reliability ranking.",
    inputSchema: {
      type: "object",
      properties: { harness: { type: "string", description: "opencode, codex or claude" } },
      additionalProperties: false,
    },
  },
  {
    name: "lifeguard_doctor",
    description: "Lint a fallback chain for dead models, missing credentials, tool support and retry-budget problems.",
    inputSchema: {
      type: "object",
      properties: {
        harness: { type: "string" },
        maxAttempts: { type: "integer", minimum: 1 },
        minContext: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "lifeguard_discover",
    description: "Find free, newer or cheaper models relative to the configured chain.",
    inputSchema: {
      type: "object",
      properties: {
        chain: { type: "string", description: "Comma-separated provider/model references" },
        providers: { type: "string", description: "Comma-separated provider IDs" },
        days: { type: "integer", minimum: 1 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "lifeguard_shadow",
    description: "Predict the next fallback without changing health or configuration.",
    inputSchema: {
      type: "object",
      properties: {
        harness: { type: "string" },
        chain: { type: "string" },
        from: { type: "string", description: "The model that just failed" },
        maxAttempts: { type: "integer", minimum: 1 },
        minScore: { type: "number", minimum: 0, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "lifeguard_public",
    description: "Compare a model with published SWE-bench Verified and LiveCodeBench reference scores. Does not run or save an evaluation.",
    inputSchema: {
      type: "object",
      properties: {
        model: { type: "string", description: "provider/model" },
        source: { type: "string", description: "swe-bench-verified-bash or livecodebench-code-generation" },
        benchmarkModel: { type: "string", description: "Exact leaderboard model name when matching is ambiguous" },
        refresh: { type: "boolean", description: "Bypass the local public-data cache" },
      },
      required: ["model"],
      additionalProperties: false,
    },
  },
  {
    name: "lifeguard_explain",
    description: "Explain model switches, provider failures, outcome and cost in an OpenCode session.",
    inputSchema: {
      type: "object",
      properties: {
        harness: { type: "string", enum: ["opencode"] },
        sessionID: { type: "string" },
      },
      required: ["sessionID"],
      additionalProperties: false,
    },
  },
  {
    name: "lifeguard_drift",
    description: "Compare the current models.dev catalog with the saved baseline.",
    inputSchema: {
      type: "object",
      properties: {
        providers: { type: "string" },
        threshold: { type: "number", minimum: 0 },
        save: { type: "boolean", description: "Replace the baseline after comparing" },
      },
      additionalProperties: false,
    },
  },
]

export const RESOURCES = [
  {
    uri: "lifeguard://health",
    name: "Latest model health",
    description: "Current health file as JSON.",
    mimeType: "application/json",
  },
  {
    uri: "lifeguard://drift",
    name: "Catalog drift",
    description: "Current models.dev drift report as JSON.",
    mimeType: "application/json",
  },
]

export const PROMPTS = [
  {
    name: "diagnose-model-failure",
    description: "Diagnose why an OpenCode session switched models.",
    arguments: [{ name: "sessionID", description: "Session ID", required: true }],
  },
  {
    name: "audit-fallback-chain",
    description: "Audit the configured fallback chain and suggest concrete fixes.",
    arguments: [],
  },
]

/** Run one CLI command and return its JSON output, even when doctor exits 1. */
export function callCli(command, args = [], env = process.env) {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [CLI, command, "--json", ...args],
      { env, timeout: 180_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        const text = String(stdout ?? "").trim()
        try {
          if (text) {
            resolve(JSON.parse(text))
            return
          }
        } catch {
          // Fall through to the error below, keeping stderr useful.
        }
        if (error && !text) {
          reject(new Error(String(stderr ?? error.message)))
          return
        }
        reject(new Error(`could not parse ${command} output: ${text.slice(0, 200)}`))
      },
    )
  })
}

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } }
}

function textResult(value) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] }
}

function flags(input, mapping) {
  const args = []
  for (const [name, flag] of Object.entries(mapping)) {
    const value = input?.[name]
    if (value === undefined || value === null || value === "") continue
    if (value === true) args.push(flag)
    else if (value !== false) args.push(flag, String(value))
  }
  return args
}

export async function handleRequest(request, { call = callCli } = {}) {
  const { id, method, params } = request ?? {}
  try {
    switch (method) {
      case "initialize":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : PROTOCOL_VERSION,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
              prompts: { listChanged: false },
            },
            serverInfo: { name: "model-lifeguard", version: VERSION },
          },
        }

      case "notifications/initialized":
      case "notifications/cancelled":
        return undefined

      case "ping":
        return { jsonrpc: "2.0", id, result: {} }

      case "tools/list":
        return { jsonrpc: "2.0", id, result: { tools: TOOLS } }

      case "tools/call": {
        const name = params?.name
        const input = params?.arguments ?? {}
        let command
        let args = []
        switch (name) {
          case "lifeguard_status":
            command = "status"
            args = flags(input, { harness: "--harness" })
            break
          case "lifeguard_doctor":
            command = "doctor"
            args = flags(input, { harness: "--harness", maxAttempts: "--max-attempts", minContext: "--min-context" })
            break
          case "lifeguard_discover":
            command = "discover"
            args = flags(input, { chain: "--chain", providers: "--providers", days: "--days" })
            break
          case "lifeguard_shadow":
            command = "shadow"
            args = flags(input, {
              harness: "--harness",
              chain: "--chain",
              from: "--from",
              maxAttempts: "--max-attempts",
              minScore: "--min-score",
            })
            break
          case "lifeguard_public":
            command = "public"
            args = [
              "--model", String(input.model ?? ""),
              ...flags(input, { source: "--source", benchmarkModel: "--benchmark-model", refresh: "--refresh" }),
            ]
            break
          case "lifeguard_explain":
            command = "explain"
            args = [String(input.sessionID ?? ""), ...flags(input, { harness: "--harness" })]
            break
          case "lifeguard_drift":
            command = "drift"
            args = [
              ...flags(input, { providers: "--providers", threshold: "--threshold", save: "--save" }),
              ...(input?.save === true ? [] : ["--no-save-baseline"]),
            ]
            break
          default:
            return rpcError(id, -32602, `unknown tool: ${name}`)
        }
        const result = await call(command, args)
        return { jsonrpc: "2.0", id, result: textResult(result) }
      }

      case "resources/list":
        return { jsonrpc: "2.0", id, result: { resources: RESOURCES } }

      case "resources/read": {
        const uri = params?.uri
        if (uri !== "lifeguard://health" && uri !== "lifeguard://drift") {
          return rpcError(id, -32602, `unknown resource: ${uri}`)
        }
        const value = await call(
          uri === "lifeguard://health" ? "status" : "drift",
          uri === "lifeguard://drift" ? ["--no-save-baseline"] : [],
        )
        return {
          jsonrpc: "2.0",
          id,
          result: { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(value, null, 2) }] },
        }
      }

      case "prompts/list":
        return { jsonrpc: "2.0", id, result: { prompts: PROMPTS } }

      case "prompts/get": {
        const name = params?.name
        const description = PROMPTS.find((prompt) => prompt.name === name)?.description
        if (!description) return rpcError(id, -32602, `unknown prompt: ${name}`)
        const text = name === "diagnose-model-failure"
          ? `Use lifeguard_explain for session ${params?.arguments?.sessionID ?? ""}. Summarise the first provider failure, every switch and the final outcome. Do not invent a cause when the transcript has none.`
          : "Run lifeguard_doctor, then lifeguard_shadow. Report errors first, then skipped models and the concrete config changes the user may choose to make. If quality evidence is requested, use lifeguard_status and lifeguard_public; clearly distinguish local tests, real-task outcomes and published reference scores."
        return {
          jsonrpc: "2.0",
          id,
          result: { description, messages: [{ role: "user", content: { type: "text", text } }] },
        }
      }

      default:
        return rpcError(id, -32601, `method not found: ${method}`)
    }
  } catch (error) {
    return rpcError(id, -32603, String(error?.message ?? error))
  }
}

export function startMcpServer({ input = process.stdin, output = process.stdout } = {}) {
  const reader = createInterface({ input, crlfDelay: Infinity })
  reader.on("line", (line) => {
    if (!line.trim()) return
    let request
    try {
      request = JSON.parse(line)
    } catch {
      output.write(`${JSON.stringify(rpcError(null, -32700, "parse error"))}\n`)
      return
    }
    void handleRequest(request).then((response) => {
      if (response) output.write(`${JSON.stringify(response)}\n`)
    })
  })
  return reader
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startMcpServer()
}
