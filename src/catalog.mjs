// The model catalog, from models.dev.
//
// models.dev is harness-independent: it publishes providers, model IDs, prices,
// release dates and tool support for 300+ providers. Reading it here is what
// lets the same probe and the same cost comparison work for OpenCode, Codex,
// [CC] or anything else that speaks to the same providers.

const CATALOG_URL = "https://models.dev/api.json"
const CACHE_TTL_MS = 6 * 60 * 60_000

let cache

export async function catalog({ force = false } = {}) {
  if (!force && cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.data
  const response = await fetch(CATALOG_URL, { headers: { "user-agent": "model-lifeguard" } })
  if (!response.ok) throw new Error(`models.dev returned ${response.status}`)
  const data = await response.json()
  cache = { at: Date.now(), data }
  return data
}

/** Flatten the catalog into one list of models with a providerID attached. */
export function flatten(raw) {
  const out = []
  for (const [providerID, provider] of Object.entries(raw ?? {})) {
    for (const [modelID, model] of Object.entries(provider?.models ?? {})) {
      const cost = model?.cost ?? {}
      const input = Number(cost.input ?? 0)
      const output = Number(cost.output ?? 0)
      out.push({
        providerID,
        providerName: provider?.name ?? providerID,
        id: modelID,
        key: `${providerID}/${modelID}`,
        name: model?.name ?? modelID,
        free: input === 0 && output === 0,
        input,
        output,
        tools: model?.tool_call !== false,
        context: model?.limit?.context ?? 0,
        released: model?.release_date ? Date.parse(model.release_date) : 0,
        canonicalModelID: model?.canonical_model_id ?? null,
        family: model?.family ?? null,
      })
    }
  }
  return out
}

export function isFreeKey(key) {
  return /(^|\/)[^/]*(-free|:free)$/i.test(key)
}

/** Free either by published price or by the free suffix providers use. */
export function looksFree(model) {
  return model.free || isFreeKey(model.key) || isFreeKey(model.id)
}

export function formatCost(model) {
  if (looksFree(model)) return "free"
  return `$${model.input}/$${model.output} per Mtok`
}

export function daysSince(timestamp) {
  if (!timestamp) return Infinity
  return (Date.now() - timestamp) / 86_400_000
}
