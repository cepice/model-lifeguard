// npm bin entries should be executable in the tarball. Windows checkouts do not
// preserve the executable bit reliably, so set it explicitly before packing.
import { chmodSync } from "node:fs"
import { fileURLToPath } from "node:url"

const bin = fileURLToPath(new URL("../bin/lifeguard.mjs", import.meta.url))
chmodSync(bin, 0o755)
