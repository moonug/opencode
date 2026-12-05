import assert from "node:assert/strict"
import { chmod, cp, mkdir, readFile, realpath, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { inventory } from "../../lib/inventory"

process.umask(0o077)
const host = path.resolve(import.meta.dir, "../../../../../opencode-v241-output")
const directory = path.join(host, ".cache/upgrade-241")
const current = await realpath(path.join(homedir(), ".local/share/opencode2/current"))
assert.equal(current, path.join(homedir(), ".local/share/opencode2/releases/2.2.1+moonug.effect-stack.1"))

// The live release carries three intentional plugin deltas (planning build
// access to plan_review, ensemble shutdown heal). They are newer than the
// sealed manifest, so the manifest check below expects exactly them.
const expectedDeltas = [
  "plugins/ensemble/src/v2-setup.ts",
  "plugins/ensemble/src/watchdog.ts",
  "plugins/planning/v2/index.ts",
]

const manifest = await Bun.file(path.join(current, "manifest.json")).json()
assert.equal(manifest.version, "2.2.1+moonug.effect-stack.1")
assert.equal(manifest.upstream, "3ebcf9a32c7b28f658cfee80775448929361727a")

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
assert.deepEqual(
  drifted.map((entry) => entry.file).sort(),
  expectedDeltas,
  `Unexpected release drift: ${JSON.stringify(drifted)}`,
)

const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: host, stdout: "pipe", stderr: "pipe" })
assert.equal(head.exitCode, 0)
assert.equal(head.stdout.toString().trim(), "6f0514052a3c859894ad01bb14cc14dda1e44b96")

// The host patch was exported from the live patched tree and reconciled with
// the sealed release: five TUI files drifted after the release was sealed, so
// their authoritative content lives in host-release/ and they are ported by
// hand instead of through the patch.
const patchPath = path.join(directory, "host-v221.patch")
const patch = await readFile(patchPath)
const manualPort = [
  "packages/tui/src/component/prompt/index.tsx",
  "packages/tui/src/component/use-connected.tsx",
  "packages/tui/src/context/local.tsx",
  "packages/tui/src/plugin/api.tsx",
  "packages/tui/src/routes/session/index.tsx",
]
for (const file of manualPort) {
  assert.ok(!patch.includes(`a/${file}`), `${file} must stay out of the automatic patch`)
  await readFile(path.join(directory, "host-release", file))
}

await mkdir(directory, { recursive: true, mode: 0o700 })
await cp(path.join(current, "plugins"), path.join(directory, "plugins"), { recursive: true, force: false, errorOnExist: true })
// The planning plugin rewrites message parts in place; upstream 2.4.1 widened the message content
// union, so the rewrite needs the same narrowing the core test uses.
const pluginPatch = Bun.spawnSync(["git", "apply", "-p1", path.join(import.meta.dir, "plugin-241.patch")], {
  cwd: path.join(directory, "plugins"),
  stdout: "pipe",
  stderr: "pipe",
})
assert.equal(pluginPatch.exitCode, 0, pluginPatch.stderr.toString())
await chmod(patchPath, 0o600)
await writeFile(
  path.join(directory, "baseline.json"),
  JSON.stringify(
    {
      current,
      upstream: head.stdout.toString().trim(),
      sourceManifest: manifest,
      installedFiles: actual,
      releaseDrift: drifted,
      hostPatch: {
        file: "host-v221.patch",
        bytes: patch.byteLength,
        manualPortFiles: manualPort,
        newFiles: (await readFile(path.join(directory, "host-new-files.txt"), "utf8"))
          .trim()
          .split("\n")
          .filter(Boolean),
      },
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
    hostPatchBytes: patch.byteLength,
    manualPortFiles: manualPort.length,
  }),
)
