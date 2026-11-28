// Finding models worth adopting: free ones the chain ignores, paid ones cheaper
// than what it already uses, and anything released recently.

import { daysSince, looksFree } from "./catalog.mjs"

/**
 * @param models     flattened catalog entries
 * @param chain      ["provider/model", ...]
 * @param windowDays how recent counts as new
 */
export function discover({ models, chain = [], windowDays = 90, providers }) {
  const inChain = new Set(chain)
  const allowed = providers ? new Set(providers) : undefined
  const usable = models.filter((model) => model.tools && (!allowed || allowed.has(model.providerID)))

  const chainModels = usable.filter((model) => inChain.has(model.key))
  const paidBar = chainModels
    .filter((model) => !looksFree(model))
    .reduce((min, model) => Math.min(min, model.output), Infinity)

  const free = usable
    .filter((model) => looksFree(model) && !inChain.has(model.key))
    .sort((a, b) => b.released - a.released)

  const cheaper = usable
    .filter((model) => !inChain.has(model.key) && !looksFree(model) && model.output < paidBar)
    .sort((a, b) => a.output - b.output)

  const newer = usable
    .filter((model) => !inChain.has(model.key) && daysSince(model.released) <= windowDays)
    .sort((a, b) => b.released - a.released)

  return {
    chainSize: chain.length,
    paidBar: Number.isFinite(paidBar) ? paidBar : null,
    free,
    cheaper,
    newer,
  }
}

/** One-line verdict on whether the report is worth reading. */
export function verdict(report) {
  const parts = []
  if (report.cheaper.length) parts.push(`${report.cheaper.length} cheaper`)
  if (report.free.length) parts.push(`${report.free.length} free`)
  if (report.newer.length) parts.push(`${report.newer.length} new`)
  return parts.length ? parts.join(", ") : "nothing new"
}
