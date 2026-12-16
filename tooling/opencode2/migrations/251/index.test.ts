import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { copyFile, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { databaseFingerprint } from "../../lib/database"
import { applyOnlineMigrations } from "../../lib/rolling"
import { fingerprint } from "../../lib/schema"
import { migration, migrations, verifyMigration } from "./index"

const baseline = `
CREATE TABLE migration (id TEXT PRIMARY KEY,time_completed INTEGER NOT NULL);
INSERT INTO migration VALUES ('old',1),('20261026223005_schedule',2),('20261120004954_machine-key',3);
CREATE TABLE project (id TEXT PRIMARY KEY);
CREATE TABLE session_v2 (id TEXT PRIMARY KEY,parent_id TEXT,time_updated INTEGER NOT NULL);
CREATE TABLE session_message (id TEXT PRIMARY KEY,session_id TEXT NOT NULL,type TEXT NOT NULL,seq INTEGER NOT NULL,time_created INTEGER NOT NULL,time_updated INTEGER NOT NULL,data TEXT NOT NULL);
INSERT INTO session_message VALUES ('message','session','assistant',1,1,1,'{}');
CREATE TABLE session_inbox (id TEXT PRIMARY KEY,session_id TEXT NOT NULL,type TEXT NOT NULL,delivery TEXT NOT NULL,seq INTEGER NOT NULL,payload TEXT NOT NULL,time_created INTEGER NOT NULL);
INSERT INTO session_inbox VALUES ('inbox','session','prompt','queue',1,'{"text":"kept"}',1);
CREATE TABLE kv (key TEXT PRIMARY KEY,value TEXT NOT NULL,time_created INTEGER NOT NULL,time_updated INTEGER NOT NULL);
INSERT INTO kv VALUES ('kept','{"keep":true}',1,1),('artifact:item:art_1','{"projectID":"project","directory":"/tmp/project","info":{"id":"art_1","sessionID":"session","provider":"local","title":"Title","entry":"index.html","url":"http://local","time":{"created":10,"updated":20}}}',1,1);
`

function execute(file: string, sql: string) {
  const db = new Database(file)
  try {
    db.exec(sql)
  } finally {
    db.close()
  }
}

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), "opencode-upgrade-251-test-"))
  const before = path.join(directory, "before.db")
  const after = path.join(directory, "after.db")
  execute(before, baseline)
  await copyFile(before, after)
  for (const entry of migrations) {
    const statementSql = Array.isArray(entry.sql) ? entry.sql : [entry.sql]
    for (const statement of statementSql) execute(after, statement)
    execute(after, `INSERT INTO migration VALUES ('${entry.id}',${10 + migrations.indexOf(entry)})`)
  }
  return {
    directory,
    before,
    after,
    beforeFingerprint: databaseFingerprint(before),
    cleanup: () => rm(directory, { recursive: true, force: true }),
  }
}

test("the candidate pins the eleven 2.5.1 migrations in order", async () => {
  const input = await fixture()
  try {
    // Pins the rebased local branch used to build the candidate release.
    expect(migration.upstream).toBe("711913a7e5b04a64128102b56c240310067df402")
    expect(migrations.map((entry) => entry.id)).toEqual([
      "20261123115523_space",
      "20261125001949_artifact",
      "20261125002931_artifact-provider",
      "20261130201611_blob_catalog",
      "20261201211559_inbox_wake_on_restart",
      "20261202041631_blob_hash",
      "20261202051500_blob_hash_cleanup",
      "20261203211648_session_parent_time_updated",
      "20261206024613_codemode_repl",
      "20261206082423_codemode_repl_metadata",
      "20261209143635_add_env_secret",
    ])
    expect(verifyMigration(input.before, input.after)).toBe(11)
    const db = new Database(input.after, { readonly: true })
    try {
      expect(db.query<{ count: number }, []>("SELECT count(*) AS count FROM artifact").get()!.count).toBe(1)
    } finally {
      db.close()
    }
    expect(databaseFingerprint(input.before)).toEqual(input.beforeFingerprint)
  } finally {
    await input.cleanup()
  }
})

test.each([
  ["missing schema", "DROP TABLE env_secret"],
  ["missing index", "DROP INDEX space_revision_idx"],
  ["wrong artifact", "DELETE FROM artifact"],
  ["wrong kv", "UPDATE kv SET value='{\"keep\":false}' WHERE key='kept'"],
  ["wake marker", "UPDATE session_inbox SET wake_on_restart=1"],
  ["journal row", "DELETE FROM migration WHERE id='20261209143635_add_env_secret'"],
  ["old timestamp", "UPDATE migration SET time_completed=9 WHERE id='old'"],
  ["old message", "UPDATE session_message SET data='{\"changed\":true}'"],
])("verification rejects %s", async (_name, sql) => {
  const input = await fixture()
  try {
    execute(input.after, sql)
    expect(() => verifyMigration(input.before, input.after)).toThrow()
  } finally {
    await input.cleanup()
  }
})

test("the baseline guard rejects an already migrated database", async () => {
  const input = await fixture()
  try {
    for (const [file, passes] of [
      [input.before, true],
      [input.after, false],
    ] as const) {
      const db = new Database(file, { readonly: true })
      try {
        if (passes) expect(() => migration.assertBaseline!(db)).not.toThrow()
        else expect(() => migration.assertBaseline!(db)).toThrow()
      } finally {
        db.close()
      }
    }
  } finally {
    await input.cleanup()
  }
})

test("online SQL descriptors reproduce the verified candidate schema", async () => {
  const input = await fixture()
  try {
    const online = path.join(input.directory, "online.db")
    await copyFile(input.before, online)
    expect(await applyOnlineMigrations(online, migrations)).toBe(11)
    expect(verifyMigration(input.before, online)).toBe(11)
    expect(fingerprint(online)).toBe(fingerprint(input.after))
    const db = new Database(online, { readonly: true })
    try {
      expect(db.query<{ time_completed: number }, []>("SELECT time_completed FROM migration WHERE id='old'").get()!.time_completed).toBe(1)
      expect(db.query<{ id: string }, []>("SELECT id FROM migration WHERE id >= '20261123115523_space' AND id GLOB '2026*' ORDER BY id").all().map((row) => row.id)).toEqual(migrations.map((entry) => entry.id))
    } finally {
      db.close()
    }
  } finally {
    await input.cleanup()
  }
})
