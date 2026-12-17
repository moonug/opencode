import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { lstat, realpath, unlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { exists, journal, safePath } from "./fs"
import type { Migration } from "./types"

export async function coordinator(root: string) {
  await safePath(root)
  const file = path.join(root, "upgrade-lock.db")
  await safePath(file)
  const db = new Database(file, { create: true })
  try {
    // SQLite retains OS ownership through synchronous work and releases it on process death.
    db.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE")
  } catch (error) {
    db.close()
    throw error
  }
  return () => db.close()
}

export type OperationRecord = {
  id: string
  directory: string
  version: string
  phase: string
  mode?: "pair" | "rolling" | "release"
}

export function operationFile(root: string, migration: Migration) {
  return path.join(root, `upgrade-${migration.id}.json`)
}

export async function readOperation(root: string, migration: Migration) {
  const file = operationFile(root, migration)
  await safePath(file)
  const active = await Bun.file(file).json()
  assert(
    active && typeof active.id === "string" && /^[a-f0-9-]{36}$/.test(active.id) && active.version === migration.version,
    "Invalid operation identity",
  )
  assert(
    typeof active.directory === "string" &&
      path.dirname(active.directory) === path.join(root, "backups") &&
      new RegExp(`^upgrade-${migration.id}-[a-f0-9-]{36}$`).test(path.basename(active.directory)),
    "Unauthorized backup directory",
  )
  assert(
    ["preparing", "migrating", "switching", "switched", "activated", "restored"].includes(active.phase),
    "Invalid operation phase",
  )
  if (active.mode !== undefined) assert(["pair", "rolling", "release"].includes(active.mode), "Invalid operation mode")
  await safePath(active.directory)
  return active as OperationRecord
}

/** A half-finished earlier upgrade must be recovered before the next one starts. */
export async function assertTerminalOperations(root: string, earlier: Migration[]) {
  for (const migration of earlier) {
    const file = operationFile(root, migration)
    await safePath(file)
    if (!(await exists(file))) continue
    const previous = await Bun.file(file).json()
    assert(
      previous && typeof previous.id === "string" && /^[a-f0-9-]{36}$/.test(previous.id),
      `Invalid ${path.basename(file)} operation identity`,
    )
    assert(
      typeof previous.directory === "string" &&
        path.dirname(previous.directory) === path.join(root, "backups") &&
        new RegExp(`^upgrade-${migration.id}-[a-f0-9-]{36}$`).test(path.basename(previous.directory)),
      `Unauthorized ${path.basename(file)} backup directory`,
    )
    assert(["activated", "switched", "restored"].includes(previous.phase), `Previous ${path.basename(file)} operation requires recovery`)
  }
}

export async function assertOriginalPair(root: string, migration: Migration) {
  const original = path.join(root, "releases", migration.from)
  await safePath(root)
  await safePath(original)
  assert((await lstat(path.join(root, "current"))).isSymbolicLink(), "Current release must be a symlink")
  assert.equal(await realpath(path.join(root, "current")), original, "Unexpected original release")
  await assertTerminalOperations(root, migration.earlier)
  const database = path.join(root, "data/opencode/opencode.db")
  await safePath(database)
  assert((await lstat(database)).isFile(), "Original database is unavailable")
  if (!migration.assertBaseline) return
  const baseline = new Database(database, { readonly: true })
  try {
    migration.assertBaseline(baseline)
  } finally {
    baseline.close()
  }
}

export async function beginOperation(root: string, migration: Migration) {
  const unlock = await coordinator(root)
  const lock = path.join(root, "migration.lock")
  const operation = {
    id: crypto.randomUUID(),
    directory: path.join(root, `backups/upgrade-${migration.id}-${crypto.randomUUID()}`),
    version: migration.version,
    phase: "preparing",
  }
  try {
    await safePath(lock)
    assert(!(await exists(lock)), "Migration requires recovery first")
    if (migration.requiresPair) await assertOriginalPair(root, migration)
    const file = operationFile(root, migration)
    const active = (await exists(file)) ? await readOperation(root, migration) : undefined
    assert(!active || active.phase === "restored", "Previous operation requires recovery")
    await safePath(operation.directory)
    await journal(file, operation)
    await writeFile(lock, JSON.stringify(operation) + "\n", { flag: "wx", mode: 0o600 })
  } catch (error) {
    unlock()
    throw error
  }
  return {
    operation,
    async close() {
      try {
        if (!(await exists(path.join(operation.directory, "switch.json"))) && (await exists(lock))) {
          await safePath(lock)
          assert.equal((await Bun.file(lock).json()).id, operation.id, "Migration lock ownership changed")
          await unlink(lock)
        }
      } finally {
        unlock()
      }
    },
  }
}

export async function recoverUnswitched(root: string, current: string, oldRelease: string, migration: Migration) {
  const active = await readOperation(root, migration)
  const file = path.join(active.directory, "switch.json")
  await safePath(file)
  if (await exists(file)) return false
  assert(!(await exists(path.join(active.directory, "previous.db"))), "Missing switch journal with saved database")
  assert(["preparing", "switching", "restored"].includes(active.phase), "Missing switch journal")
  assert.equal(await realpath(current), oldRelease, "Original release is not active")
  await journal(operationFile(root, migration), { ...active, phase: "restored" })
  return true
}
