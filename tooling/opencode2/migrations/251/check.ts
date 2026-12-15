import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { constants } from "node:fs"
import { copyFile, lstat, mkdtemp, open, realpath, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { isolatedDirectory, sandbox, verifyHistory } from "../../lib/checks"
import { exists } from "../../lib/fs"
import { app, releaseAt } from "../../lib/paths"
import { source } from "../../lib/source"
import { migration } from "./index"

const { version, pluginPaths } = migration
const expected = migration.expectedPlugins
const release = releaseAt(version)
const staging = `${release}.staging`

let modules: { OpenCode: any; Host: any } | undefined
async function dependencies() {
  if (modules) return modules
  const root = source("251")
  modules = {
    OpenCode: (await import(path.join(root, "packages/client/src/promise/index"))).OpenCode,
    Host: (await import(path.join(root, "packages/plugin/src/host"))).Host,
  }
  return modules
}

const denied = [{ action: "*", resource: "*", effect: "deny" as const }]
const options = () => ({ signal: AbortSignal.timeout(30_000) })

export function candidateVersion(target: string) {
  if ([release, staging].includes(target)) return version
  assert(false, "Only the upgrade candidate may run")
}

export function candidateEnvironment(home: string, target: string) {
  return {
    HOME: home,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    SHELL: "/bin/sh",
    XDG_CONFIG_HOME: path.join(home, "xdg"),
    XDG_DATA_HOME: path.join(home, "ambient/data"),
    XDG_STATE_HOME: path.join(home, "ambient/state"),
    XDG_CACHE_HOME: path.join(home, "ambient/cache"),
    OPENCODE_DATA_DIR: path.join(home, "data/opencode"),
    OPENCODE_STATE_DIR: path.join(home, "state/opencode"),
    OPENCODE_CACHE_DIR: path.join(home, "cache/opencode"),
    TMPDIR: path.join(home, "tmp"),
    BUN_INSTALL_CACHE_DIR: path.join(home, "cache/bun"),
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: path.join(home, "cache/transpiler"),
    OPENCODE_CONFIG_PROJECT_DISABLE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    AGTERM_SESSION_ID: "",
    AGTERM_STATUS_WRAPPER: path.join(target, "plugins/agterm/agterm-agent-status.sh"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  }
}

export async function start(input: {
  target: string
  home?: string
  database?: string
  config?: string
  plugins?: boolean
}) {
  process.umask(0o077)
  const expectedVersion = candidateVersion(input.target)
  const target = await realpath(input.target)
  assert.equal(target, input.target, "Candidate must be a canonical path")
  await isolatedDirectory(app, path.join(app, "checks"))
  const home = input.home ? path.resolve(input.home) : await mkdtemp(path.join(app, "checks/upgrade-251-"))
  assert(
    /^(checks|backups)\/upgrade-251-[A-Za-z0-9-]+(?:\/work)?$/.test(path.relative(app, home)),
    "Expected an isolated upgrade home",
  )
  assert((await realpath(home)) === home, "Isolated home must not be a symlink")
  for (const name of ["config", "data", "state", "cache", "tmp", "workspace", "xdg"])
    await isolatedDirectory(home, path.join(home, name))
  const database = path.resolve(input.database ?? path.join(home, "data/opencode/opencode.db"))
  assert(database.startsWith(home + path.sep), "Database must be an isolated copy under home")
  await isolatedDirectory(home, path.dirname(database))
  assert(
    !(await Bun.file(database).exists()) || (await realpath(database)) === database,
    "Database must not be a symlink",
  )
  if (await Bun.file(database).exists())
    assert((await lstat(database)).nlink === 1, "Database must be an independent copy")
  const copiedDirectory =
    input.config && (await lstat(input.config)).isDirectory() ? path.resolve(input.config) : undefined
  if (copiedDirectory)
    assert(
      copiedDirectory.startsWith(home + path.sep) && (await realpath(copiedDirectory)) === copiedDirectory,
      "Config must be an isolated copy",
    )
  const config = path.join(copiedDirectory ?? path.join(home, "config"), "opencode.json")
  if (input.config && !copiedDirectory) await copyFile(input.config, config, constants.COPYFILE_EXCL)
  if (!input.config) await writeFile(config, "{}\n", { flag: "wx", mode: 0o600 })
  const configInfo = await lstat(config)
  assert(configInfo.isFile() && configInfo.nlink === 1, "Config must be an independent regular file")
  const plugins = input.plugins === false ? [] : pluginPaths.map((name) => path.join(target, "plugins", name))
  const env = {
    ...candidateEnvironment(home, target),
    OPENCODE_CONFIG_DIR: path.dirname(config),
    OPENCODE_DB: database,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      plugins,
      automations: false,
      experimental: {
        image_generate: false,
        media_blob: false,
      },
      agents: { "auto-permissions-reviewer": { permissions: denied } },
      policies: [
        { action: "provider.use", resource: "*", effect: "deny" },
        { action: "integration.use", resource: "mcp:*", effect: "deny" },
        { action: "integration.use", resource: "plugin:*", effect: "deny" },
        ...plugins.map((plugin) => ({ action: "integration.use", resource: "plugin:" + plugin, effect: "allow" })),
      ],
    }),
  }
  const command = [
    "/usr/bin/sandbox-exec",
    "-p",
    sandbox(home, true),
    path.join(target, "host/bin/opencode"),
  ]
  const printed = Bun.spawnSync([...command, "--version"], { cwd: home, env, stdout: "pipe", stderr: "pipe" })
  assert(
    printed.exitCode === 0 && printed.stdout.toString().trim() === "opencode v" + expectedVersion,
    "Candidate version check failed",
  )
  const log = await open(path.join(home, "server.log"), "wx", 0o600)
  const password = crypto.randomUUID()
  const ready = Promise.withResolvers<string>()
  const child = Bun.spawn([...command, "serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: path.join(home, "workspace"),
    env: { ...env, OPENCODE_PASSWORD: password },
    stdin: "pipe",
    stdout: "pipe",
    stderr: log.fd,
  })
  const timer = setTimeout(() => {
    ready.reject(new Error("Candidate readiness timeout"))
    child.kill("SIGTERM")
  }, 60_000)
  const drain = (async () => {
    let pending = ""
    for await (const chunk of child.stdout) {
      await log.write(chunk)
      pending += new TextDecoder().decode(chunk)
      const lines = pending.split("\n")
      pending = lines.pop() ?? ""
      for (const line of lines) {
        const match = line.match(/^\{"url":"(http:\/\/127\.0\.0\.1:\d+)"\}$/)
        if (match?.[1]) ready.resolve(match[1])
      }
    }
    ready.reject(new Error("Candidate exited before readiness"))
  })()
  const stop = async () => {
    clearTimeout(timer)
    child.stdin.end()
    const timeout = setTimeout(() => child.kill("SIGKILL"), 15_000)
    const code = await child.exited
    clearTimeout(timeout)
    await drain
    await log.close()
    assert(code === 0, "Candidate did not stop cleanly")
  }
  try {
    const { OpenCode } = await dependencies()
    const client = OpenCode.make({
      baseUrl: await ready.promise,
      headers: { authorization: "Basic " + btoa("opencode:" + password) },
    })
    clearTimeout(timer)
    const info = await client.server.info(options())
    assert(info.pid === child.pid && info.version === expectedVersion, "Candidate identity mismatch")
    return { client, home, env, stop }
  } catch (error) {
    await stop()
    throw error
  }
}

export async function verify(target: string) {
  process.umask(0o077)
  const expectedVersion = candidateVersion(target)
  const { Host } = await dependencies()
  assert.equal(await realpath(target), target, "Candidate must be a canonical path")
  for (const name of pluginPaths) {
    const entries = Host.resolve({ directory: path.join(target, "plugins", name) })
    assert(entries.server && entries.server.startsWith("file:"), "Host.resolve must return a server file URL")
    assert(fileURLToPath(entries.server).startsWith(path.join(target, "plugins", name) + path.sep))
    if (["planning", "ensemble", "auto-permissions"].includes(name)) assert(entries.tui?.startsWith("file:"))
  }
  const home = await mkdtemp(path.join(app, "checks/upgrade-251-verify-"))
  const running = await start({ target, home, plugins: true })
  try {
    const location = { directory: path.join(home, "workspace") }
    const deadline = Date.now() + 30_000
    while (true) {
      const plugins = (await running.client.plugin.list({ location }, options())).data
      assert(!plugins.some((plugin: any) => plugin.state.status === "failed"), "Candidate plugin failed")
      if (expected.every((id) => plugins.some((plugin: any) => plugin.id === id && plugin.state.status === "active")))
        break
      assert(Date.now() < deadline, "Candidate plugins did not activate")
      await Bun.sleep(100)
    }
    assert.equal((await running.client.server.info(options())).version, expectedVersion)
  } finally {
    await running.stop()
  }
}

export async function inspect(input: { release: string; home: string; database: string; config: string }) {
  // Opening a location bumps project.time_active, and disabling automations marks active rows;
  // inspection must leave the migration snapshot untouched.
  const snapshot = new Database(input.database, { readonly: true })
  let active: Array<{ id: string; time_active: number }>
  let automation: { columns: string[]; rows: Array<Record<string, unknown>> }
  let automationKv: { columns: string[]; rows: Array<Record<string, unknown>> }
  try {
    active = snapshot.query<{ id: string; time_active: number }, []>("SELECT id,time_active FROM project").all()
    automation = {
      columns: snapshot
        .query<{ name: string }, []>("PRAGMA table_info(automation)")
        .all()
        .map((column) => column.name),
      rows: snapshot.query<Record<string, unknown>, []>("SELECT * FROM automation").all(),
    }
    automationKv = {
      columns: snapshot
        .query<{ name: string }, []>("PRAGMA table_info(kv)")
        .all()
        .map((column) => column.name),
      rows: snapshot
        .query<Record<string, unknown>, []>("SELECT * FROM kv WHERE key LIKE 'automation:%'")
        .all(),
    }
  } finally {
    snapshot.close()
  }
  const running = await start({
    target: input.release,
    home: input.home,
    database: input.database,
    config: input.config,
    plugins: false,
  })
  try {
    assert.equal((await running.client.server.info(options())).version, version)
    const db = new Database(input.database, { readonly: true })
    try {
      const selected = [
        db
          .query<
            { id: string },
            []
          >("SELECT session_id AS id FROM session_message GROUP BY session_id ORDER BY count(*) DESC LIMIT 1")
          .get(),
        db.query<{ id: string }, []>("SELECT id FROM session_v2 WHERE time_archived IS NOT NULL LIMIT 1").get(),
        db.query<{ id: string }, []>("SELECT id FROM session_v2 WHERE parent_id IS NOT NULL LIMIT 1").get(),
      ]
      for (const row of db
        .query<{ id: string; directory: string }, []>("SELECT id,directory FROM session_v2 GROUP BY directory")
        .all()) {
        if (await exists(row.directory)) continue
        selected.push(row)
        break
      }
      for (const id of new Set(selected.flatMap((row) => (row ? [row.id] : [])))) {
        const session = await running.client.session.get({ sessionID: id }, { signal: AbortSignal.timeout(60_000) })
        assert.equal(session.id, id, "Session API identity mismatch")
        await verifyHistory(running.client, db, id)
      }
      assert.equal(Object.values(db.query("PRAGMA integrity_check").get()!)[0], "ok")
      assert.equal(
        db.query<{ count: number }, []>("SELECT count(*) AS count FROM pragma_foreign_key_check").get()!.count,
        0,
      )
    } finally {
      db.close()
    }
  } finally {
    await running.stop()
    const db = new Database(input.database)
    try {
      const update = db.query("UPDATE project SET time_active = ? WHERE id = ?")
      const restore = (deleteSql: string, table: string, snapshot: typeof automation) => {
        const columns = snapshot.columns.map((name) => `"${name.replaceAll('"', '""')}"`)
        db.run(deleteSql)
        if (!columns.length) return
        const insert = db.query(
          `INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
        )
        for (const row of snapshot.rows)
          insert.run(...snapshot.columns.map((name) => row[name] as string | number | null))
      }
      db.transaction(() => {
        for (const row of active) update.run(row.time_active, row.id)
        restore("DELETE FROM automation", "automation", automation)
        restore("DELETE FROM kv WHERE key LIKE 'automation:%'", "kv", automationKv)
      })()
    } finally {
      db.close()
    }
  }
}
