// Combined quality view for status, dashboard and shadow reports.

import { taskReliability } from "./task-quality.mjs"

export function qualityReport(health) {
  return Object.entries(health?.models ?? {})
    .map(([key, entry]) => {
      const local = entry?.benchmarks
        ? {
            pack: entry.benchmarks.pack ?? null,
            score: entry.benchmarks.score ?? null,
            earned: entry.benchmarks.earned ?? null,
            possible: entry.benchmarks.possible ?? null,
            checkedAt: entry.benchmarks.checkedAt ?? null,
          }
        : null
      const published = entry?.publicBenchmarks
        ? {
            fetchedAt: entry.publicBenchmarks.fetchedAt ?? null,
            checkedAt: entry.publicBenchmarks.checkedAt ?? null,
            stale: entry.publicBenchmarks.stale === true,
            matches: entry.publicBenchmarks.matches ?? [],
            ambiguous: entry.publicBenchmarks.ambiguous ?? [],
          }
        : null
      return {
        key,
        localBenchmark: local,
        publicBenchmarks: published,
        realTasks: taskReliability(health, key),
      }
    })
    .filter((entry) => entry.localBenchmark || entry.publicBenchmarks || entry.realTasks.samples)
    .sort((a, b) => a.key.localeCompare(b.key))
}
