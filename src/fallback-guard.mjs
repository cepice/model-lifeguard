export function isTransportError(error) {
  const text = [error?.code, error?.type, error?.message, error?.cause?.code, error?.cause?.message]
    .filter(x => typeof x === "string").join(" ")
  return /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|fetch failed|unable to connect|socket hang up/i.test(text)
}

export function allowedFallbackTier({ tier, free, paidOnly = false, skipFree = false, freeOrigin = false, allowPaidFallbackFromFree = false }) {
  if (tier === "free") return free
  if (!free && freeOrigin && !allowPaidFallbackFromFree) return false
  return !(free && (paidOnly || skipFree || tier === "paid" || tier === "cheap-paid"))
}
