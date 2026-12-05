import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { constants } from "node:fs"
import { copyFile, lstat, mkdir, rename, stat, statfs, unlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { isDeepStrictEqual } from "node:util"
import path from "node:path"
import { start } from "./history-probe"

process.umask(0o077)

const app = path.join(homedir(), ".local/share/opencode2")
const action = process.argv[2]
const runDirectory = process.argv.slice(3).find((argument) => !argument.startsWith("--"))
const refresh = process.argv.includes("--refresh") ? "-refresh" : ""
const legacyDirectory = path.join(app, "backups/history-v1-incremental-20261031")
const directory = runDirectory
  ? path.resolve(runDirectory)
  : action === "--prepare" && !refresh
    ? path.join(
        app,
        `backups/history-v1-incremental-${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomUUID()}`,
      )
    : legacyDirectory
const sourceLive = path.join(homedir(), ".local/share/opencode/opencode.db")
const sourceSnapshot = path.join(directory, "source-pinned.db")
const converted = path.join(directory, "converted.db")
const baselinePath = path.join(directory, `target-before${refresh}.db`)
const target = path.join(directory, `target-imported${refresh}.db`)
const live = path.join(app, "data/opencode/opencode.db")
const incoming = path.join(app, "data/opencode/history-incoming.db")
const previous = path.join(directory, `target-before-activation${refresh}.db`)
const lock = path.join(app, "migration.lock")
const prepareReport = path.join(directory, `prepare${refresh}.json`)
const transferReport = path.join(directory, `transfer${refresh}.json`)
const finalizeReport = path.join(directory, `finalize${refresh}.json`)
const activationReport = path.join(directory, `activation${refresh}.json`)
let phase = "preflight"

type MessageRow = {
  id: string
  session_id: string
  type: string
  seq: number
  time_created: number
  time_updated: number
  data: string
}

type SessionPlan = {
  id: string
  parent_id: string | null
}

function open(file: string, immutable = false) {
  if (immutable) return new Database(`file:${file}?immutable=1`, { readonly: true })
  return new Database(file)
}

function count(db: Database, table: "session" | "message" | "part" | "session_v2" | "session_message" | "credential") {
  return db.query<{ count: number }, []>(`SELECT count(*) AS count FROM ${table}`).get()!.count
}

function fingerprint(rows: unknown[]) {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(rows)).digest("hex")
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
      .join(",")}}`
  return JSON.stringify(value) ?? "undefined"
}

function equalData(left: string, right: string) {
  return canonical(JSON.parse(left)) === canonical(JSON.parse(right))
}

async function exists(file: string) {
  return lstat(file).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false
      throw error
    },
  )
}

function checked(db: Database) {
  assert.equal(Object.values(db.query("PRAGMA quick_check").get()!)[0], "ok")
  assert.equal(db.query("PRAGMA foreign_key_check").all().length, 0)
}

async function backup(from: string, to: string) {
  const child = Bun.spawn(
    [
      "/usr/bin/sqlite3",
      "-readonly",
      from,
      ".timeout 10000",
      "BEGIN",
      "SELECT count(*) FROM sqlite_master;",
      `.backup ${JSON.stringify(to)}`,
      "ROLLBACK",
    ],
    { stdout: "pipe", stderr: "pipe" },
  )
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  assert.equal(await child.exited, 0, `SQLite backup failed; incomplete destination retained: ${stderr || stdout}`)
  const db = open(to)
  try {
    assert.equal(Object.values(db.query("PRAGMA wal_checkpoint(TRUNCATE)").get()!)[0], 0)
    assert.equal(Object.values(db.query("PRAGMA journal_mode=DELETE").get()!)[0], "delete")
  } finally {
    db.close()
  }
}

async function prepare() {
  assert(!(await exists(prepareReport)), "Preparation report already exists")
  assert.equal(path.dirname(directory), path.join(app, "backups"), "Run directory must be directly under the V2 backups directory")
  assert(!(await exists(directory)), "Run directory already exists")
  assert(!(await exists(lock)), "Another migration is in progress")
  await owners()
  const requiredSpace = (await stat(sourceLive)).size * 2 + (await stat(live)).size * 3 + 5 * 1024 ** 3
  const freeSpace = await statfs(app)
  assert(freeSpace.bavail * freeSpace.bsize > requiredSpace, "Insufficient free space for history snapshots and candidate")
  await mkdir(directory, { mode: 0o700 })
  await backup(sourceLive, sourceSnapshot)
  await backup(live, baselinePath)

  const source = open(sourceSnapshot, true)
  const baseline = open(baselinePath, true)
  let sourceCounts: { sessions: number; messages: number; parts: number }
  let baselineCounts: { sessions: number; messages: number; credentials: number }
  let pendingCounts: { missing: number; continued: number; targetOnly: number }
  try {
    source.exec(`ATTACH DATABASE 'file:${baselinePath}?immutable=1' AS target`)
    sourceCounts = {
      sessions: count(source, "session"),
      messages: count(source, "message"),
      parts: count(source, "part"),
    }
    pendingCounts = source
      .query<{ missing: number; continued: number; targetOnly: number }, []>(
        `SELECT
          (SELECT count(*) FROM session s LEFT JOIN target.session_v2 d ON d.id=s.id WHERE d.id IS NULL) AS missing,
          (SELECT count(*) FROM session s JOIN target.session_v2 d ON d.id=s.id WHERE s.time_updated>d.time_updated) AS continued,
          (SELECT count(*) FROM target.session_v2 d LEFT JOIN session s ON s.id=d.id WHERE s.id IS NULL) AS targetOnly`,
      )
      .get()!
    assert(pendingCounts.missing + pendingCounts.continued > 0, "No missing or continued V1 sessions to import")
    baselineCounts = {
      sessions: count(baseline, "session_v2"),
      messages: count(baseline, "session_message"),
      credentials: count(baseline, "credential"),
    }
    assert.equal(baseline.query("SELECT count(*) AS count FROM session_inbox").get()!.count, 0)
    assert.equal(
      baseline.query("SELECT count(*) AS count FROM session_v2 WHERE time_suspended IS NOT NULL").get()!.count,
      0,
    )
  } finally {
    source.close()
    baseline.close()
  }

  phase = "prepare-source"
  if (!(await exists(converted)))
    await copyFile(sourceSnapshot, converted, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
  const sourceCopy = open(converted)
  try {
    sourceCopy.exec("PRAGMA foreign_keys=ON")
    assert.deepEqual(
      [count(sourceCopy, "session"), count(sourceCopy, "message"), count(sourceCopy, "part")],
      [sourceCounts.sessions, sourceCounts.messages, sourceCounts.parts],
    )
    if (count(sourceCopy, "session_v2") > 0)
      sourceCopy.transaction(() => {
        sourceCopy.exec("DELETE FROM session_v2; DELETE FROM credential; DELETE FROM kv WHERE key='migration.v1-v2';")
      })()
    assert.equal(count(sourceCopy, "session_v2"), 0)
    assert.equal(count(sourceCopy, "session_message"), 0)
    assert.equal(count(sourceCopy, "credential"), 0)
  } finally {
    sourceCopy.close()
  }

  phase = "prepare-target"
  if (!(await exists(target)))
    await copyFile(baselinePath, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
  const candidate = open(target, true)
  try {
    assert.equal(count(candidate, "session_v2"), baselineCounts.sessions)
    assert.equal(count(candidate, "session_message"), baselineCounts.messages)
    assert.equal(count(candidate, "credential"), baselineCounts.credentials)
  } finally {
    candidate.close()
  }
  const report = {
    runDirectory: directory,
    sourceSnapshot,
    baseline: baselinePath,
    sourceCounts,
    baselineCounts,
    pendingCounts,
    converted,
    target,
    pendingTransfer: true,
  }
  await writeFile(prepareReport, JSON.stringify(report, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  })
  console.log(JSON.stringify(report))
}

function settled(rows: MessageRow[]) {
  return rows.filter((row) => {
    const data = JSON.parse(row.data) as { time?: { completed?: unknown }; status?: unknown }
    if (row.type === "assistant") return data.time?.completed !== undefined
    if (row.type === "shell") return data.status !== "running"
    if (row.type === "compaction") return data.status !== "running"
    return true
  })
}

function ordered(sessions: SessionPlan[], available: Set<string>) {
  const pending = new Map(sessions.map((session) => [session.id, session]))
  const result: SessionPlan[] = []
  while (pending.size > 0) {
    const ready = [...pending.values()]
      .filter((session) => !session.parent_id || available.has(session.parent_id))
      .sort((left, right) => left.id.localeCompare(right.id))
    assert(ready.length > 0, "New session hierarchy contains a missing parent or cycle")
    for (const session of ready) {
      result.push(session)
      available.add(session.id)
      pending.delete(session.id)
    }
  }
  return result
}

function compareProjection(source: Database, baseline: Database, ids: string[], previousNotices = 1) {
  const report = { sessions: ids.length, oldMessages: 0, settledMessages: 0, addedMessages: 0, oldNotices: 0, omittedUnsettled: 0 }
  for (const id of ids) {
    const sourceRows = source
      .query<MessageRow, [string]>(
        "SELECT id,session_id,type,seq,time_created,time_updated,data FROM session_message WHERE session_id=? ORDER BY seq",
      )
      .all(id)
    const nextRows = settled(sourceRows)
    const oldRows = baseline
      .query<MessageRow, [string]>(
        "SELECT id,session_id,type,seq,time_created,time_updated,data FROM session_message WHERE session_id=? ORDER BY seq",
      )
      .all(id)
    const next = new Map(nextRows.map((row) => [row.id, row]))
    const old = new Map(oldRows.map((row) => [row.id, row]))
    const shared = oldRows.filter((row) => next.has(row.id))
    const stale = oldRows.filter((row) => !next.has(row.id))
    const added = nextRows.filter((row) => !old.has(row.id))
    assert.equal(stale.length, previousNotices, `Unexpected V2-only message count in ${id}`)
    assert(stale.every((row) => row.type === "system"), `Unexpected V2-only message in ${id}`)
    for (const row of shared) {
      const current = next.get(row.id)!
      assert.equal(row.type, current.type)
      assert.equal(row.time_created, current.time_created)
      assert(equalData(row.data, current.data), `Existing message changed in ${id}`)
    }
    assert.deepEqual(
      oldRows.filter((row) => next.has(row.id)).map((row) => row.id),
      nextRows.filter((row) => old.has(row.id)).map((row) => row.id),
      `Existing message order changed in ${id}`,
    )
    report.oldMessages += oldRows.length
    report.settledMessages += nextRows.length
    report.addedMessages += added.length
    report.oldNotices += stale.length
    report.omittedUnsettled += sourceRows.length - nextRows.length
  }
  return report
}

async function waitForMigration(host: Awaited<ReturnType<typeof start>>, total: number) {
  let previous = -1
  while (true) {
    const status = await host.client.migration.v1.status({ signal: AbortSignal.timeout(300_000) })
    assert(status.status !== "error", "Native conversion failed; private maintenance log retained")
    if (status.status === "completed") return
    const numerator = status.status === "running" ? (status.progress.numerator ?? 0) : 0
    if (Math.floor(numerator / 100) !== Math.floor(previous / 100)) {
      console.log(JSON.stringify({ phase: "conversion", completed: numerator, total }))
      previous = numerator
    }
    await Bun.sleep(1000)
  }
}

function mergeExisting(source: Database, baseline: Database, targetDB: Database, ids: string[]) {
  const before = compareProjection(source, baseline, ids)
  const insert = targetDB.query(
    "INSERT INTO session_message (id,session_id,type,seq,time_created,time_updated,data) VALUES (?,?,?,?,?,?,?)",
  )
  const changed: string[] = []
  const alreadyCurrent: string[] = []
  targetDB.exec("PRAGMA foreign_keys=ON")
  targetDB.transaction(() => {
    for (const id of ids) {
      const snapshotRows = baseline
        .query<MessageRow, [string]>(
          "SELECT id,session_id,type,seq,time_created,time_updated,data FROM session_message WHERE session_id=? ORDER BY seq",
        )
        .all(id)
      const sourceRows = settled(
        source
          .query<MessageRow, [string]>(
            "SELECT id,session_id,type,seq,time_created,time_updated,data FROM session_message WHERE session_id=? ORDER BY seq",
          )
          .all(id),
      )
      const previousByID = new Map(snapshotRows.map((row) => [row.id, row]))
      const rows = sourceRows.map((row) => ({
        ...row,
        time_updated: previousByID.get(row.id)?.time_updated ?? row.time_updated,
      }))
      const current = targetDB
        .query<MessageRow, [string]>(
          "SELECT id,session_id,type,seq,time_created,time_updated,data FROM session_message WHERE session_id=? ORDER BY seq",
        )
        .all(id)
      const same =
        current.length === rows.length &&
        current.every(
          (row, index) =>
            row.id === rows[index].id &&
            row.type === rows[index].type &&
            row.seq === index + 1 &&
            row.time_created === rows[index].time_created &&
            row.time_updated === rows[index].time_updated &&
            equalData(row.data, rows[index].data),
        )
      if (same) {
        alreadyCurrent.push(id)
        continue
      }
      assert.equal(
        fingerprint(targetDB.query("SELECT * FROM session_v2 WHERE id=?").all(id)),
        fingerprint(baseline.query("SELECT * FROM session_v2 WHERE id=?").all(id)),
        `V2 session settings changed after its snapshot in ${id}`,
      )
      const settingsBefore = baseline.query("SELECT * FROM session_v2 WHERE id=?").get(id)!
      assert.equal(
        targetDB.query("SELECT count(*) AS count FROM blob_ref WHERE session_id=?").get(id)!.count,
        0,
        `Cannot rebuild messages with blob references in ${id}`,
      )
      const existing = targetDB
        .query<MessageRow, [string]>(
          "SELECT id,session_id,type,seq,time_created,time_updated,data FROM session_message WHERE session_id=? ORDER BY seq",
        )
        .all(id)
      assert.equal(fingerprint(existing), fingerprint(snapshotRows), `V2 transcript changed after its snapshot in ${id}`)
      for (const row of rows) {
        const conflict = targetDB.query<{ session_id: string }, [string]>(
          "SELECT session_id FROM session_message WHERE id=?",
        ).get(row.id)
        assert(!conflict || conflict.session_id === id, `Message ID belongs to another session: ${row.id}`)
      }
      assert(existing.every((row) => rows.some((next) => next.id === row.id) || row.type === "system"))
      targetDB.query("DELETE FROM session_message WHERE session_id=?").run(id)
      rows.forEach((row, index) =>
        insert.run(row.id, id, row.type, index + 1, row.time_created, row.time_updated, row.data),
      )
      const stats = source
        .query<
          {
            cost: number
            tokens_input: number
            tokens_output: number
            tokens_reasoning: number
            tokens_cache_read: number
            tokens_cache_write: number
            time_updated: number
          },
          [string]
        >(
          "SELECT cost,tokens_input,tokens_output,tokens_reasoning,tokens_cache_read,tokens_cache_write,time_updated FROM session_v2 WHERE id=?",
        )
        .get(id)
      assert(stats)
      targetDB
        .query(
          "UPDATE session_v2 SET cost=?,tokens_input=?,tokens_output=?,tokens_reasoning=?,tokens_cache_read=?,tokens_cache_write=?,time_updated=max(time_updated,?) WHERE id=?",
        )
        .run(
          stats.cost,
          stats.tokens_input,
          stats.tokens_output,
          stats.tokens_reasoning,
          stats.tokens_cache_read,
          stats.tokens_cache_write,
          stats.time_updated,
          id,
        )
      targetDB
        .query(
          "INSERT INTO event_sequence (aggregate_id,seq,owner_id) VALUES (?,?,NULL) ON CONFLICT(aggregate_id) DO UPDATE SET seq=max(seq,excluded.seq)",
        )
        .run(id, rows.length)
      const settingsAfter = targetDB.query("SELECT * FROM session_v2 WHERE id=?").get(id)!
      const refreshed = new Set([
        "cost",
        "tokens_input",
        "tokens_output",
        "tokens_reasoning",
        "tokens_cache_read",
        "tokens_cache_write",
        "time_updated",
      ])
      assert.equal(
        canonical(Object.fromEntries(Object.entries(settingsBefore).filter(([key]) => !refreshed.has(key)))),
        canonical(Object.fromEntries(Object.entries(settingsAfter).filter(([key]) => !refreshed.has(key)))),
        `V2 session settings changed during refresh in ${id}`,
      )
      changed.push(id)
    }
  })()
  const merged = compareProjection(source, targetDB, ids, 0)
  assert.equal(merged.addedMessages, 0)
  assert.equal(merged.oldNotices, 0)
  return { ...before, changed: changed.length, alreadyCurrent: alreadyCurrent.length }
}

async function transfer() {
  assert(await exists(converted), "Run --prepare first")
  assert(await exists(target), "Run --prepare first")
  const baseline = open(baselinePath, true)
  const sourceSnapshotDB = open(sourceSnapshot, true)
  const candidate = open(target)
  let sourceHost: Awaited<ReturnType<typeof start>> | undefined
  let targetHost: Awaited<ReturnType<typeof start>> | undefined
  let importedMessages = 0
  let importedSessionCount = 0
  let mergedSessionCount = 0
  try {
    assert.equal(candidate.query("PRAGMA foreign_key_check").all().length, 0)
    const targetIDs = new Set(baseline.query<{ id: string }, []>("SELECT id FROM session_v2").all().map((row) => row.id))
    sourceSnapshotDB.exec(`ATTACH DATABASE 'file:${baselinePath}?immutable=1' AS target`)
    const legacy = sourceSnapshotDB
      .query<SessionPlan, []>(
        "SELECT s.id,s.parent_id FROM session s LEFT JOIN target.session_v2 d ON d.id=s.id WHERE d.id IS NULL",
      )
      .all()
    const changed = sourceSnapshotDB
      .query<SessionPlan, []>(
        "SELECT s.id,s.parent_id FROM session s JOIN target.session_v2 d ON d.id=s.id WHERE s.time_updated>d.time_updated ORDER BY s.id",
      )
      .all()
    assert(legacy.length + changed.length > 0, "No missing or continued V1 sessions to import")
    importedSessionCount = legacy.length
    mergedSessionCount = changed.length
    const changedIDs = changed.map((session) => session.id)
    const plan = ordered(legacy, new Set(targetIDs))
    assert.equal(plan.length, legacy.length)
    assert(legacy.every((session) => !changedIDs.includes(session.id)))

    phase = "native-conversion"
    sourceHost = await start(converted)
    assert(sourceHost)
    await waitForMigration(sourceHost, count(sourceSnapshotDB, "session"))
    const source = open(converted)
    try {
      assert.equal(count(source, "session_v2"), count(sourceSnapshotDB, "session"))
      const projection = compareProjection(source, baseline, changedIDs)
      assert.equal(projection.sessions, changed.length)
      assert.equal(projection.oldNotices, changed.length)
      for (const id of changedIDs)
        assert.equal(
          baseline.query("SELECT count(*) AS count FROM blob_ref WHERE session_id=?").get(id)!.count,
          0,
          `Cannot rebuild messages with blob references in ${id}`,
        )

      const targetMessageIDs = new Set(
        baseline.query<{ id: string }, []>("SELECT id FROM session_message").all().map((row) => row.id),
      )
      for (const session of legacy) {
        const messages = settled(
          source
            .query<MessageRow, [string]>(
              "SELECT id,session_id,type,seq,time_created,time_updated,data FROM session_message WHERE session_id=? ORDER BY seq",
            )
            .all(session.id),
        )
        assert(messages.every((message) => !targetMessageIDs.has(message.id)), "New message ID conflicts with V2")
        for (const message of messages) targetMessageIDs.add(message.id)
      }

      phase = "session-transfer"
      targetHost = await start(target)
      assert(targetHost)
      let importedSessions = 0
      for (const session of plan) {
        const data = await sourceHost.client.session.export(
          { sessionID: session.id },
          { signal: AbortSignal.timeout(300_000) },
        )
        assert.equal(data.info.id, session.id)
        assert.equal(data.info.parentID ?? null, session.parent_id)
        const directory = source.query<{ directory: string }, [string]>(
          "SELECT directory FROM session_v2 WHERE id=?",
        ).get(session.id)!.directory
        assert.equal(data.info.location.directory, directory)
        const existing = candidate
          .query<{ id: string }, [string]>("SELECT id FROM session_v2 WHERE id=?")
          .get(session.id)
        if (!existing) {
          const imported = await targetHost.client.session.import(
            { ...data, location: data.info.location },
            { signal: AbortSignal.timeout(300_000) },
          )
          assert.equal(imported.id, session.id)
          importedSessions++
        }
        phase = `verify-session:${session.id}`
        const saved = await targetHost.client.session.export(
          { sessionID: session.id },
          { signal: AbortSignal.timeout(300_000) },
        )
        assert(isDeepStrictEqual(saved.messages, data.messages), "Imported transcript differs")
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
        importedMessages += data.messages.length
        if ((importedSessions + 1) % 100 === 0)
          console.log(JSON.stringify({ phase: "session-transfer", completed: importedSessions + 1, total: plan.length }))
      }
    } finally {
      source.close()
    }
  } finally {
    await targetHost?.stop()
    await sourceHost?.stop()
    sourceSnapshotDB.close()
    baseline.close()
    candidate.close()
  }

  phase = "merge-continued-sessions"
  const source = open(converted)
  const baselineForMerge = open(baselinePath, true)
  const candidateForMerge = open(target)
  let merge: ReturnType<typeof mergeExisting>
  try {
    const updatedIDs = changedIDsForMerge(sourceSnapshot, baselinePath)
    merge = mergeExisting(source, baselineForMerge, candidateForMerge, updatedIDs)
    assert.equal(candidateForMerge.query("PRAGMA foreign_key_check").all().length, 0)
    baselineForMerge.exec(`ATTACH DATABASE '${target}' AS candidate`)
    const marks = updatedIDs.map(() => "?").join(",")
    assert.equal(
      baselineForMerge
        .query<{ count: number }, string[]>(
          `SELECT count(*) AS count FROM (SELECT * FROM session_v2 WHERE id NOT IN (${marks}) EXCEPT SELECT c.* FROM candidate.session_v2 c JOIN session_v2 b ON b.id=c.id WHERE c.id NOT IN (${marks}))`,
        )
        .get(...updatedIDs, ...updatedIDs)!.count,
      0,
      "An existing unrelated session changed",
    )
    assert.equal(
      baselineForMerge
        .query<{ count: number }, string[]>(
          `SELECT count(*) AS count FROM (SELECT c.* FROM candidate.session_v2 c JOIN session_v2 b ON b.id=c.id WHERE c.id NOT IN (${marks}) EXCEPT SELECT * FROM session_v2 WHERE id NOT IN (${marks}))`,
        )
        .get(...updatedIDs, ...updatedIDs)!.count,
      0,
      "An unexpected existing session was added",
    )
    assert.equal(count(candidateForMerge, "session_v2") - count(baselineForMerge, "session_v2"), importedSessionCount)
    assert.equal(
      baselineForMerge
        .query<{ count: number }, string[]>(
          `SELECT count(*) AS count FROM (SELECT * FROM session_message WHERE session_id NOT IN (${marks}) EXCEPT SELECT c.* FROM candidate.session_message c JOIN session_v2 b ON b.id=c.session_id WHERE c.session_id NOT IN (${marks}))`,
        )
        .get(...updatedIDs, ...updatedIDs)!.count,
      0,
      "An existing unrelated transcript changed",
    )
    assert.equal(
      baselineForMerge
        .query<{ count: number }, string[]>(
          `SELECT count(*) AS count FROM (SELECT c.* FROM candidate.session_message c JOIN session_v2 b ON b.id=c.session_id WHERE c.session_id NOT IN (${marks}) EXCEPT SELECT * FROM session_message WHERE session_id NOT IN (${marks}))`,
        )
        .get(...updatedIDs, ...updatedIDs)!.count,
      0,
      "An unexpected existing transcript row was added",
    )
    assert.equal(
      candidateForMerge.query("SELECT count(*) AS count FROM session_v2 WHERE parent_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM session_v2 parent WHERE parent.id=session_v2.parent_id)").get()!.count,
      0,
    )
    assert.equal(candidateForMerge.query("SELECT count(*) AS count FROM session_inbox").get()!.count, 0)
    assert.equal(
      candidateForMerge.query("SELECT count(*) AS count FROM session_v2 WHERE time_suspended IS NOT NULL").get()!.count,
      0,
    )
    assert.equal(
      fingerprint(
        baselineForMerge.query("SELECT * FROM credential ORDER BY rowid").all(),
      ),
      fingerprint(candidateForMerge.query("SELECT * FROM credential ORDER BY rowid").all()),
      "Credentials changed",
    )
  } finally {
    source.close()
    baselineForMerge.close()
    candidateForMerge.close()
  }
  const finalDB = open(target, true)
  let result: Record<string, unknown>
  try {
    checked(finalDB)
    result = {
      sourceSnapshot,
      baseline: baselinePath,
      target,
      importedSessions: importedSessionCount,
      importedMessages,
      mergedSessions: mergedSessionCount,
      mergedMessages: merge!.settledMessages,
      addedMessages: merge!.addedMessages,
      netMessagesAdded: merge!.settledMessages - merge!.oldMessages,
      replacedMigrationNotices: merge!.oldNotices,
      omittedUnsettledAssistants: merge!.omittedUnsettled,
      credentials: count(finalDB, "credential"),
      sessions: count(finalDB, "session_v2"),
      messages: count(finalDB, "session_message"),
      foreignKeys: finalDB.query("PRAGMA foreign_key_check").all().length,
      quickCheck: Object.values(finalDB.query("PRAGMA quick_check").get()!)[0],
      existingRowsVerified: true,
      pendingActivation: true,
      previous,
      live,
    }
  } finally {
    finalDB.close()
  }
  await writeFile(transferReport, JSON.stringify(result, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  })
  console.log(JSON.stringify(result))
}

function changedIDsForMerge(sourceSnapshot: string, baselinePath: string) {
  const db = open(sourceSnapshot, true)
  try {
    db.exec(`ATTACH DATABASE 'file:${baselinePath}?immutable=1' AS target`)
    return db
      .query<SessionPlan, []>(
        "SELECT s.id,s.parent_id FROM session s JOIN target.session_v2 d ON d.id=s.id WHERE s.time_updated>d.time_updated ORDER BY s.id",
      )
      .all()
      .map((session) => session.id)
  } finally {
    db.close()
  }
}

async function finalize() {
  assert(await exists(target), "Import candidate is missing")
  assert(await exists(transferReport), "Run --transfer first")
  assert(!(await exists(finalizeReport)), "Finalization report already exists")
  const transferred = await Bun.file(transferReport).json()
  assert.equal(transferred.target, target)
  const planDB = open(sourceSnapshot, true)
  const source = open(converted, true)
  const baseline = open(baselinePath, true)
  const candidate = new Database(target, { readonly: true })
  try {
    planDB.exec(`ATTACH DATABASE 'file:${baselinePath}?immutable=1' AS target`)
    const fresh = planDB
      .query<SessionPlan, []>(
        "SELECT s.id,s.parent_id FROM session s LEFT JOIN target.session_v2 d ON d.id=s.id WHERE d.id IS NULL ORDER BY s.id",
      )
      .all()
    const freshIDs = new Set(fresh.map((session) => session.id))
    const baselineIDs = new Set(baseline.query<{ id: string }, []>("SELECT id FROM session_v2").all().map((row) => row.id))
    assert.equal(fresh.length, transferred.importedSessions)
    assert(fresh.every((session) => candidate.query("SELECT 1 FROM session_v2 WHERE id=?").get(session.id)))
    assert(
      fresh.every((session) => !session.parent_id || freshIDs.has(session.parent_id) || baselineIDs.has(session.parent_id)),
      "Imported session parent is missing",
    )

    let importedMessages = 0
    for (const session of fresh) {
      const rows = settled(
        source
          .query<MessageRow, [string]>(
            "SELECT id,session_id,type,seq,time_created,time_updated,data FROM session_message WHERE session_id=? ORDER BY seq",
          )
          .all(session.id),
      )
      const saved = candidate
        .query<MessageRow, [string]>(
          "SELECT id,session_id,type,seq,time_created,time_updated,data FROM session_message WHERE session_id=? ORDER BY seq",
        )
        .all(session.id)
      assert.equal(saved.length, rows.length)
      for (const [index, row] of rows.entries()) {
        assert.equal(saved[index].id, row.id)
        assert.equal(saved[index].type, row.type)
        assert.equal(saved[index].seq, index + 1)
        assert.equal(saved[index].time_created, row.time_created)
        assert(equalData(saved[index].data, row.data))
      }
      importedMessages += rows.length
    }

    const updatedIDs = changedIDsForMerge(sourceSnapshot, baselinePath)
    assert.equal(updatedIDs.length, transferred.mergedSessions)
    const projection = compareProjection(source, baseline, updatedIDs)
    assert.equal(projection.oldNotices, updatedIDs.length)
    const merged = compareProjection(source, candidate, updatedIDs, 0)
    assert.equal(merged.oldNotices, 0)
    assert.equal(merged.addedMessages, 0)
    for (const id of updatedIDs) {
      const previous = new Map(
        baseline
          .query<MessageRow, [string]>(
            "SELECT id,session_id,type,seq,time_created,time_updated,data FROM session_message WHERE session_id=?",
          )
          .all(id)
          .map((row) => [row.id, row.time_updated]),
      )
      const rows = settled(
        source
          .query<MessageRow, [string]>(
            "SELECT id,session_id,type,seq,time_created,time_updated,data FROM session_message WHERE session_id=? ORDER BY seq",
          )
          .all(id),
      )
      const saved = candidate
        .query<MessageRow, [string]>(
          "SELECT id,session_id,type,seq,time_created,time_updated,data FROM session_message WHERE session_id=? ORDER BY seq",
        )
        .all(id)
      assert.equal(saved.length, rows.length)
      for (const [index, row] of rows.entries()) {
        assert.equal(saved[index].seq, index + 1)
        assert.equal(saved[index].time_updated, previous.get(row.id) ?? row.time_updated)
      }
    }

    baseline.exec(`ATTACH DATABASE 'file:${target}?mode=ro' AS candidate`)
    const marks = updatedIDs.map(() => "?").join(",")
    assert.equal(Object.values(candidate.query("PRAGMA quick_check").get()!)[0], "ok")
    for (const table of ["session_v2", "session_message"] as const) {
      const column = table === "session_v2" ? "id" : "session_id"
      assert.equal(
        baseline
          .query<{ count: number }, string[]>(
            `SELECT count(*) AS count FROM (SELECT * FROM main."${table}" WHERE "${column}" NOT IN (${marks}) EXCEPT SELECT c.* FROM candidate."${table}" c JOIN main.session_v2 b ON b.id=${table === "session_v2" ? `c.id` : `c.session_id`} WHERE c."${column}" NOT IN (${marks}))`,
          )
          .get(...updatedIDs, ...updatedIDs)!.count,
        0,
        `Existing ${table} rows changed outside the ${updatedIDs.length} refreshed sessions`,
      )
      assert.equal(
        baseline
          .query<{ count: number }, string[]>(
            `SELECT count(*) AS count FROM (SELECT c.* FROM candidate."${table}" c JOIN main.session_v2 b ON b.id=${table === "session_v2" ? `c.id` : `c.session_id`} WHERE c."${column}" NOT IN (${marks}) EXCEPT SELECT * FROM main."${table}" WHERE "${column}" NOT IN (${marks}))`,
          )
          .get(...updatedIDs, ...updatedIDs)!.count,
        0,
        `Unexpected existing ${table} rows were added`,
      )
    }

    assert.equal(count(candidate, "session_v2"), count(baseline, "session_v2") + fresh.length)
    assert.equal(
      count(candidate, "session_message"),
      count(baseline, "session_message") + importedMessages + projection.settledMessages - projection.oldMessages,
    )
    assert.equal(
      fingerprint(baseline.query("SELECT * FROM credential ORDER BY rowid").all()),
      fingerprint(candidate.query("SELECT * FROM credential ORDER BY rowid").all()),
    )
    assert.equal(candidate.query("PRAGMA foreign_key_check").all().length, 0)
    assert.equal(candidate.query("SELECT count(*) AS count FROM session_inbox").get()!.count, 0)
    assert.equal(
      candidate.query("SELECT count(*) AS count FROM session_v2 WHERE time_suspended IS NOT NULL").get()!.count,
      0,
    )
    assert.equal(
      candidate.query("SELECT count(*) AS count FROM session_v2 child WHERE child.parent_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM session_v2 parent WHERE parent.id=child.parent_id)").get()!.count,
      0,
    )
    const result = {
      sourceSnapshot,
      baseline: baselinePath,
      target,
      importedSessions: fresh.length,
      importedMessages,
      mergedSessions: updatedIDs.length,
      mergedMessages: projection.settledMessages,
      addedMessages: projection.addedMessages,
      netMessagesAdded: projection.settledMessages - projection.oldMessages,
      replacedMigrationNotices: projection.oldNotices,
      omittedUnsettledAssistants: projection.omittedUnsettled,
      credentials: count(candidate, "credential"),
      sessions: count(candidate, "session_v2"),
      messages: count(candidate, "session_message"),
      foreignKeys: 0,
      quickCheck: "ok",
      existingRowsVerified: true,
      transferReport,
      pendingActivation: true,
      previous,
      live,
    }
    assert.equal(result.sessions, transferred.sessions)
    assert.equal(result.messages, transferred.messages)
    await writeFile(finalizeReport, JSON.stringify(result, null, 2) + "\n", { flag: "wx", mode: 0o600 })
    console.log(JSON.stringify(result))
  } finally {
    planDB.close()
    source.close()
    baseline.close()
    candidate.close()
  }
}

async function owners() {
  const result = Bun.spawnSync(["lsof", "-t", live], { stdout: "pipe", stderr: "pipe" })
  assert(
    result.exitCode === 1 && result.stdout.length === 0 && result.stderr.length === 0,
    "OpenCode2 processes still have the V2 database open; close all clients before continuing",
  )
}

async function activate() {
  const report = await Bun.file(transferReport).json()
  assert(await exists(finalizeReport), "Run --finalize before activation")
  const finalized = await Bun.file(finalizeReport).json()
  assert.equal(report.target, target)
  assert.equal(report.pendingActivation, true)
  assert.equal(finalized.target, target)
  assert.equal(finalized.pendingActivation, true)
  assert.equal(finalized.quickCheck, "ok")
  assert.equal(finalized.sessions, report.sessions)
  assert.equal(finalized.messages, report.messages)
  assert(!(await exists(previous)), "Activation backup already exists")
  assert(!(await exists(incoming)), "Incoming database already exists")
  assert(!(await exists(lock)), "Another migration is in progress")
  await owners()

  await writeFile(lock, "History activation in progress. Do not start opencode2.\n", { flag: "wx", mode: 0o600 })
  let replacementStarted = false
  try {
    await owners()
    const baseline = open(baselinePath, true)
    const current = open(live)
    try {
      phase = "activation-check-baseline"
      checked(baseline)
      phase = "activation-check-live"
      checked(current)
      const tables = baseline
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all()
      assert.deepEqual(
        current
          .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
          .all(),
        tables,
      )
      for (const table of tables) {
        assert(/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(table.name))
        phase = `activation-compare:${table.name}`
        const cursorColumn = "__history_migration_rowid"
        assert.equal(
          baseline.query<{ name: string }, []>(`PRAGMA table_info("${table.name}")`).all().some((column) => column.name === cursorColumn),
          false,
          `Unexpected reserved column in ${table.name}`,
        )
        const first = `SELECT rowid AS "${cursorColumn}", * FROM "${table.name}" ORDER BY rowid LIMIT 128`
        const next = `SELECT rowid AS "${cursorColumn}", * FROM "${table.name}" WHERE rowid>? ORDER BY rowid LIMIT 128`
        const currentFirst = current.query<Record<string, unknown>, []>(first)
        const baselineFirst = baseline.query<Record<string, unknown>, []>(first)
        const currentNext = current.query<Record<string, unknown>, [number]>(next)
        const baselineNext = baseline.query<Record<string, unknown>, [number]>(next)
        let cursor: number | undefined
        while (true) {
          const currentRows = cursor === undefined ? currentFirst.all() : currentNext.all(cursor)
          const baselineRows = cursor === undefined ? baselineFirst.all() : baselineNext.all(cursor)
          assert.equal(
            fingerprint(currentRows),
            fingerprint(baselineRows),
            `Live V2 changed since the snapshot in ${table.name}; refusing replacement`,
          )
          if (currentRows.length < 128) break
          const rowid = currentRows.at(-1)![cursorColumn]
          assert(typeof rowid === "number")
          cursor = rowid
        }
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
    await owners()
    await rename(live, previous)
    replacementStarted = true
    await rename(incoming, live)
    phase = "activation-verify"
    const db = open(live, true)
    try {
      checked(db)
      assert.equal(count(db, "session_v2"), report.sessions)
      assert.equal(count(db, "session_message"), report.messages)
      assert.equal(count(db, "credential"), report.credentials)
    } finally {
      db.close()
    }
    const result = { ...report, quickCheck: "ok", pendingActivation: false, activated: new Date().toISOString(), previous, live }
    await writeFile(activationReport, JSON.stringify(result, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    })
    await unlink(lock)
    console.log(JSON.stringify(result))
  } catch (error) {
    if (!replacementStarted) await unlink(lock)
    throw error
  }
}

if (import.meta.main) {
  const usage = [
    "Usage:",
    "  bun history-incremental.ts --prepare",
    "  bun history-incremental.ts --transfer <run-directory>",
    "  bun history-incremental.ts --finalize <run-directory>",
    "  bun history-incremental.ts --activate <run-directory>",
    "",
    "--prepare creates consistent snapshots and prints the run directory. Activation requires the V2 database to be closed.",
  ].join("\n")
  if (action === "--help" || !action) {
    console.log(usage)
    process.exit(0)
  }
  try {
    assert(["--prepare", "--transfer", "--finalize", "--activate"].includes(action ?? ""), usage)
    if (action !== "--prepare") assert(runDirectory || refresh, "Pass the run directory printed by --prepare")
    if (action === "--prepare") await prepare()
    if (action === "--transfer") await transfer()
    if (action === "--finalize") await finalize()
    if (action === "--activate") await activate()
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    console.error(`Incremental history operation failed at ${phase}: ${detail}; no automatic cleanup or rollback was attempted.`)
    process.exitCode = 1
  }
}
