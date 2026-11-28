#!/usr/bin/env node
import { startAggregator } from "./aggregator.mjs"

const server = startAggregator({
  file: process.env.LIFEGUARD_AGGREGATOR_FILE,
})

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => server.close(() => process.exit(0)))
}
