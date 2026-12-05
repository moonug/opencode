import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { constants } from "node:fs"
import { copyFile, rename, stat, unlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { start } from "./history-probe"

process.umask(0o077)
const directory = path.join(homedir(), ".local/share/opencode2/backups/history-v1-20261029")
const snapshot = path.join(directory, "source-pinned.db")
const converted = path.join(directory, "converted.db")
let phase = "preflight"

function count(db: Database, table: string) {
  assert(["session", "message", "part", "session_v2", "session_message", "credential"].includes(table))
  return db.query<{ count: number }, []>(`SELECT count(*) AS count FROM ${table}`).get()!.count
}

async function prepare(resume: boolean) {
  const source = new Database(`file:${snapshot}?immutable=1`, { readonly: true })
  const before = Object.fromEntries(["session", "message", "part"].map((table) => [table, count(source, table)]))
  source.close()
  if (!resume) await copyFile(snapshot, converted, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
  const db = new Database(converted)
  try {
    db.exec("PRAGMA foreign_keys=ON")
    db.transaction(() => {
      if (!resume) db.exec("DELETE FROM session_v2; DELETE FROM credential; DELETE FROM kv WHERE key='migration.v1-v2'")
      if (!db.query("SELECT 1 FROM kv WHERE key='migration.v1-v2'").get()) {
        assert.equal(count(db, "session_v2"), 0, "Old V2 projections remain")
        db.exec("DELETE FROM event")
      }
      for (const table of ["session", "message", "part"])
        assert.equal(count(db, table), before[table], "V1 rows changed")
    })()
  } finally {
    db.close()
  }
  const host = await start(converted)
  try {
    let previous = -1
    while (true) {
      const status = await host.client.migration.v1.status({ signal: AbortSignal.timeout(300_000) })
      assert(status.status !== "error", "Native conversion failed; private maintenance log retained")
      if (status.status === "completed") break
      const numerator = status.status === "running" ? (status.progress.numerator ?? 0) : 0
      if (Math.floor(numerator / 100) !== Math.floor(previous / 100)) {
        console.log(JSON.stringify({ phase: "conversion", completed: numerator, total: before.session }))
        previous = numerator
      }
      await Bun.sleep(1000)
    }
  } finally {
    await host.stop()
  }
  const result = new Database(converted, { readonly: true })
  try {
    assert.equal(count(result, "session_v2"), before.session, "Not every V1 session was converted")
    assert.equal(
      result
        .query<
          { count: number },
          []
        >("SELECT count(*) AS count FROM session WHERE id NOT IN (SELECT id FROM session_v2)")
        .get()!.count,
      0,
    )
    for (const table of ["session", "message", "part"])
      assert.equal(count(result, table), before[table], "V1 rows changed")
    assert.equal(Object.values(result.query("PRAGMA quick_check").get()!)[0], "ok")
    const report = {
      snapshotCompleted: (await stat(snapshot)).mtime.toISOString(),
      originalRows: before,
      convertedSessions: count(result, "session_v2"),
      convertedMessages: count(result, "session_message"),
      maintenanceHome: host.home,
      pendingImport: true,
    }
    await writeFile(path.join(directory, "conversion.json"), JSON.stringify(report, null, 2) + "\n", { flag: "wx" })
    console.log(JSON.stringify(report))
  } finally {
    result.close()
  }
}

function fingerprint(rows: unknown[]) {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(rows)).digest("hex")
}

async function transfer() {
  const baseline = new Database(`file:${path.join(directory, "target-before.db")}?immutable=1`, { readonly: true })
  const source = new Database(converted, { readonly: true })
  const sessions = source
    .query<{ id: string; parent_id: string | null; directory: string }, []>(
      `
    WITH RECURSIVE tree(id,parent_id,directory,depth) AS (
      SELECT id,parent_id,directory,0 FROM session_v2 WHERE parent_id IS NULL
      UNION ALL
      SELECT s.id,s.parent_id,s.directory,t.depth+1 FROM session_v2 s JOIN tree t ON s.parent_id=t.id
    ) SELECT id,parent_id,directory FROM tree ORDER BY depth,id
  `,
    )
    .all()
  assert.equal(sessions.length, count(source, "session_v2"), "Session hierarchy has missing parents or cycles")
  assert.equal(new Set(sessions.map((session) => session.id)).size, sessions.length)
  const originalSessions = baseline.query<{ id: string }, []>("SELECT id FROM session_v2").all()
  assert(
    originalSessions.every((session) => !sessions.some((item) => item.id === session.id)),
    "Conflicting session ID",
  )
  const originalMessages = baseline.query<{ id: string }, []>("SELECT id FROM session_message").all()
  assert(
    originalMessages.every((message) => !source.query("SELECT 1 FROM session_message WHERE id=?").get(message.id)),
    "Conflicting message ID",
  )
  const target = path.join(directory, "target-imported.db")
  await copyFile(path.join(directory, "target-before.db"), target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
  const exporter = await start(converted)
  try {
    const importer = await start(target)
    try {
      const destination = new Database(target, { readonly: true })
      try {
        let importedMessages = 0
        let completed = 0
        for (const session of sessions) {
          phase = `export:${completed}`
          const data = await exporter.client.session.export(
            { sessionID: session.id },
            { signal: AbortSignal.timeout(300_000) },
          )
          assert.equal(data.info.id, session.id)
          assert.equal(data.info.parentID ?? null, session.parent_id)
          assert.equal(data.info.location.directory, session.directory)
          phase = `import:${completed}`
          const imported = await importer.client.session.import(
            { ...data, location: data.info.location },
            { signal: AbortSignal.timeout(300_000) },
          )
          assert.equal(imported.id, session.id)
          phase = `verify:${completed}`
          const saved = await importer.client.session.export(
            { sessionID: session.id },
            { signal: AbortSignal.timeout(300_000) },
          )
          assert.equal(fingerprint([...saved.messages]), fingerprint([...data.messages]), "Imported transcript differs")
          for (const field of [
            "id",
            "parentID",
            "title",
            "agent",
            "model",
            "metadata",
            "permissions",
            "cost",
            "tokens",
            "location",
          ] as const)
            assert(isDeepStrictEqual(saved.info[field], data.info[field]), "Imported session metadata differs")
          assert.equal(saved.info.time.created, data.info.time.created)
          assert.equal(saved.info.time.archived, data.info.time.archived)
          importedMessages += saved.messages.length
          completed++
          if (completed % 100 === 0) console.log(JSON.stringify({ phase: "import", completed, total: sessions.length }))
        }
        phase = "verify-existing"
        for (const session of originalSessions)
          assert.equal(
            fingerprint(destination.query("SELECT * FROM session_v2 WHERE id=?").all(session.id)),
            fingerprint(baseline.query("SELECT * FROM session_v2 WHERE id=?").all(session.id)),
            "Existing session changed",
          )
        for (const message of originalMessages)
          assert.equal(
            fingerprint(destination.query("SELECT * FROM session_message WHERE id=?").all(message.id)),
            fingerprint(baseline.query("SELECT * FROM session_message WHERE id=?").all(message.id)),
            "Existing message changed",
          )
        assert.equal(
          fingerprint(destination.query("SELECT * FROM credential ORDER BY rowid").all()),
          fingerprint(baseline.query("SELECT * FROM credential ORDER BY rowid").all()),
          "Existing credentials changed",
        )
        assert.equal(count(destination, "session_v2"), sessions.length + originalSessions.length)
        assert.equal(count(destination, "session_message"), importedMessages + originalMessages.length)
        assert.equal(
          destination.query<{ count: number }, []>("SELECT count(*) AS count FROM session_inbox").get()!.count,
          0,
        )
        assert.equal(
          destination
            .query<{ count: number }, []>("SELECT count(*) AS count FROM session_v2 WHERE time_suspended IS NOT NULL")
            .get()!.count,
          0,
        )
        assert.equal(Object.values(destination.query("PRAGMA quick_check").get()!)[0], "ok")
        const result = {
          importedSessions: sessions.length,
          importedMessages,
          preservedSessions: originalSessions.length,
          preservedMessages: originalMessages.length,
          preservedCredentials: count(destination, "credential"),
          existingRecordsUnchanged: true,
          target,
          pendingActivation: true,
        }
        await writeFile(path.join(directory, "transfer.json"), JSON.stringify(result, null, 2) + "\n", { flag: "wx" })
        console.log(JSON.stringify(result))
      } finally {
        destination.close()
      }
    } finally {
      await importer.stop()
    }
  } finally {
    await exporter.stop()
    source.close()
    baseline.close()
  }
}

async function activate() {
  const app = path.join(homedir(), ".local/share/opencode2")
  const live = path.join(app, "data/opencode/opencode.db")
  const incoming = path.join(app, "data/opencode/history-incoming.db")
  const previous = path.join(directory, "target-before-activation.db")
  const target = path.join(directory, "target-imported.db")
  const lock = path.join(app, "migration.lock")
  const report = await Bun.file(path.join(directory, "transfer.json")).json()
  assert.equal(report.target, target)
  assert.equal(report.pendingActivation, true)
  assert(!(await Bun.file(previous).exists()), "Activation backup already exists")
  await writeFile(lock, "History activation in progress. Do not start opencode2.\n", { flag: "wx", mode: 0o600 })
  phase = "activation-preflight"
  const owners = () => {
    const result = Bun.spawnSync(["lsof", "-t", live], { stdout: "pipe", stderr: "pipe" })
    assert(
      result.exitCode === 1 && result.stdout.length === 0 && result.stderr.length === 0,
      "opencode2 database is still open; refusing replacement",
    )
  }
  owners()
  const baseline = new Database(`file:${path.join(directory, "target-before.db")}?immutable=1`, { readonly: true })
  const current = new Database(live, { readonly: true })
  try {
    const tables = baseline
      .query<
        { name: string },
        []
      >("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
    assert.deepEqual(
      current
        .query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all(),
      tables,
    )
    for (const table of tables) {
      assert(/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(table.name))
      const sql = `SELECT * FROM "${table.name}" ORDER BY rowid`
      assert.equal(
        fingerprint(current.query(sql).all()),
        fingerprint(baseline.query(sql).all()),
        "Live V2 changed since backup; refusing to overwrite newer data",
      )
    }
  } finally {
    current.close()
    baseline.close()
  }
  phase = "activation-checkpoint"
  for (const file of [live, target]) {
    const db = new Database(file)
    try {
      assert.equal(Object.values(db.query("PRAGMA wal_checkpoint(TRUNCATE)").get()!)[0], 0)
      assert.equal(Object.values(db.query("PRAGMA journal_mode=DELETE").get()!)[0], "delete")
    } finally {
      db.close()
    }
  }
  await copyFile(target, incoming, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
  owners()
  phase = "activation-replace"
  await rename(live, previous)
  await rename(incoming, live)
  phase = "activation-verify"
  const db = new Database(live, { readonly: true })
  try {
    assert.equal(count(db, "session_v2"), report.importedSessions + report.preservedSessions)
    assert.equal(count(db, "session_message"), report.importedMessages + report.preservedMessages)
    assert.equal(count(db, "credential"), report.preservedCredentials)
    assert.equal(Object.values(db.query("PRAGMA quick_check").get()!)[0], "ok")
    assert.equal(
      db
        .query<
          { count: number },
          []
        >("SELECT count(*) AS count FROM session_v2 s WHERE parent_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM session_v2 p WHERE p.id=s.parent_id)")
        .get()!.count,
      0,
    )
  } finally {
    db.close()
  }
  const result = { ...report, pendingActivation: false, activated: new Date().toISOString(), previous, live }
  await writeFile(path.join(directory, "activation.json"), JSON.stringify(result, null, 2) + "\n", { flag: "wx" })
  await unlink(lock)
  console.log(JSON.stringify(result))
}

if (import.meta.main) {
  try {
    if (process.argv[2] === "--activate") {
      await activate()
      process.exit(0)
    }
    if (process.argv[2] === "--transfer") {
      await transfer()
      process.exit(0)
    }
    if (process.argv[2] === "--diagnose") {
      const home = path.resolve(process.argv[3] ?? "")
      assert(home.startsWith(path.join(homedir(), ".local/share/opencode2/checks/history-")))
      const log =
        (await Bun.file(path.join(home, "server.log")).text()) +
        (await Bun.file(path.join(home, "data/opencode/log/opencode-local.log")).text())
      console.log(
        JSON.stringify({
          bytes: log.length,
          skippedRows: Object.fromEntries(
            ["invalid-message", "invalid-part", "orphan-part"].map((reason) => [
              reason,
              log
                .split("\n")
                .filter(
                  (line) => line.includes('message="Skipped V1 migration row"') && line.includes(`reason=${reason}`),
                ).length,
            ]),
          ),
          classifications: [
            ...new Set(
              log.match(
                /no such (?:column|table): [a-zA-Z0-9_.]+|SQLITE_[A-Z_]+|too many SQL variables|database is locked|NOT NULL constraint failed: [a-zA-Z0-9_.]+|UNIQUE constraint failed: [a-zA-Z0-9_.]+|[A-Za-z]+Error/g,
              ),
            ),
          ],
        }),
      )
      process.exit(0)
    }
    assert(
      ["--prepare", "--resume-conversion"].includes(process.argv[2] ?? ""),
      "Expected --prepare or --resume-conversion",
    )
    await prepare(process.argv[2] === "--resume-conversion")
  } catch {
    console.error(
      `History operation failed at ${phase}; backups retained; check activation state before removing any lock`,
    )
    process.exitCode = 1
  }
}
