import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fingerprint } from "./schema"

async function database(name: string, objects: string[], journal: string[]) {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "schema-")), name + ".db")
  const db = new Database(file)
  db.run("CREATE TABLE migration (id text PRIMARY KEY, time_completed integer NOT NULL)")
  for (const sql of objects) db.run(sql)
  for (const id of journal) db.run("INSERT INTO migration VALUES (?, 0)", [id])
  db.close()
  return file
}

test("identical schemas and journals share a fingerprint", async () => {
  const first = await database("a", ["CREATE TABLE note (id text PRIMARY KEY)"], ["1"])
  const second = await database("b", ["CREATE TABLE note (id text PRIMARY KEY)"], ["1"])
  expect(fingerprint(first)).toBe(fingerprint(second))
})

test("an added object changes the fingerprint", async () => {
  const first = await database("a", ["CREATE TABLE note (id text PRIMARY KEY)"], ["1"])
  const second = await database("b", ["CREATE TABLE note (id text PRIMARY KEY)", "CREATE INDEX note_id ON note (id)"], ["1"])
  expect(fingerprint(first)).not.toBe(fingerprint(second))
})

test("the runtime search index does not change the fingerprint", async () => {
  const first = await database("a", ["CREATE TABLE note (id text PRIMARY KEY)"], ["1"])
  const second = await database(
    "b",
    ["CREATE TABLE note (id text PRIMARY KEY)", "CREATE TABLE session_search (id text PRIMARY KEY)"],
    ["1"],
  )
  expect(fingerprint(first)).toBe(fingerprint(second))
})

test("a foreign key changes the fingerprint", async () => {
  const first = await database("a", ["CREATE TABLE note (id text PRIMARY KEY)", "CREATE TABLE tag (id text PRIMARY KEY)"], ["1"])
  const second = await database(
    "b",
    ["CREATE TABLE note (id text PRIMARY KEY)", "CREATE TABLE tag (id text PRIMARY KEY, note_id text REFERENCES note(id))"],
    ["1"],
  )
  expect(fingerprint(first)).not.toBe(fingerprint(second))
})

test("a strict table differs from a regular one", async () => {
  const first = await database("a", ["CREATE TABLE note (id text PRIMARY KEY)"], ["1"])
  const second = await database("b", ["CREATE TABLE note (id text PRIMARY KEY) STRICT"], ["1"])
  expect(fingerprint(first)).not.toBe(fingerprint(second))
})

test("a different migration journal changes the fingerprint", async () => {
  const first = await database("a", ["CREATE TABLE note (id text PRIMARY KEY)"], ["1"])
  const second = await database("b", ["CREATE TABLE note (id text PRIMARY KEY)"], ["1", "2"])
  expect(fingerprint(first)).not.toBe(fingerprint(second))
})
