import assert from "node:assert/strict"
import { chmod, cp, mkdir, readFile, realpath, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { inventory } from "../../lib/inventory"

process.umask(0o077)
const host = path.resolve(import.meta.dir, "../../../../../opencode-v220-output")
const directory = path.join(host, ".cache/upgrade-220")
const current = await realpath(path.join(homedir(), ".local/share/opencode2/current"))
const manifest = JSON.parse(await readFile(path.join(current, "manifest.json"), "utf8"))
assert.equal(manifest.version, "2.1.4+moonug.plugins.2")
assert(isDeepStrictEqual(manifest.files, await inventory(current)), "Installed payload differs from manifest")
const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: host, stdout: "pipe", stderr: "pipe" })
assert.equal(head.exitCode, 0)
assert.equal(head.stdout.toString().trim(), "1097e2668b1e08ad63bdf0b1c4860b9bc01e420c")
await mkdir(path.join(host, ".cache"), { recursive: true })
await mkdir(directory)
await cp(path.join(current, "plugins"), path.join(directory, "plugins"), {
  recursive: true,
  force: false,
  errorOnExist: true,
})
for (const file of ["ensemble/package.json", "planning/v2/context.ts", "planning/v2/system-prompt.ts"])
  await chmod(path.join(directory, "plugins", file), 0o600)
const patch = Bun.spawnSync(["git", "diff", "--binary", "HEAD"], {
  cwd: path.resolve(host, "../opencode-v214-output"),
  stdout: "pipe",
  stderr: "pipe",
})
assert.equal(patch.exitCode, 0)
await writeFile(path.join(directory, "host-v214.patch"), patch.stdout, { flag: "wx", mode: 0o600 })
await writeFile(
  path.join(directory, "baseline.json"),
  JSON.stringify(
    {
      current,
      upstream: head.stdout.toString().trim(),
      sourceManifest: manifest,
      patchSHA256: new Bun.CryptoHasher("sha256").update(patch.stdout).digest("hex"),
    },
    null,
    2,
  ) + "\n",
  { flag: "wx", mode: 0o600 },
)
console.log(
  JSON.stringify({ verifiedFiles: Object.keys(manifest.files).length, pluginsCopied: 7, baselineSaved: true }),
)
