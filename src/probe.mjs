// Running the probe: test a list of models and report which ones answered.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Test models in small batches.
 *
 * @param adapter      a harness adapter with test()
 * @param models       [{ providerID, id, key }]
 * @param concurrency  how many at once; keep it low, free tiers rate limit
 * @param onResult     called with each verdict as it lands
 */
export async function probe({ adapter, models, concurrency = 4, timeoutMs = 60_000, retries = 1, onResult }) {
  const results = {}

  for (let i = 0; i < models.length; i += concurrency) {
    const batch = models.slice(i, i + concurrency)
    const settled = await Promise.all(
      batch.map(async (model) => {
        let last
        for (let attempt = 0; attempt <= retries; attempt++) {
          try {
            last = await adapter.test(model, { timeoutMs })
          } catch (error) {
            last = { ok: undefined, reason: `adapter-error: ${String(error).slice(0, 80)}` }
          }
          // Only a definite answer ends the retries.
          if (last.ok !== undefined) break
          if (attempt < retries) await sleep(1_500)
        }
        return { model, result: last ?? { ok: undefined, reason: "no-result" } }
      }),
    )

    for (const { model, result } of settled) {
      results[model.key] = result
      onResult?.(model.key, result)
    }
  }

  return results
}

export function tally(results) {
  const values = Object.values(results)
  return {
    total: values.length,
    alive: values.filter((r) => r.ok === true).length,
    dead: values.filter((r) => r.ok === false).length,
    unknown: values.filter((r) => r.ok === undefined).length,
  }
}
