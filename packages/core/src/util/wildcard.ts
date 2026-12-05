export * as Wildcard from "./wildcard.js"

const cache = new Map<string, RegExp>()

/** Windows matches without case by default; `ignoreCase` overrides that per call (e.g. macOS file rules, or Linux sandboxes on Windows). */
export function match(input: string, pattern: string, ignoreCase = process.platform === "win32") {
  const normalized = input.replaceAll("\\", "/")
  const key = ignoreCase ? `i:${pattern}` : pattern
  const cached = cache.get(key)
  if (cached) return cached.test(normalized)

  let escaped = pattern
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")

  if (escaped.endsWith(" .*")) escaped = escaped.slice(0, -3) + "( .*)?"

  const regex = new RegExp("^" + escaped + "$", ignoreCase ? "si" : "s")
  if (cache.size >= 1024) cache.clear()
  cache.set(key, regex)
  return regex.test(normalized)
}
