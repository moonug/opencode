import assert from "node:assert/strict"
import { constants } from "node:fs"
import { copyFile, lstat, realpath, rename, stat, symlink, unlink } from "node:fs/promises"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { assertClosed, assertIdle, backup, checkpoint, databaseFingerprint } from "./database"
import { exists, journal, safePath } from "./fs"

export async function switchPair(input: {
  database: string
  candidate: string
  current: string
  oldRelease: string
  newRelease: string
  directory: string
  before: ReturnType<typeof databaseFingerprint>
  after: ReturnType<typeof databaseFingerprint>
}) {
  for (const file of [
    input.database,
    input.candidate,
    input.directory,
    input.oldRelease,
    input.newRelease,
    path.dirname(input.current),
  ])
    await safePath(file)
  for (const root of [input.oldRelease, input.newRelease])
    assert((await stat(root)).isDirectory(), "Release directory is unavailable")
  assert((await lstat(input.current)).isSymbolicLink(), "Current release must be a symlink")
  assertClosed(input.database)
  assertIdle(input.database)
  assert.equal(await realpath(input.current), input.oldRelease)
  assert(isDeepStrictEqual(databaseFingerprint(input.database), input.before), "Live database changed since backup")
  assert(
    isDeepStrictEqual(databaseFingerprint(input.candidate), input.after),
    "Candidate database changed after verification",
  )
  const previous = path.join(input.directory, "previous.db")
  // Temporary names keep the historical upgrade-220 suffix: switch journals written by earlier
  // runs are validated against it.
  const incoming = `${input.database}.upgrade-220-${crypto.randomUUID()}`
  const next = `${input.current}.upgrade-220-${crypto.randomUUID()}`
  const file = path.join(input.directory, "switch.json")
  assert(!(await exists(file)), "Switch journal already exists")
  assert(
    !(await exists(previous)) && !(await exists(incoming)) && !(await exists(next)),
    "Switch destination already exists",
  )
  checkpoint(input.database)
  checkpoint(input.candidate)
  await copyFile(input.candidate, incoming, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
  await symlink(path.relative(path.dirname(input.current), input.newRelease), next)
  const record = { ...input, previous, incoming, next }
  await journal(file, { ...record, phase: "prepared" })
  assertClosed(input.database)
  await rename(input.database, previous)
  await journal(file, { ...record, phase: "old-database-saved" })
  await rename(incoming, input.database)
  await journal(file, { ...record, phase: "new-database-installed" })
  await rename(next, input.current)
  await journal(file, { ...record, phase: "switched" })
  assert(isDeepStrictEqual(databaseFingerprint(input.database), input.after), "Installed database differs")
  assert.equal(await realpath(input.current), input.newRelease)
  return record
}

export async function restorePair(authority: {
  directory: string
  database: string
  candidate: string
  current: string
  oldRelease: string
  newRelease: string
}) {
  const directory = authority.directory
  const file = path.join(directory, "switch.json")
  for (const entry of [
    directory,
    file,
    authority.database,
    authority.candidate,
    authority.oldRelease,
    authority.newRelease,
    path.dirname(authority.current),
  ])
    await safePath(entry)
  for (const root of [authority.oldRelease, authority.newRelease])
    assert((await stat(root)).isDirectory(), "Release directory is unavailable")
  const record = await Bun.file(file).json()
  assert(record && typeof record === "object" && !Array.isArray(record), "Invalid switch journal")
  for (const key of ["directory", "database", "candidate", "current", "oldRelease", "newRelease"] as const)
    assert.equal(record[key], authority[key], "Unauthorized switch journal path")
  assert(
    ["prepared", "old-database-saved", "new-database-installed", "switched", "restored"].includes(record.phase),
    "Invalid switch phase",
  )
  assert.equal(record.previous, path.join(directory, "previous.db"), "Unauthorized previous database")
  for (const [key, base] of [
    ["incoming", `${authority.database}.upgrade-220-`],
    ["next", `${authority.current}.upgrade-220-`],
  ] as const) {
    assert(
      typeof record[key] === "string" &&
        record[key].startsWith(base) &&
        /^[A-Za-z0-9-]+$/.test(record[key].slice(base.length)),
      "Unauthorized switch temporary path",
    )
  }
  for (const fingerprint of [record.before, record.after]) {
    assert(
      fingerprint && typeof fingerprint === "object" && !Array.isArray(fingerprint),
      "Invalid database fingerprint",
    )
    assert(Object.keys(fingerprint).length > 0 && fingerprint.$schema, "Missing schema fingerprint")
    for (const [name, value] of Object.entries(fingerprint)) {
      assert(name === "$schema" || /^[A-Za-z_][A-Za-z_0-9]*$/.test(name), "Invalid fingerprint table")
      assert(
        value &&
          typeof value === "object" &&
          "rows" in value &&
          Number.isSafeInteger(value.rows) &&
          Number(value.rows) >= 0 &&
          "sha256" in value &&
          typeof value.sha256 === "string" &&
          /^[a-f0-9]{64}$/.test(value.sha256),
        "Invalid database fingerprint",
      )
    }
  }
  for (const entry of [record.previous, record.incoming]) await safePath(entry)
  assert((await lstat(record.current)).isSymbolicLink(), "Current release must be a symlink")
  const active = await realpath(record.current)
  assert(active === record.oldRelease || active === record.newRelease, "Current release changed independently")
  if (!(await exists(record.previous))) {
    assert(["prepared", "restored"].includes(record.phase), "Pre-upgrade database is unavailable")
    assert.equal(active, record.oldRelease)
    assertClosed(record.database)
    assert(isDeepStrictEqual(databaseFingerprint(record.database), record.before), "Original database changed")
    await journal(file, { ...record, phase: "restored" })
    return
  }
  const restored = (await exists(record.database))
    ? isDeepStrictEqual(databaseFingerprint(record.database), record.before)
    : false
  if (await exists(record.database)) {
    assertClosed(record.database)
    assertIdle(record.database)
  }
  if ((await exists(record.database)) && !restored) {
    const preserved = path.join(directory, `post-upgrade-${crypto.randomUUID()}.db`)
    await backup(record.database, preserved)
    assert(
      isDeepStrictEqual(databaseFingerprint(preserved), record.after),
      "New V2 changes preserved; automatic rollback refused",
    )
  }
  assert(isDeepStrictEqual(databaseFingerprint(record.previous), record.before), "Pre-upgrade backup differs")
  if (!restored) {
    const replacement = `${record.database}.restore-${crypto.randomUUID()}`
    await copyFile(record.previous, replacement, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
    if (await exists(record.database)) {
      checkpoint(record.database)
      await rename(record.database, path.join(directory, `replaced-${crypto.randomUUID()}.db`))
    }
    await rename(replacement, record.database)
  }
  const link = `${record.current}.restore-${crypto.randomUUID()}`
  await symlink(path.relative(path.dirname(record.current), record.oldRelease), link)
  await rename(link, record.current)
  await journal(file, { ...record, phase: "restored" })
  assert(isDeepStrictEqual(databaseFingerprint(record.database), record.before))
}

// Release activation swaps only the current symlink: schema-neutral steps keep one database and
// let running processes finish on the release they started with.
export async function switchRelease(input: {
  id: string
  current: string
  oldRelease: string
  newRelease: string
  directory: string
}) {
  for (const entry of [path.dirname(input.current), input.oldRelease, input.newRelease, input.directory])
    await safePath(entry)
  for (const root of [input.oldRelease, input.newRelease])
    assert((await stat(root)).isDirectory(), "Release directory is unavailable")
  assert((await lstat(input.current)).isSymbolicLink(), "Current release must be a symlink")
  assert.equal(await realpath(input.current), input.oldRelease)
  const file = path.join(input.directory, "switch.json")
  assert(!(await exists(file)), "Switch journal already exists")
  const next = input.current + ".upgrade-" + input.id + "-" + crypto.randomUUID()
  assert(!(await exists(next)), "Switch destination already exists")
  const root = path.dirname(input.current)
  for (const name of ["installation.json", "README.md"]) {
    await safePath(path.join(root, name))
    await copyFile(path.join(root, name), path.join(input.directory, name), constants.COPYFILE_EXCL)
  }
  const record = {
    id: input.id,
    current: input.current,
    oldRelease: input.oldRelease,
    newRelease: input.newRelease,
    directory: input.directory,
    next,
  }
  await journal(file, { ...record, phase: "prepared" })
  await symlink(path.relative(root, input.newRelease), next)
  await rename(next, input.current)
  await journal(file, { ...record, phase: "switched" })
  assert.equal(await realpath(input.current), input.newRelease)
  return record
}

export async function restoreRelease(authority: {
  id: string
  current: string
  oldRelease: string
  newRelease: string
  directory: string
}) {
  const file = path.join(authority.directory, "switch.json")
  for (const entry of [authority.directory, file, path.dirname(authority.current), authority.oldRelease, authority.newRelease])
    await safePath(entry)
  for (const root of [authority.oldRelease, authority.newRelease])
    assert((await stat(root)).isDirectory(), "Release directory is unavailable")
  const record = await Bun.file(file).json()
  for (const key of ["id", "current", "oldRelease", "newRelease", "directory"] as const)
    assert.equal(record[key], authority[key], "Unauthorized switch journal path")
  assert(["prepared", "switched", "restored"].includes(record.phase), "Invalid switch phase")
  const prefix = authority.current + ".upgrade-" + authority.id + "-"
  assert(
    typeof record.next === "string" &&
      record.next.startsWith(prefix) &&
      /^[A-Za-z0-9-]+$/.test(record.next.slice(prefix.length)),
    "Unauthorized switch temporary path",
  )
  const root = path.dirname(authority.current)
  const active = await realpath(authority.current)
  assert(active === authority.oldRelease || active === authority.newRelease, "Current release changed independently")
  if (active === authority.newRelease) {
    const next = authority.current + ".upgrade-" + authority.id + "-" + crypto.randomUUID()
    assert(!(await exists(next)), "Switch destination already exists")
    await symlink(path.relative(root, authority.oldRelease), next)
    await rename(next, authority.current)
    assert.equal(await realpath(authority.current), authority.oldRelease)
  } else if (await exists(record.next)) await unlink(record.next)
  for (const name of ["installation.json", "README.md"]) {
    await safePath(path.join(root, name))
    await copyFile(path.join(authority.directory, name), path.join(root, name))
  }
  await journal(file, { ...record, phase: "restored" })
}

