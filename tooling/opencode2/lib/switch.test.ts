import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, realpath, symlink, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { restoreRelease, switchRelease } from "./switch"

async function layout() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "switch-")))
  for (const version of ["1.0.0", "1.0.1", "9.9.9"]) await mkdir(path.join(root, "releases", version), { recursive: true })
  await symlink(path.relative(root, path.join(root, "releases", "1.0.0")), path.join(root, "current"))
  await writeFile(path.join(root, "installation.json"), JSON.stringify({ version: "1.0.0" }) + "\n")
  await writeFile(path.join(root, "README.md"), "Installed host: 1.0.0\n")
  const directory = path.join(root, "operation")
  await mkdir(directory)
  return { root, directory, oldRelease: path.join(root, "releases", "1.0.0"), newRelease: path.join(root, "releases", "1.0.1") }
}

test("release activation swaps only the current symlink and can be restored", async () => {
  const input = await layout()
  const current = path.join(input.root, "current")
  await switchRelease({ id: "test", current, oldRelease: input.oldRelease, newRelease: input.newRelease, directory: input.directory })
  expect(await realpath(current)).toBe(input.newRelease)
  expect(JSON.parse(await readFile(path.join(input.directory, "installation.json"), "utf8")).version).toBe("1.0.0")
  await restoreRelease({ id: "test", current, oldRelease: input.oldRelease, newRelease: input.newRelease, directory: input.directory })
  expect(await realpath(current)).toBe(input.oldRelease)
  expect(await readFile(path.join(input.root, "README.md"), "utf8")).toBe("Installed host: 1.0.0\n")
})

test("rollback refuses a release that changed independently", async () => {
  const input = await layout()
  const current = path.join(input.root, "current")
  await switchRelease({ id: "test", current, oldRelease: input.oldRelease, newRelease: input.newRelease, directory: input.directory })
  await unlink(current)
  await symlink(path.relative(input.root, path.join(input.root, "releases", "9.9.9")), current)
  await expect(
    restoreRelease({ id: "test", current, oldRelease: input.oldRelease, newRelease: input.newRelease, directory: input.directory }),
  ).rejects.toThrow("Current release changed independently")
})

test("rollback refuses a switch journal written by another step", async () => {
  const input = await layout()
  const current = path.join(input.root, "current")
  await switchRelease({ id: "test", current, oldRelease: input.oldRelease, newRelease: input.newRelease, directory: input.directory })
  await expect(
    restoreRelease({ id: "other", current, oldRelease: input.oldRelease, newRelease: input.newRelease, directory: input.directory }),
  ).rejects.toThrow("Unauthorized switch journal path")
})
