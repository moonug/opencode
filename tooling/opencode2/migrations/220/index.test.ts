import { afterEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import {
  chmod,
  copyFile,
  link,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { assertCurrentPlugins } from "../../lib/checks"
import { assertClosed, assertIdle, backup, databaseFingerprint, restoreSweep } from "../../lib/database"
import { inventory, privateCopy, verifyManifest } from "../../lib/inventory"
import { beginOperation, coordinator, readOperation, recoverUnswitched } from "../../lib/operation"
import { app } from "../../lib/paths"
import { optionalSource } from "../../lib/source"
import { restorePair, switchPair } from "../../lib/switch"
import { migration, migrations, pluginPaths, upstream, verifyMigration, version } from "./index"

const directories: string[] = []
const host = optionalSource("220")
const hostAvailable = host !== undefined && existsSync(host)

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

async function fixture() {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "opencode-upgrade-220-test-")))
  directories.push(directory)
  const database = path.join(directory, "active.db")
  const candidate = path.join(directory, "candidate.db")
  const db = new Database(database)
  try {
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, time_suspended INTEGER, time_compacting INTEGER);
      CREATE TABLE session_inbox (id TEXT PRIMARY KEY);
      CREATE TABLE session_pending (id TEXT PRIMARY KEY);
      CREATE TABLE message (id TEXT PRIMARY KEY, text TEXT);
      INSERT INTO session_v2 VALUES ('session', NULL, NULL);
      INSERT INTO message VALUES ('original', 'before');
    `)
  } finally {
    db.close()
  }
  await copyFile(database, candidate)
  const migrated = new Database(candidate)
  try {
    migrated.exec("DROP TABLE session_pending; CREATE TABLE blob (id TEXT PRIMARY KEY)")
  } finally {
    migrated.close()
  }
  const oldRelease = path.join(directory, "old")
  const newRelease = path.join(directory, "new")
  await mkdir(oldRelease)
  await mkdir(newRelease)
  const current = path.join(directory, "current")
  await symlink("old", current)
  return {
    directory,
    database,
    candidate,
    current,
    oldRelease: await realpath(oldRelease),
    newRelease: await realpath(newRelease),
    before: databaseFingerprint(database),
    after: databaseFingerprint(candidate),
  }
}

test("backup includes committed WAL data, excludes uncommitted data, and never clobbers", async () => {
  const input = await fixture()
  const db = new Database(input.database)
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; INSERT INTO message VALUES ('wal', 'committed')")
    expect((await stat(`${input.database}-wal`)).size).toBeGreaterThan(0)
    const committed = databaseFingerprint(input.database)
    db.exec("BEGIN; INSERT INTO message VALUES ('pending', 'uncommitted')")
    const destination = path.join(input.directory, "backup.db")
    await backup(input.database, destination)
    expect(databaseFingerprint(destination)).toEqual(committed)
    expect((await stat(destination)).mode & 0o777).toBe(0o600)
    await expect(backup(input.database, destination)).rejects.toThrow()
    expect(databaseFingerprint(destination)).toEqual(committed)
    db.exec("ROLLBACK")
  } finally {
    db.close()
  }
})

test("fingerprints are repeatable, include empty tables, and detect same-count edits", async () => {
  const input = await fixture()
  expect(databaseFingerprint(input.database)).toEqual(input.before)
  expect(input.before.session_pending?.rows).toBe(0)
  expect(input.before.message?.rows).toBe(1)
  const db = new Database(input.database)
  try {
    db.exec("UPDATE message SET text='changed'")
  } finally {
    db.close()
  }
  const changed = databaseFingerprint(input.database)
  expect(changed.message?.rows).toBe(input.before.message?.rows)
  expect(changed.message?.sha256).not.toBe(input.before.message?.sha256)
  expect(changed.session_v2).toEqual(input.before.session_v2)
})

test("fingerprints use primary key order for WITHOUT ROWID tables", async () => {
  const input = await fixture()
  const db = new Database(input.database)
  try {
    db.exec(`
      CREATE TABLE without_rowid (k TEXT, v TEXT, n INTEGER, PRIMARY KEY(k, n)) WITHOUT ROWID;
      INSERT INTO without_rowid VALUES ('b', 'second', 2), ('a', 'first', 1);
    `)
  } finally {
    db.close()
  }
  const candidate = new Database(input.candidate)
  try {
    candidate.exec(`
      CREATE TABLE without_rowid (k TEXT, v TEXT, n INTEGER, PRIMARY KEY(k, n));
      INSERT INTO without_rowid VALUES ('a', 'first', 1), ('b', 'second', 2);
    `)
  } finally {
    candidate.close()
  }
  expect(databaseFingerprint(input.database).without_rowid).toEqual(databaseFingerprint(input.candidate).without_rowid)
})

test.each(["time_suspended", "time_compacting"])("idle rejects a %s claim", async (column) => {
  const input = await fixture()
  expect(() => assertIdle(input.database)).not.toThrow()
  const db = new Database(input.database)
  try {
    db.exec(`UPDATE session_v2 SET ${column}=1`)
  } finally {
    db.close()
  }
  expect(() => assertIdle(input.database)).toThrow("Sessions are executing")
})

test.each(["session_inbox", "session_pending"])("idle rejects %s work without deleting it", async (table) => {
  const input = await fixture()
  const db = new Database(input.database)
  try {
    db.exec(`INSERT INTO ${table} VALUES ('pending')`)
  } finally {
    db.close()
  }
  const before = databaseFingerprint(input.database)
  expect(() => assertIdle(input.database)).toThrow("Pending work must not be discarded")
  expect(databaseFingerprint(input.database)).toEqual(before)
  expect(() => assertIdle(input.candidate)).not.toThrow()
})

test("closed rejects an actual open file descriptor and accepts it after close", async () => {
  const input = await fixture()
  const handle = await open(input.database, "r")
  try {
    expect(() => assertClosed(input.database)).toThrow("Database still open")
  } finally {
    await handle.close()
  }
  expect(() => assertClosed(input.database)).not.toThrow()
})

test.each(["content", "mode", "extra", "upstream"])("manifest rejects %s mismatch", async (mutation) => {
  const input = await fixture()
  await mkdir(path.join(input.directory, "host"))
  await mkdir(path.join(input.directory, "plugins"))
  const payload = path.join(input.directory, "host", "binary")
  await writeFile(payload, "fixture", { mode: 0o700 })
  const manifest = { version, upstream, files: await inventory(input.directory) }
  await writeFile(path.join(input.directory, "manifest.json"), JSON.stringify(manifest))
  expect(await verifyManifest(input.directory, migration)).toEqual(manifest)
  if (mutation === "content") await writeFile(payload, "changed")
  if (mutation === "mode") await chmod(payload, 0o600)
  if (mutation === "extra") await writeFile(path.join(input.directory, "plugins", "extra"), "extra")
  if (mutation === "upstream")
    await writeFile(path.join(input.directory, "manifest.json"), JSON.stringify({ ...manifest, upstream: "wrong" }))
  await expect(verifyManifest(input.directory, migration)).rejects.toThrow()
})

test.each(["baseline", "candidate", "previous", "journal"])("switch refuses stale or occupied %s", async (conflict) => {
  const input = await fixture()
  if (conflict === "baseline" || conflict === "candidate") {
    const db = new Database(conflict === "baseline" ? input.database : input.candidate)
    try {
      db.exec("UPDATE message SET text='changed'")
    } finally {
      db.close()
    }
  }
  const occupied = path.join(input.directory, conflict === "previous" ? "previous.db" : "switch.json")
  if (conflict === "previous" || conflict === "journal") await writeFile(occupied, "do not overwrite")
  const before = databaseFingerprint(input.database)
  await expect(switchPair(input)).rejects.toThrow()
  expect(databaseFingerprint(input.database)).toEqual(before)
  expect(await realpath(input.current)).toBe(input.oldRelease)
  if (conflict === "previous" || conflict === "journal")
    expect(await Bun.file(occupied).text()).toBe("do not overwrite")
})

test("switch installs a matched pair and rollback preserves both databases", async () => {
  const input = await fixture()
  const record = await switchPair(input)
  expect(databaseFingerprint(input.database)).toEqual(input.after)
  expect(databaseFingerprint(record.previous)).toEqual(input.before)
  expect(await realpath(input.current)).toBe(input.newRelease)
  expect((await Bun.file(path.join(input.directory, "switch.json")).json()).phase).toBe("switched")
  await restorePair(input)
  expect(databaseFingerprint(input.database)).toEqual(input.before)
  expect(await realpath(input.current)).toBe(input.oldRelease)
  const preserved = (await readdir(input.directory)).filter((name) => name.startsWith("post-upgrade-"))
  expect(preserved).toHaveLength(1)
  expect(databaseFingerprint(path.join(input.directory, preserved[0]!))).toEqual(input.after)
})

test.each(["prepared", "old-database-saved", "new-database-installed"])(
  "rollback recovers a crash after a rename but before the next journal write (%s)",
  async (phase) => {
    const input = await fixture()
    const previous = path.join(input.directory, "previous.db")
    const incoming = `${input.database}.upgrade-220-fixture`
    const next = `${input.current}.upgrade-220-fixture`
    await copyFile(input.candidate, incoming)
    await symlink("new", next)
    await writeFile(
      path.join(input.directory, "switch.json"),
      JSON.stringify({ ...input, previous, incoming, next, phase }),
    )
    await rename(input.database, previous)
    if (phase !== "prepared") await rename(incoming, input.database)
    if (phase === "new-database-installed") await rename(next, input.current)
    await restorePair(input)
    expect(databaseFingerprint(input.database)).toEqual(input.before)
    expect(databaseFingerprint(previous)).toEqual(input.before)
    expect(await realpath(input.current)).toBe(input.oldRelease)
    expect((await Bun.file(path.join(input.directory, "switch.json")).json()).phase).toBe("restored")
  },
)

test("rollback preserves and refuses post-upgrade changes without switching the active pair", async () => {
  const input = await fixture()
  const record = await switchPair(input)
  const db = new Database(input.database)
  try {
    db.exec("INSERT INTO message VALUES ('new', 'post-upgrade work')")
  } finally {
    db.close()
  }
  const changed = databaseFingerprint(input.database)
  await expect(restorePair(input)).rejects.toThrow("New V2 changes preserved; automatic rollback refused")
  expect(databaseFingerprint(input.database)).toEqual(changed)
  expect(databaseFingerprint(record.previous)).toEqual(input.before)
  expect(await realpath(input.current)).toBe(input.newRelease)
  const preserved = (await readdir(input.directory)).filter((name) => name.startsWith("post-upgrade-"))
  expect(preserved).toHaveLength(1)
  expect(databaseFingerprint(path.join(input.directory, preserved[0]!))).toEqual(changed)
  expect((await Bun.file(path.join(input.directory, "switch.json")).json()).phase).toBe("switched")
})

test("editable config materializes its JSON without changing symlink or hardlink targets", async () => {
  const input = await fixture()
  const original = path.join(input.directory, "original")
  const config = path.join(input.directory, "config")
  await mkdir(original)
  await mkdir(config)
  await writeFile(path.join(original, "opencode.json"), '{"private":true}')
  await chmod(path.join(original, "opencode.json"), 0o444)
  await symlink(path.join(original, "opencode.json"), path.join(config, "opencode.json"))
  await symlink(original, path.join(config, "readonly-reference"))
  await privateCopy(config, path.join(input.directory, "work"))
  await writeFile(path.join(input.directory, "work/opencode.json"), "independent")
  expect(await Bun.file(path.join(original, "opencode.json")).text()).toBe('{"private":true}')
  expect((await stat(path.join(original, "opencode.json"))).mode & 0o777).toBe(0o444)
  await expect(privateCopy(original, path.join(input.directory, "independent"))).resolves.toBeUndefined()
  await writeFile(path.join(input.directory, "independent/opencode.json"), "changed")
  expect(await Bun.file(path.join(original, "opencode.json")).text()).toBe('{"private":true}')
  await link(path.join(original, "opencode.json"), path.join(original, "shared.json"))
  await privateCopy(original, path.join(input.directory, "hardlink-copy"))
  await chmod(path.join(input.directory, "hardlink-copy/shared.json"), 0o600)
  await writeFile(path.join(input.directory, "hardlink-copy/shared.json"), "independent")
  expect(await Bun.file(path.join(original, "opencode.json")).text()).toBe('{"private":true}')
  await symlink(original, path.join(input.directory, "linked"))
  await privateCopy(path.join(input.directory, "linked"), path.join(input.directory, "linked-copy"))
  await writeFile(path.join(input.directory, "linked-copy/opencode.json"), "independent")
  expect(await Bun.file(path.join(original, "opencode.json")).text()).toBe('{"private":true}')
  await expect(privateCopy(original, path.join(input.directory, "work"))).rejects.toThrow("already exists")
})

test("coordinator excludes another process and process death releases ownership", async () => {
  const input = await fixture()
  const unlock = await coordinator(input.directory)
  const script = `import { coordinator } from ${JSON.stringify(path.join(import.meta.dir, "../../lib/operation.ts"))}; const release = await coordinator(process.argv[1]); console.log("locked"); await new Promise(() => {});`
  try {
    const blocked = Bun.spawn([process.execPath, "-e", script, input.directory], { stdout: "pipe", stderr: "pipe" })
    expect(await blocked.exited).not.toBe(0)
  } finally {
    unlock()
  }
  const child = Bun.spawn([process.execPath, "-e", script, input.directory], { stdout: "pipe", stderr: "pipe" })
  const reader = child.stdout.getReader()
  try {
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("locked")
    await expect(coordinator(input.directory)).rejects.toThrow()
  } finally {
    child.kill("SIGKILL")
    await child.exited
    reader.releaseLock()
  }
  const recovered = await coordinator(input.directory)
  recovered()
})

test.each(["no-directory", "partial-backup", "no-report"])(
  "pre-switch failure retains identity and backups, removes owned launch lock, and recovers (%s)",
  async (phase) => {
    const input = await fixture()
    await mkdir(path.join(input.directory, "backups"))
    const guard = await beginOperation(input.directory, migration)
    const initial = await readOperation(input.directory, migration)
    expect(initial).toEqual(guard.operation)
    expect((await Bun.file(path.join(input.directory, "migration.lock")).json()).id).toBe(initial.id)
    if (phase !== "no-directory") {
      await mkdir(initial.directory)
      await writeFile(path.join(initial.directory, "retained.db"), "partial or complete backup")
    }
    if (phase === "no-report")
      await writeFile(
        path.join(input.directory, "upgrade-220.json"),
        JSON.stringify({ ...initial, phase: "switching" }),
      )
    await guard.close()
    expect(await Bun.file(path.join(input.directory, "migration.lock")).exists()).toBe(false)
    const unlock = await coordinator(input.directory)
    try {
      expect(await recoverUnswitched(input.directory, input.current, input.oldRelease, migration)).toBe(true)
      expect((await readOperation(input.directory, migration)).phase).toBe("restored")
    } finally {
      unlock()
    }
    if (phase !== "no-directory")
      expect(await Bun.file(path.join(initial.directory, "retained.db")).text()).toBe("partial or complete backup")
    expect(databaseFingerprint(input.database)).toEqual(input.before)
    const retry = await beginOperation(input.directory, migration)
    await retry.close()
  },
)

test("crashed preparation retains owned identity and allows recovery without report or switch journals", async () => {
  const input = await fixture()
  await mkdir(path.join(input.directory, "backups"))
  const script = `import { beginOperation } from ${JSON.stringify(path.join(import.meta.dir, "../../lib/operation.ts"))}; import { migration } from ${JSON.stringify(path.join(import.meta.dir, "index.ts"))}; const guard = await beginOperation(process.argv[1], migration); console.log("locked"); await new Promise(() => {});`
  const child = Bun.spawn([process.execPath, "-e", script, input.directory], { stdout: "pipe", stderr: "pipe" })
  const reader = child.stdout.getReader()
  try {
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("locked")
  } finally {
    child.kill("SIGKILL")
    await child.exited
    reader.releaseLock()
  }
  const initial = await readOperation(input.directory, migration)
  expect((await Bun.file(path.join(input.directory, "migration.lock")).json()).id).toBe(initial.id)
  const unlock = await coordinator(input.directory)
  try {
    expect(await recoverUnswitched(input.directory, input.current, input.oldRelease, migration)).toBe(true)
  } finally {
    unlock()
  }
  expect(databaseFingerprint(input.database)).toEqual(input.before)
})

test("pre-switch cleanup refuses to remove a foreign launch marker and releases the coordinator", async () => {
  const input = await fixture()
  const guard = await beginOperation(input.directory, migration)
  const lock = path.join(input.directory, "migration.lock")
  await writeFile(lock, JSON.stringify({ ...guard.operation, id: crypto.randomUUID() }))
  const foreign = await Bun.file(lock).text()
  await expect(guard.close()).rejects.toThrow("ownership changed")
  expect(await Bun.file(lock).text()).toBe(foreign)
  const unlock = await coordinator(input.directory)
  unlock()
})

test("activation CLI automatically recovers a failed preflight without leaving its launch marker", async () => {
  const input = await fixture()
  const root = path.join(input.directory, ".local/share/opencode2")
  const oldRelease = path.join(root, "releases/2.1.4+moonug.plugins.2-standalone.1")
  await mkdir(oldRelease, { recursive: true })
  await mkdir(path.join(root, "backups"))
  await symlink(path.relative(root, oldRelease), path.join(root, "current"))
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "index.ts"), "--activate"], {
    env: { ...process.env, HOME: input.directory },
    stdout: "pipe",
    stderr: "pipe",
  })
  expect(await child.exited).toBe(1)
  expect((await readOperation(root, migration)).phase).toBe("restored")
  expect(await Bun.file(path.join(root, "migration.lock")).exists()).toBe(false)
  expect(await realpath(path.join(root, "current"))).toBe(oldRelease)
  expect(databaseFingerprint(input.database)).toEqual(input.before)
})

test.each(["installed", "missing"])(
  "rollback CLI restores the %s database pair and metadata repeatedly",
  async (position) => {
    const input = await fixture()
    const root = path.join(input.directory, ".local/share/opencode2")
    const oldRelease = path.join(root, "releases/2.1.4+moonug.plugins.2-standalone.1")
    const newRelease = path.join(root, "releases", version)
    for (const directory of [
      oldRelease,
      newRelease,
      path.join(root, "backups"),
      path.join(root, "data/opencode"),
      path.join(input.directory, ".config/opencode2"),
      path.join(input.directory, ".local/state/opencode2"),
    ])
      await mkdir(directory, { recursive: true })
    const guard = await beginOperation(root, migration)
    const directory = guard.operation.directory
    await mkdir(path.join(directory, "work"), { recursive: true })
    const trial = {
      ...input,
      directory,
      oldRelease,
      newRelease,
      current: path.join(root, "current"),
      database: path.join(root, "data/opencode/opencode.db"),
      candidate: path.join(directory, "work/candidate.db"),
    }
    await symlink(path.relative(root, oldRelease), trial.current)
    await copyFile(input.database, trial.database)
    await copyFile(input.candidate, trial.candidate)
    await copyFile(input.database, path.join(root, "data/opencode/ensemble.db"))
    await writeFile(path.join(input.directory, ".config/opencode2/opencode.json"), "{}", { mode: 0o600 })
    const configJSON = new Bun.CryptoHasher("sha256").update("{}").digest("hex")
    await writeFile(
      path.join(directory, "report.json"),
      JSON.stringify({
        version,
        phase: "rehearsed",
        directory,
        candidate: trial.candidate,
        oldRelease,
        ensemble: input.before,
        config: { "opencode.json": `384:${configJSON}` },
        configJSON,
        state: {},
      }),
    )
    await writeFile(path.join(directory, "installation.json"), '{"version":"old-fixture"}')
    await writeFile(path.join(directory, "README.md"), "original instructions")
    await writeFile(path.join(root, "installation.json"), '{"version":"new-fixture"}')
    await writeFile(path.join(root, "README.md"), "new instructions")
    try {
      await switchPair(trial)
    } finally {
      await guard.close()
    }
    if (position === "missing") await rename(trial.database, path.join(directory, "replaced-interrupted.db"))
    for (let attempt = 0; attempt < 2; attempt++) {
      const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "index.ts"), "--rollback"], {
        env: { ...process.env, HOME: input.directory },
        stdout: "pipe",
        stderr: "pipe",
      })
      expect(await new Response(child.stderr).text()).toBe("")
      expect(await child.exited).toBe(0)
      expect((await readOperation(root, migration)).phase).toBe("restored")
      expect(await Bun.file(path.join(root, "migration.lock")).exists()).toBe(false)
      expect(await realpath(trial.current)).toBe(oldRelease)
      expect(databaseFingerprint(trial.database)).toEqual(input.before)
      expect(await Bun.file(path.join(root, "installation.json")).json()).toEqual({ version: "old-fixture" })
      expect(await Bun.file(path.join(root, "README.md")).text()).toBe("original instructions")
    }
  },
)

test("activation requires stable current plugin paths and rejects old release policies", () => {
  const plugins = pluginPaths.map((name) => path.join(app, "current/plugins", name))
  expect(() => assertCurrentPlugins({ plugins, policies: [{ resource: "plugin:*" }] }, migration)).not.toThrow()
  expect(() =>
    assertCurrentPlugins({ plugins: plugins.map((packagePath) => ({ package: packagePath })) }, migration),
  ).not.toThrow()
  const old = path.join(app, "releases/2.1.4+moonug.plugins.2-standalone.1/plugins/planning")
  expect(() => assertCurrentPlugins({ plugins: [old, ...plugins.slice(1)] }, migration)).toThrow("through current")
  expect(() => assertCurrentPlugins({ plugins, policies: [{ resource: `plugin:${old}` }] }, migration)).toThrow("pinned")
})

test("operation admission rejects a symlinked backups ancestor before writing its identity", async () => {
  const input = await fixture()
  const external = path.join(input.directory, "external")
  await mkdir(external)
  await symlink(external, path.join(input.directory, "backups"))
  await expect(beginOperation(input.directory, migration)).rejects.toThrow("symlink")
  expect(await readdir(external)).toEqual([])
  expect(await Bun.file(path.join(input.directory, "upgrade-220.json")).exists()).toBe(false)
  expect(await Bun.file(path.join(input.directory, "migration.lock")).exists()).toBe(false)
})

test.each(["traversal", "sibling", "symlink", "phase", "identity"])(
  "operation recovery rejects malicious %s",
  async (mutation) => {
    const input = await fixture()
    await mkdir(path.join(input.directory, "backups"))
    const guard = await beginOperation(input.directory, migration)
    const initial = guard.operation
    await guard.close()
    const external = path.join(input.directory, "external")
    await mkdir(external)
    if (mutation === "symlink") await symlink(external, initial.directory)
    const changed = {
      ...initial,
      ...(mutation === "traversal" ? { directory: path.join(input.directory, "backups") + "/../external" } : {}),
      ...(mutation === "sibling"
        ? { directory: path.join(input.directory, "backups-evil/upgrade-220-" + crypto.randomUUID()) }
        : {}),
      ...(mutation === "phase" ? { phase: "invented" } : {}),
      ...(mutation === "identity" ? { id: "foreign" } : {}),
    }
    await writeFile(path.join(input.directory, "upgrade-220.json"), JSON.stringify(changed))
    await expect(recoverUnswitched(input.directory, input.current, input.oldRelease, migration)).rejects.toThrow()
    expect(databaseFingerprint(input.database)).toEqual(input.before)
    expect(await realpath(input.current)).toBe(input.oldRelease)
  },
)

test.each(["switched", "restored"])("rollback resumes after the old database rename (%s)", async (phase) => {
  const input = await fixture()
  const record = await switchPair(input)
  await copyFile(record.previous, input.database)
  await writeFile(path.join(input.directory, "switch.json"), JSON.stringify({ ...record, phase }))
  await restorePair(input)
  await restorePair(input)
  expect(databaseFingerprint(input.database)).toEqual(input.before)
  expect(await realpath(input.current)).toBe(input.oldRelease)
})

test("rollback resumes after preserving the installed database but before restoring the old database", async () => {
  const input = await fixture()
  await switchPair(input)
  const preserved = path.join(input.directory, "replaced-crash.db")
  await rename(input.database, preserved)
  await restorePair(input)
  expect(databaseFingerprint(preserved)).toEqual(input.after)
  expect(databaseFingerprint(input.database)).toEqual(input.before)
  expect(await realpath(input.current)).toBe(input.oldRelease)
})

test("rollback preserves and refuses schema-only post-upgrade changes", async () => {
  const input = await fixture()
  await switchPair(input)
  const db = new Database(input.database)
  db.exec("CREATE INDEX new_user_index ON message(text)")
  db.close()
  const changed = databaseFingerprint(input.database)
  await expect(restorePair(input)).rejects.toThrow("New V2 changes preserved")
  expect(databaseFingerprint(input.database)).toEqual(changed)
  expect(await realpath(input.current)).toBe(input.newRelease)
  const preserved = (await readdir(input.directory)).find((name) => name.startsWith("post-upgrade-"))!
  expect(databaseFingerprint(path.join(input.directory, preserved))).toEqual(changed)
})

test.each([
  "database",
  "candidate",
  "directory",
  "previous",
  "incoming",
  "next",
  "oldRelease",
  "newRelease",
  "current",
  "phase",
  "before",
])("rollback rejects an untrusted %s before touching files", async (field) => {
  const input = await fixture()
  const record = await switchPair(input)
  const external = path.join(input.directory, "victim")
  await writeFile(external, "untouched")
  await writeFile(
    path.join(input.directory, "switch.json"),
    JSON.stringify({
      ...record,
      phase: "switched",
      [field]: field === "phase" ? "invented" : field === "before" ? {} : external,
    }),
  )
  await expect(restorePair(input)).rejects.toThrow()
  expect(await Bun.file(external).text()).toBe("untouched")
  expect(databaseFingerprint(input.database)).toEqual(input.after)
  expect(await realpath(input.current)).toBe(input.newRelease)
})

test("rollback rejects a symlinked backup and leaves its target unchanged", async () => {
  const input = await fixture()
  const record = await switchPair(input)
  const external = path.join(input.directory, "external.db")
  await rename(record.previous, external)
  await symlink(external, record.previous)
  await expect(restorePair(input)).rejects.toThrow("symlink")
  expect(databaseFingerprint(external)).toEqual(input.before)
  expect(databaseFingerprint(input.database)).toEqual(input.after)
})

test.each(["index", "trigger", "column"])("fingerprints detect schema-only %s changes", async (kind) => {
  const input = await fixture()
  const db = new Database(input.database)
  try {
    db.exec(
      kind === "index"
        ? "CREATE INDEX message_text ON message(text)"
        : kind === "trigger"
          ? "CREATE TRIGGER message_insert AFTER INSERT ON message BEGIN SELECT 1; END"
          : "ALTER TABLE message ADD COLUMN optional TEXT",
    )
  } finally {
    db.close()
  }
  expect(databaseFingerprint(input.database).$schema).not.toEqual(input.before.$schema)
})

test.each(["archive", "outside-window", "other-column", "unarchive", "new-row", "global"])(
  "maintenance reconciliation accepts only bounded sweep archives (%s)",
  async (mutation) => {
    const input = await fixture()
    const before = new Database(input.database)
    before.exec(
      "CREATE TABLE project (id TEXT PRIMARY KEY,name TEXT,time_archived INTEGER); INSERT INTO project VALUES ('first','first',NULL),('second','second',NULL),('global','global',NULL),('archived','archived',1)",
    )
    before.close()
    await copyFile(input.database, input.candidate)
    const original = databaseFingerprint(input.database)
    const after = new Database(input.candidate)
    after.exec("UPDATE project SET time_archived=150 WHERE id='first'")
    if (mutation === "outside-window") after.exec("UPDATE project SET time_archived=201 WHERE id='second'")
    if (mutation === "other-column") after.exec("UPDATE project SET name='changed' WHERE id='second'")
    if (mutation === "unarchive") after.exec("UPDATE project SET time_archived=NULL WHERE id='archived'")
    if (mutation === "new-row") after.exec("INSERT INTO project VALUES ('new','new',NULL)")
    if (mutation === "global") after.exec("UPDATE project SET time_archived=150 WHERE id='global'")
    after.close()
    const changed = databaseFingerprint(input.candidate)
    if (mutation === "archive") {
      expect(restoreSweep(input.database, input.candidate, 100, 200)).toBe(1)
      expect(databaseFingerprint(input.candidate)).toEqual(original)
    }
    if (mutation !== "archive") {
      expect(() => restoreSweep(input.database, input.candidate, 100, 200)).toThrow()
      expect(databaseFingerprint(input.candidate)).toEqual(changed)
    }
    expect(databaseFingerprint(input.database)).toEqual(original)
  },
)

test.skipIf(!hostAvailable).each(["valid", "wrong-id", "missing-index", "extra-trigger", "changed-marker", "literal-space"])(
  "migration verification checks exact journal and schema (%s)",
  async (mutation) => {
    const input = await fixture()
    const before = new Database(input.database)
    before.exec(
      "CREATE TABLE migration (id TEXT PRIMARY KEY,time_completed INTEGER NOT NULL); INSERT INTO migration VALUES ('old',1); CREATE TABLE schema_literal (value TEXT DEFAULT 'a b')",
    )
    before.close()
    await copyFile(input.database, input.candidate)
    const db = new Database(input.candidate)
    try {
      for (const migration of migrations) {
        const source = await Bun.file(
          path.join(host!, "packages/core/src/database/migration", `${migration.id}.ts`),
        ).text()
        const statements = [...source.matchAll(/tx\.run\(`((?:\\[\s\S]|[^`])*)`\)/g)]
        expect(statements.length).toBeGreaterThan(0)
        for (const statement of statements) db.exec(statement[1]!.replace(/\\`/g, "`"))
        db.query("INSERT INTO migration VALUES (?,2)").run(migration.id)
      }
      if (mutation === "wrong-id") db.exec("UPDATE migration SET id='wrong' WHERE id='20261025123711_blob'")
      if (mutation === "missing-index") db.exec("DROP INDEX blob_ref_hash_idx")
      if (mutation === "extra-trigger") db.exec("CREATE TRIGGER unexpected AFTER INSERT ON message BEGIN SELECT 1; END")
      if (mutation === "changed-marker") db.exec("UPDATE migration SET time_completed=3 WHERE id='old'")
      if (mutation === "literal-space")
        db.exec("DROP TABLE schema_literal; CREATE TABLE schema_literal (value TEXT DEFAULT 'a  b')")
    } finally {
      db.close()
    }
    if (mutation === "valid") expect(() => verifyMigration(input.database, input.candidate)).not.toThrow()
    if (mutation !== "valid") expect(() => verifyMigration(input.database, input.candidate)).toThrow()
  },
)
