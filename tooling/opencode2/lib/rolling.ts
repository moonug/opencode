import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { lstat, readdir, realpath } from "node:fs/promises"
import path from "node:path"
import type { Migration, Settings } from "./types"
import { exists, safePath } from "./fs"
import { app } from "./paths"

type Descriptor = { id: string; sql: string | string[] }

const busy = (error: unknown) => /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(String(error))

export function appliedMigrationIds(database: string, migrations: readonly Descriptor[]) {
  const db = new Database(database, { readonly: true })
  try {
    const ids = new Set(db.query<{ id: string }, []>("SELECT id FROM migration").all().map((row) => row.id))
    return migrations.filter((migration) => ids.has(migration.id)).map((migration) => migration.id)
  } finally {
    db.close()
  }
}

/** Apply missing migrations in per-migration transactions without changing journal mode or WAL; safe on a live database. */
export async function applyOnlineMigrations(
  file: string,
  migrations: readonly Descriptor[],
  options: { retries?: number; delayMs?: number; busyTimeoutMs?: number } = {},
) {
  assert(await exists(file), "Database is unavailable")
  const database = new Database(file)
  try {
    database.run(`PRAGMA busy_timeout = ${options.busyTimeoutMs ?? 30000}`)
    database.run("PRAGMA foreign_keys = ON")
    const applied = new Set(
      database
        .query<{ id: string }, []>("SELECT id FROM migration")
        .all()
        .map((row) => row.id),
    )
    const pending = migrations.filter((migration) => !applied.has(migration.id))
    const retries = options.retries ?? 50
    const delayMs = options.delayMs ?? 100
    let count = 0
    for (const migration of pending) {
      for (let attempt = 0; ; attempt++) {
        try {
          database.run("BEGIN IMMEDIATE")
          try {
            const statements = Array.isArray(migration.sql) ? migration.sql : [migration.sql]
            for (const statement of statements) {
              if (!statement.trim()) continue
              database.run(statement)
            }
            database.query("INSERT INTO migration (id, time_completed) VALUES (?, ?)").run(migration.id, Date.now())
            database.run("COMMIT")
            count++
            break
          } catch (error) {
            try {
              database.run("ROLLBACK")
            } catch {}
            throw error
          }
        } catch (error) {
          if (!busy(error) || attempt >= retries) throw error
          await Bun.sleep(delayMs)
        }
      }
    }
    return count
  } finally {
    database.close()
  }
}

/** Releases whose schema matches the activation baseline (current and earlier release-only steps). */
export function compatibleVersions(migration: Migration) {
  const versions = new Set<string>([migration.from])
  let version = migration.from
  for (;;) {
    const step = [migration, ...migration.earlier].find((entry) => entry.version === version && entry.activation === "release")
    if (!step) return versions
    versions.add(step.from)
    version = step.from
  }
}

export function assertCompatibleConfig(settings: unknown) {
  const experimental = (settings as { experimental?: Record<string, unknown> } | undefined)?.experimental
  assert(experimental?.all_flags !== true, "Rolling activation requires experimental.all_flags disabled")
  for (const key of ["artifacts", "media_blob"] as const)
    assert(experimental?.[key] !== true, `Rolling activation requires experimental.${key} disabled`)
}

export async function assertNoLegacyBlobs(data: string) {
  const directory = path.join(data, "blobs")
  const info = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
  if (info === undefined) return
  assert(info.isDirectory() && !info.isSymbolicLink(), "Rolling activation requires no legacy blobs directory")
  assert((await readdir(directory)).length === 0, "Rolling activation requires an empty blobs directory")
}

export function artifactItemCount(database: string) {
  const db = new Database(database, { readonly: true })
  try {
    return db
      .query<{ count: number }, []>(
        "SELECT count(*) AS count FROM kv WHERE key >= 'artifact:item:' AND key < 'artifact:item;'",
      )
      .get()!.count
  } finally {
    db.close()
  }
}

export function holderVersion(executable: string, root = app) {
  const release = path.dirname(path.dirname(path.dirname(executable)))
  assert.equal(path.dirname(release), path.join(root, "releases"), "Unsupported process holds the database")
  return path.basename(release)
}

function parseFlags(output: string) {
  const match = output.match(/(?:^|\s)OPENCODE_FLAGS=([^\s]+)/)
  if (!match) return undefined
  const values = new Map<string, boolean>()
  for (const item of match[1]!.split(",").map((value) => value.trim()).filter(Boolean))
    values.set(item.startsWith("-") ? item.slice(1) : item, !item.startsWith("-"))
  return values
}

function processFlagOverride(pid: number) {
  const result = Bun.spawnSync(["/bin/ps", "eww", "-p", String(pid), "-o", "command="], {
    stdout: "pipe",
    stderr: "pipe",
  })
  if (result.exitCode !== 0) return undefined
  return parseFlags(result.stdout.toString())
}

function enabledByOverride(flags: Map<string, boolean> | undefined, key: "artifacts" | "media_blob") {
  if (!flags) return false
  return flags.get(key) ?? flags.get("all") === true
}

async function databaseHolders(database: string) {
  await safePath(database)
  const result = Bun.spawnSync(["/usr/sbin/lsof", "-t", database], { stdout: "pipe", stderr: "pipe" })
  if (result.exitCode === 1 && result.stdout.length === 0 && result.stderr.length === 0) return []
  assert.equal(result.exitCode, 0, "Cannot verify database holders")
  assert.equal(result.stderr.length, 0, "Cannot verify database holders")
  return Array.from(
    new Set(
      result.stdout
        .toString()
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map(Number)
        .filter((pid) => Number.isSafeInteger(pid) && pid > 0),
    ),
  )
}

async function executableOf(pid: number) {
  const result = Bun.spawnSync(["/usr/sbin/lsof", "-a", "-p", String(pid), "-d", "txt", "-Fn"], {
    stdout: "pipe",
    stderr: "pipe",
  })
  if (result.exitCode !== 0) return undefined
  for (const line of result.stdout.toString().split("\n")) {
    if (!line.startsWith("n")) continue
    return realpath(line.slice(1)).catch(() => undefined)
  }
  return undefined
}

export async function assertCompatibleHolders(database: string, versions: ReadonlySet<string>) {
  for (const pid of await databaseHolders(database)) {
    const executable = await executableOf(pid)
    if (executable === undefined) continue
    const version = holderVersion(executable)
    assert(versions.has(version), `Unsupported opencode2 release ${version} holds the database`)
    const flags = processFlagOverride(pid)
    for (const key of ["artifacts", "media_blob"] as const)
      assert(!enabledByOverride(flags, key), `Rolling activation requires OPENCODE_FLAGS without ${key}`)
  }
}

export async function assertRollingPreflight(input: {
  migration: Migration
  settings: Settings
  database: string
  data: string
  baseline?: boolean
}) {
  await safePath(input.database)
  await assertCompatibleHolders(input.database, compatibleVersions(input.migration))
  assertCompatibleConfig(input.settings)
  await assertNoLegacyBlobs(input.data)
  assert.equal(artifactItemCount(input.database), 0, "Rolling activation requires no artifact items in kv")
  if (input.baseline !== false) {
    const db = new Database(input.database, { readonly: true })
    try {
      input.migration.assertBaseline?.(db)
    } finally {
      db.close()
    }
  }
}
