import assert from "node:assert/strict"
import { constants } from "node:fs"
import { chmod, copyFile, cp, lstat, readdir, realpath, rename, stat } from "node:fs/promises"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { exists, hashFile, safePath } from "./fs"
import type { Migration } from "./types"

export async function inventory(root: string) {
  const result: Record<string, { sha256: string; size: number; mode: number }> = {}
  async function visit(relative: string): Promise<void> {
    const file = path.join(root, relative)
    const info = await lstat(file)
    assert(!info.isSymbolicLink(), "Release symlinks are forbidden")
    if (info.isDirectory()) {
      for (const name of (await readdir(file)).sort()) await visit(path.join(relative, name))
      return
    }
    assert(info.isFile() && info.nlink === 1, "Release contains a non-private file")
    result[relative] = { sha256: await hashFile(file), size: info.size, mode: info.mode & 0o777 }
  }
  for (const name of ["host", "plugins"]) await visit(name)
  return result
}

export async function verifyManifest(root: string, migration: Migration) {
  await safePath(root)
  await safePath(path.join(root, "manifest.json"))
  const manifest = await Bun.file(path.join(root, "manifest.json")).json()
  assert.equal(manifest.version, migration.version, "Unexpected release version")
  assert.equal(manifest.upstream, migration.upstream, "Unexpected upstream commit")
  assert(isDeepStrictEqual(manifest.files, await inventory(root)), "Release manifest mismatch")
  return manifest
}

export async function privateCopy(from: string, to: string) {
  await safePath(to)
  assert(!(await exists(to)), "Working configuration already exists")
  const source = await realpath(from)
  assert((await stat(source)).isDirectory(), "Configuration must be a directory")
  await cp(source, to, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: false })
  // Only this file is rewritten; replace its copied link instead of following it.
  const temporary = path.join(to, `opencode-${crypto.randomUUID()}.json`)
  await copyFile(path.join(source, "opencode.json"), temporary, constants.COPYFILE_EXCL)
  await chmod(temporary, 0o600)
  await rename(temporary, path.join(to, "opencode.json"))
  await safePath(path.join(to, "opencode.json"))
}
