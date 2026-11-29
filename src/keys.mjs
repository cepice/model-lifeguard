// Validation for identifiers that become object keys or path segments.

const RESERVED = new Set(["__proto__", "prototype", "constructor"])

export function safeID(value) {
  if (typeof value !== "string" || value.length > 80) return null
  if (!/^[\w.-]{1,80}$/.test(value)) return null
  return RESERVED.has(value) ? null : value
}

export function safeModelKey(value) {
  if (typeof value !== "string" || value.length > 300 || !value.includes("/")) return null
  if (!/^[\w.~:/@+-]+$/.test(value)) return null
  return value.split("/").some((part) => RESERVED.has(part)) ? null : value
}
