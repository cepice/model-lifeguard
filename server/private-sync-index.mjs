#!/usr/bin/env node
import { startPrivateSync } from "./private-sync.mjs"

const server = startPrivateSync({ file: process.env.LIFEGUARD_SYNC_FILE })
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => server.close(() => process.exit(0)))
