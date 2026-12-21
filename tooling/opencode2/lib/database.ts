import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { open } from "node:fs/promises"
import { isDeepStrictEqual } from "node:util"

export function databaseFingerprint(file: string) {
  const db = new Database(file, { readonly: true })
  try {
    db.exec("BEGIN")
    const tables = db
      .query<
        { name: string; without_rowid: number },
        []
      >(`SELECT name, EXISTS (
        SELECT 1 FROM pragma_table_list WHERE pragma_table_list.name = sqlite_master.name AND wr = 1
      ) AS without_rowid FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
      .all()
    const result: Record<string, { rows: number; sha256: string }> = {}
    for (const table of tables) {
      assert(/^[A-Za-z_][A-Za-z_0-9]*$/.test(table.name), "Unexpected table name")
      const order = table.without_rowid
        ? db
            .query<{ name: string; pk: number }, []>(`PRAGMA table_info("${table.name}")`)
            .all()
            .filter((column) => column.pk > 0)
            .sort((a, b) => a.pk - b.pk)
            .map((column) => `"${column.name.replaceAll('"', '""')}"`)
            .join(", ")
        : "rowid"
      assert(order, "WITHOUT ROWID table has no primary key")
      const hash = new Bun.CryptoHasher("sha256")
      let rows = 0
      for (const row of db.query(`SELECT * FROM "${table.name}" ORDER BY ${order}`).iterate()) {
        hash.update(JSON.stringify(row) + "\n")
        rows++
      }
      result[table.name] = { rows, sha256: hash.digest("hex") }
    }
    const schema = db
      .query("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name")
      .all()
    result.$schema = {
      rows: schema.length,
      sha256: new Bun.CryptoHasher("sha256").update(JSON.stringify(schema)).digest("hex"),
    }
    db.exec("ROLLBACK")
    return result
  } finally {
    db.close()
  }
}

export function restoreSweep(beforeFile: string, afterFile: string, started: number, stopped: number) {
  const before = new Database(beforeFile, { readonly: true })
  const after = new Database(afterFile)
  try {
    return after.transaction(() => {
      const original = before.query<Record<string, unknown>, []>("SELECT * FROM project ORDER BY id").all()
      const candidate = after.query<Record<string, unknown>, []>("SELECT * FROM project ORDER BY id").all()
      assert.equal(candidate.length, original.length, "Maintenance changed the project set")
      const changed = original.flatMap((row, index) => {
        const next = candidate[index]!
        if (isDeepStrictEqual(row, next)) return []
        assert(
          typeof row.id === "string" &&
            row.id !== "global" &&
            row.time_archived === null &&
            typeof next.time_archived === "number" &&
            next.time_archived >= started &&
            next.time_archived <= stopped &&
            isDeepStrictEqual({ ...next, time_archived: null }, row),
          "Unexpected maintenance project change",
        )
        return [row.id]
      })
      const update = after.query("UPDATE project SET time_archived=NULL WHERE id=?")
      for (const id of changed) update.run(id)
      return changed.length
    })()
  } finally {
    before.close()
    after.close()
  }
}

export function assertIdle(file: string) {
  const db = new Database(file, { readonly: true })
  try {
    assert.equal(
      db
        .query<
          { count: number },
          []
        >("SELECT count(*) AS count FROM session_v2 WHERE time_suspended IS NOT NULL OR time_compacting IS NOT NULL")
        .get()!.count,
      0,
      "Sessions are executing",
    )
    for (const table of ["session_inbox", "session_pending"]) {
      if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue
      assert.equal(
        db.query<{ count: number }, []>(`SELECT count(*) AS count FROM ${table}`).get()!.count,
        0,
        "Pending work must not be discarded",
      )
    }
  } finally {
    db.close()
  }
}

export function assertClosed(file: string) {
  const result = Bun.spawnSync(["/usr/sbin/lsof", "-t", file], { stdout: "pipe", stderr: "pipe" })
  assert(
    result.exitCode === 1 && result.stdout.length === 0 && result.stderr.length === 0,
    "Database still open or owners cannot be verified",
  )
}

export function checkpoint(file: string) {
  const db = new Database(file)
  try {
    assert.equal(Object.values(db.query("PRAGMA wal_checkpoint(TRUNCATE)").get()!)[0], 0, "Database checkpoint busy")
    assert.equal(Object.values(db.query("PRAGMA journal_mode=DELETE").get()!)[0], "delete")
  } finally {
    db.close()
  }
}

export async function backup(from: string, to: string) {
  const reserve = await open(to, "wx", 0o600)
  await reserve.close()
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
  await Promise.all([new Response(child.stdout).arrayBuffer(), new Response(child.stderr).arrayBuffer()])
  assert.equal(await child.exited, 0, "SQLite backup failed; incomplete destination retained")
  checkpoint(to)
}
