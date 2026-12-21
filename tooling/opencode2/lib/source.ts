import assert from "node:assert/strict"
import path from "node:path"

export type SourceID = "214" | "220" | "221" | "241" | "242" | "243" | "251" | "252" | "253" | "254" | "255" | "256" | "257"

/**
 * A checkout of the sources a release was built from. The tooling never assumes
 * where it lives; stage, verify, and prepare require the matching override.
 */
export function source(id: SourceID) {
  const value = process.env[`OPENCODE2_SOURCE_${id}`]
  assert(value, `Set OPENCODE2_SOURCE_${id} to the checkout this release was built from`)
  return path.resolve(value)
}

export function optionalSource(id: SourceID) {
  const value = process.env[`OPENCODE2_SOURCE_${id}`]
  return value ? path.resolve(value) : undefined
}
