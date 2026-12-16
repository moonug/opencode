import { afterEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { migration } from "../migrations/251"
import {
  appliedMigrationIds,
  applyOnlineMigrations,
  assertCompatibleConfig,
  assertRollingPreflight,
} from "./rolling"

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

async function directory() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "rolling-")))
  directories.push(root)
  return root
}

function execute(file: string, sql: string) {
  const db = new Database(file)
  try {
    db.exec(sql)
  } finally {
    db.close()
  }
}

async function baseline() {
  const root = await directory()
  const file = path.join(root, "live.db")
  execute(
    file,
    `
      CREATE TABLE migration (id TEXT PRIMARY KEY,time_completed INTEGER NOT NULL);
      INSERT INTO migration VALUES ('old',1),('20261026223005_schedule',2),('20261120004954_machine-key',3);
      CREATE TABLE kv (key TEXT PRIMARY KEY,value TEXT NOT NULL,time_created INTEGER NOT NULL,time_updated INTEGER NOT NULL);
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY,parent_id TEXT,time_updated INTEGER NOT NULL);
      CREATE TABLE session_message (id TEXT PRIMARY KEY,session_id TEXT NOT NULL,type TEXT NOT NULL,seq INTEGER NOT NULL,time_created INTEGER NOT NULL,time_updated INTEGER NOT NULL,data TEXT NOT NULL);
      CREATE TABLE session_inbox (id TEXT PRIMARY KEY,session_id TEXT NOT NULL,type TEXT NOT NULL,delivery TEXT NOT NULL,seq INTEGER NOT NULL,payload TEXT NOT NULL,time_created INTEGER NOT NULL);
    `,
  )
  return { root, file }
}

test("online migrations commit each migration once and resume from the missing one", async () => {
  const input = await baseline()
  const first = [
    { id: "m1", sql: ["ALTER TABLE kv ADD COLUMN extra TEXT"] },
    { id: "m2", sql: ["CREATE TABLE broken ("] },
  ]
  await expect(applyOnlineMigrations(input.file, first)).rejects.toThrow()
  expect(appliedMigrationIds(input.file, first)).toEqual(["m1"])
  await expect(
    applyOnlineMigrations(input.file, [
      { id: "m1", sql: ["ALTER TABLE kv ADD COLUMN extra TEXT"] },
      { id: "m2", sql: ["CREATE TABLE later (id TEXT PRIMARY KEY)"] },
    ]),
  ).resolves.toBe(1)
  expect(
    appliedMigrationIds(input.file, [
      { id: "m1", sql: "" },
      { id: "m2", sql: "" },
    ]),
  ).toEqual(["m1", "m2"])
  const db = new Database(input.file, { readonly: true })
  try {
    expect(db.query<{ time_completed: number }, []>("SELECT time_completed FROM migration WHERE id='old'").get()!.time_completed).toBe(1)
    expect(db.query("SELECT 1 FROM sqlite_master WHERE name='later'").get()).toBeTruthy()
  } finally {
    db.close()
  }
})

test("online migrations retry SQLITE_BUSY and preserve WAL mode", async () => {
  const input = await baseline()
  const holder = new Database(input.file)
  try {
    holder.exec("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE")
    const pending = [
      { id: "m1", sql: ["ALTER TABLE kv ADD COLUMN extra TEXT"] },
    ]
    const applying = applyOnlineMigrations(input.file, pending, { busyTimeoutMs: 0, delayMs: 5, retries: 200 })
    await Bun.sleep(30)
    holder.exec("COMMIT")
    await expect(applying).resolves.toBe(1)
    expect(appliedMigrationIds(input.file, pending)).toEqual(["m1"])
    expect(holder.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()!.journal_mode).toBe("wal")
  } finally {
    holder.close()
  }
})

test("old connections keep writing through an online migration with new columns", async () => {
  const input = await baseline()
  execute(input.file, "INSERT INTO session_v2 VALUES ('session',NULL,1)")
  const old = new Database(input.file)
  try {
    expect(old.query<{ journal_mode: string }, []>("PRAGMA journal_mode=WAL").get()!.journal_mode).toBe("wal")
    await applyOnlineMigrations(input.file, migration.databaseMigrations)
    old.run(
      "INSERT INTO session_inbox (id,session_id,type,delivery,seq,payload,time_created) VALUES (?,?,?,?,?,?,?)",
      ["inbox-old", "session", "prompt", "queue", 1, '{"text":"old"}', 2],
    )
    old.run(
      "INSERT INTO session_message VALUES (?,?,?,?,?,?,?)",
      ["msg-old", "session", "assistant", 2, 2, 2, "{}"],
    )
    const next = new Database(input.file, { readonly: true })
    try {
      expect(next.query<{ wake_on_restart: number }, []>("SELECT wake_on_restart FROM session_inbox WHERE id='inbox-old'").get()!.wake_on_restart).toBe(0)
    } finally {
      next.close()
    }
  } finally {
    old.close()
  }
})

test("preflight rejects unsafe config, blobs, artifacts and baseline drift", async () => {
  const input = await baseline()
  const data = path.join(input.root, "data")
  await mkdir(data)
  const settings = { plugins: [] }
  const options = { migration, settings, database: input.file, data }
  await expect(assertRollingPreflight(options)).resolves.toBeUndefined()
  expect(() => assertCompatibleConfig({ experimental: { artifacts: true } })).toThrow("artifacts")
  expect(() => assertCompatibleConfig({ experimental: { media_blob: true } })).toThrow("media_blob")
  expect(() => assertCompatibleConfig({ experimental: { all_flags: true } })).toThrow("all_flags")

  await mkdir(path.join(data, "blobs"))
  await writeFile(path.join(data, "blobs", "blob"), "x")
  await expect(assertRollingPreflight(options)).rejects.toThrow("empty blobs")
  await rm(path.join(data, "blobs"), { recursive: true })

  execute(
    input.file,
    "INSERT INTO kv VALUES ('artifact:item:art_1','{}',1,1)",
  )
  await expect(assertRollingPreflight(options)).rejects.toThrow("artifact items")
  execute(input.file, "DELETE FROM kv")

  execute(input.file, "DELETE FROM migration WHERE id='20261120004954_machine-key'")
  await expect(assertRollingPreflight(options)).rejects.toThrow("Missing 2.4.1 migration baseline")
})

test("preflight refuses a database held by an unknown process", async () => {
  const input = await baseline()
  const data = path.join(input.root, "data")
  await mkdir(data)
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `import { Database } from "bun:sqlite"; const db = new Database(${JSON.stringify(input.file)}, { readonly: true }); console.log("ready"); setInterval(() => {}, 1000);`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  )
  try {
    const reader = child.stdout.getReader()
    let output = ""
    while (!output.includes("ready")) {
      const chunk = await reader.read()
      expect(chunk.done).toBe(false)
      output += new TextDecoder().decode(chunk.value)
    }
    await expect(
      assertRollingPreflight({ migration, settings: { plugins: [] }, database: input.file, data }),
    ).rejects.toThrow()
  } finally {
    child.kill()
    await child.exited
  }
})
