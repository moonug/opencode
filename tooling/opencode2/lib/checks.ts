import assert from "node:assert/strict"
import type { Database } from "bun:sqlite"
import { mkdir, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { exists } from "./fs"
import { app, releaseAt } from "./paths"
import type { Migration, Settings } from "./types"

export function sandbox(home: string, loopback: boolean) {
  return `(version 1)(allow default)(deny file-write*)(allow file-write* (subpath ${JSON.stringify(home)}) (literal "/dev/null"))(deny file-read* (subpath ${JSON.stringify(path.join(homedir(), "projects"))}))(deny file-read* (subpath ${JSON.stringify(path.join(homedir(), ".config/opencode"))}))(deny network-outbound)${loopback ? '(allow network-outbound (remote ip "localhost:*"))' : ""}`
}

export async function isolatedDirectory(root: string, directory: string) {
  assert.equal(await realpath(root), root, "Isolation root must be canonical")
  const relative = path.relative(root, directory)
  assert(
    relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative)),
    "Directory escapes isolation root",
  )
  const parts = relative.split(path.sep).filter(Boolean)
  for (let index = 0; index < parts.length; index++) {
    const file = path.join(root, ...parts.slice(0, index + 1))
    const info = await exists(file)
    if (info) assert(info.isDirectory() && !info.isSymbolicLink(), "Isolated directory must not be a symlink")
    if (!info) await mkdir(file, { mode: 0o700 })
  }
}

type HistoryClient = {
  message: {
    list(
      input: { sessionID: string; limit: number; cursor?: string },
      options?: { signal?: AbortSignal },
    ): Promise<{ data: ReadonlyArray<{ id: string }>; cursor: { next?: string } }>
  }
}

export async function verifyHistory(client: HistoryClient, database: Database, sessionID: string) {
  const expected = database
    .query<{ id: string }, [string]>("SELECT id FROM session_message WHERE session_id = ? ORDER BY seq DESC")
    .all(sessionID)
  let cursor: string | undefined
  let count = 0
  do {
    const page = await client.message.list({ sessionID, limit: 200, cursor }, { signal: AbortSignal.timeout(60_000) })
    assert(
      page.data.every((message, index) => message.id === expected[count + index]?.id),
      "History page differs",
    )
    count += page.data.length
    assert(!page.cursor.next || page.data.length > 0, "History pagination made no progress")
    cursor = page.cursor.next ?? undefined
  } while (cursor)
  assert.equal(count, expected.length, "History pagination is incomplete")
  return count
}

export function assertCurrentPlugins(settings: Settings, migration: Migration) {
  const configured = settings.plugins.map((item) => (typeof item === "string" ? item : item.package))
  assert(
    configured.length === migration.pluginPaths.length &&
      isDeepStrictEqual(
        new Set(configured),
        new Set(migration.pluginPaths.map((name) => path.join(app, "current/plugins", name))),
      ),
    "Activation requires plugin paths through current; configuration will not be rewritten",
  )
  assert(
    !settings.policies?.some((rule) => rule.resource.startsWith(`plugin:${releaseAt(migration.from)}/`)),
    "Activation refuses plugin policies pinned to the previous release",
  )
}
