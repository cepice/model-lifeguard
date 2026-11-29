// Constant-time bearer/secret comparison.
//
// Token lengths differ between installations, so compare SHA-256 digests rather
// than raw strings. timingSafeEqual then always receives equal-length buffers.

import { createHash, timingSafeEqual } from "node:crypto"

export function checkSecret(value, secret) {
  if (typeof value !== "string" || typeof secret !== "string" || !value || !secret) return false
  const left = createHash("sha256").update(value).digest()
  const right = createHash("sha256").update(secret).digest()
  return timingSafeEqual(left, right)
}

export function checkBearer(header, secret) {
  if (typeof header !== "string") return false
  const match = /^Bearer ([^\s]+)$/.exec(header)
  if (!match) return false
  return checkSecret(match[1], secret)
}
