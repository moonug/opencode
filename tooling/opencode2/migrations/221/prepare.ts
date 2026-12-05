import assert from "node:assert/strict"
import { chmod, copyFile, cp, mkdir, realpath, writeFile } from "node:fs/promises"
import { constants } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { verifyManifest } from "../../lib/inventory"
import { migration } from "./index"

process.umask(0o077)
const host = path.resolve(import.meta.dir, "../../../../../opencode-v221-output")
const directory = path.join(host, ".cache/upgrade-221")
const current = await realpath(path.join(homedir(), ".local/share/opencode2/current"))
assert.equal(current, path.join(homedir(), ".local/share/opencode2/releases/2.2.0+moonug.plugins.1"))
const manifest = await verifyManifest(current, migration)
const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: host, stdout: "pipe", stderr: "pipe" })
assert.equal(head.exitCode, 0)
assert.equal(head.stdout.toString().trim(), "3ebcf9a32c7b28f658cfee80775448929361727a")
await mkdir(path.join(host, ".cache"), { recursive: true })
await mkdir(directory, { mode: 0o700 })
await cp(path.join(current, "plugins"), path.join(directory, "plugins"), { recursive: true, force: false, errorOnExist: true })
await copyFile(path.join(current, "host/source.patch"), path.join(directory, "host-v220.patch"), constants.COPYFILE_EXCL)
await chmod(path.join(directory, "host-v220.patch"), 0o600)
await writeFile(path.join(directory, "baseline.json"), JSON.stringify({ current, upstream: head.stdout.toString().trim(), sourceManifest: manifest }, null, 2) + "\n", { flag: "wx", mode: 0o600 })
console.log(JSON.stringify({ verifiedFiles: Object.keys(manifest.files).length, pluginsCopied: 7, baselineSaved: true }))
