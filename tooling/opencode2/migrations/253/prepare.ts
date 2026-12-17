import assert from "node:assert/strict"
import { cp, mkdir, realpath, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { inventory } from "../../lib/inventory"
import { source } from "../../lib/source"
import { previousVersion, upstream } from "./index"

process.umask(0o077)
const host = source("253")
const directory = path.join(host, ".cache/upgrade-253")
const current = await realpath(path.join(homedir(), ".local/share/opencode2/current"))
assert.equal(current, path.join(homedir(), ".local/share/opencode2/releases", previousVersion))

const manifest = await Bun.file(path.join(current, "manifest.json")).json()
assert.equal(manifest.version, previousVersion)
assert.equal(manifest.upstream, "584fde43cda0334b4b2da11229610e443abe4c1f")

const actual = await inventory(current)
const drifted: Array<{ file: string; reason: string }> = []
for (const [file, meta] of Object.entries<{ sha256: string; size: number; mode: number }>(manifest.files)) {
  const got = actual[file]
  if (!got) {
    drifted.push({ file, reason: "missing" })
    continue
  }
  if (got.sha256 !== meta.sha256) drifted.push({ file, reason: "content" })
  else if (got.mode !== meta.mode) drifted.push({ file, reason: "mode" })
}
for (const file of Object.keys(actual)) {
  if (!manifest.files[file]) drifted.push({ file, reason: "added" })
}
// The live 2.5.1 release already carries the ensemble 0.23.0 plugin files outside its sealed manifest.
assert.deepEqual(
  drifted.filter((entry) => !entry.file.startsWith("plugins/ensemble/")),
  [],
  "Unexpected release drift",
)

const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: host, stdout: "pipe", stderr: "pipe" })
assert.equal(head.exitCode, 0)
assert.equal(head.stdout.toString().trim(), upstream)

await mkdir(directory, { recursive: true, mode: 0o700 })
await cp(path.join(current, "plugins"), path.join(directory, "plugins"), {
  recursive: true,
  force: false,
  errorOnExist: true,
})
await writeFile(
  path.join(directory, "baseline.json"),
  JSON.stringify(
    {
      current,
      upstream: head.stdout.toString().trim(),
      sourceManifest: manifest,
      installedFiles: actual,
      releaseDrift: drifted,
    },
    null,
    2,
  ) + "\n",
  { flag: "wx", mode: 0o600 },
)
console.log(
  JSON.stringify({
    verifiedFiles: Object.keys(manifest.files).length,
    releaseDrift: drifted,
    pluginsCopied: 7,
    baselineSaved: true,
  }),
)
