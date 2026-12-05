export * as Wildcard from "./wildcard.js"

const cache = new Map<string, RegExp>()

/** Windows always matches without case; `ignoreCase` extends that to other callers, such as file rules on macOS. */
export function match(input: string, pattern: string, ignoreCase = false) {
  const normalized = input.replaceAll("\\", "/")
  const insensitive = process.platform === "win32" || ignoreCase
  const key = insensitive ? `i:${pattern}` : pattern
  const cached = cache.get(key)
  if (cached) return cached.test(normalized)

  let escaped = pattern
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")

  if (escaped.endsWith(" .*")) escaped = escaped.slice(0, -3) + "( .*)?"

  const regex = new RegExp("^" + escaped + "$", insensitive ? "si" : "s")
  if (cache.size >= 1024) cache.clear()
  cache.set(key, regex)
  return regex.test(normalized)
}
