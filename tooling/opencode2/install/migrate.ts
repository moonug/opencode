import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { cp, lstat, mkdir, readFile, readdir, readlink, realpath, rename, symlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { isDeepStrictEqual } from "node:util"
import path from "node:path"
import { app, cache, config, inventory, pluginDirectories, profile, release, source, state, version } from "./install"

const sourceDb = path.join(profile, "data/opencode/opencode.db")
const sourceEnsemble = path.join(profile, "config/opencode/ensemble.db")
const lock = path.join(app, "migration.lock")
const temporary = path.join(app, "migration")

function sqlite(file: string) {
  const db = new Database(file, { readonly: true })
  try {
    assert(Object.values(db.query("PRAGMA integrity_check").get() ?? {})[0] === "ok", "Database integrity check failed")
    const tables = db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
    return Object.fromEntries(
      tables.map(({ name }) => [
        name,
        db.query<{ count: number }, []>(`SELECT count(*) AS count FROM "${name.replaceAll('"', '""')}"`).get()!.count,
      ]),
    )
  } finally {
    db.close()
  }
}

function idle() {
  const db = new Database(sourceDb, { readonly: true })
  try {
    assert(
      db
        .query<
          { count: number },
          []
        >("SELECT count(*) AS count FROM session_v2 WHERE time_suspended IS NOT NULL OR time_compacting IS NOT NULL")
        .get()!.count === 0,
      "Daily sessions are still executing",
    )
    assert(
      db.query<{ count: number }, []>("SELECT count(*) AS count FROM session_inbox").get()!.count === 0,
      "Daily inbox is not empty",
    )
  } finally {
    db.close()
  }
}

function holders() {
  const result = Bun.spawnSync(["lsof", "-t", sourceDb], { stdout: "pipe", stderr: "pipe" })
  assert(
    result.exitCode === 0 || (result.exitCode === 1 && result.stdout.length === 0),
    "Cannot inspect daily database owners",
  )
  return [...new Set(result.stdout.toString().trim().split(/\s+/).filter(Boolean).map(Number))]
}

async function processInfo(pid: number) {
  const result = Bun.spawnSync(["ps", "-p", String(pid), "-o", "pid=,ppid=,comm="], { stdout: "pipe", stderr: "pipe" })
  assert(result.exitCode === 0, "Cannot identify database owner")
  const match = result.stdout
    .toString()
    .trim()
    .match(/^(\d+)\s+(\d+)\s+(.+)$/)
  assert(match && Number(match[1]) === pid, "Unexpected process metadata")
  assert(
    (await realpath(match[3])) ===
      (await realpath(path.join(source, "compaction-candidate-2/build/cli-darwin-arm64/bin/opencode"))),
    "Refusing to stop a different executable",
  )
  return { pid, parent: Number(match[2]) }
}

async function exists(file: string) {
  return lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
}

async function fingerprints(directory: string) {
  const result: Record<string, string> = {}
  async function visit(relative: string): Promise<void> {
    const file = path.join(directory, relative)
    const info = await lstat(file)
    if (info.isSymbolicLink()) {
      result[relative] = `link:${await readlink(file)}`
      return
    }
    if (info.isDirectory()) {
      for (const name of (await readdir(file)).sort()) await visit(path.join(relative, name))
      return
    }
    assert(info.isFile(), "Unexpected non-file in persistent profile")
    result[relative] = new Bun.CryptoHasher("sha256").update(await readFile(file)).digest("hex")
  }
  await visit("")
  return result
}

async function sharedDirenv(from: string, to: string) {
  const info = await lstat(from)
  assert(info.isSymbolicLink(), "Expected the existing shared direnv directory")
  const target = path.resolve(path.dirname(from), await readlink(from))
  assert(!target.startsWith(profile + path.sep), "direnv must not depend on the old profile")
  await symlink(target, to)
}

async function migrate() {
  for (const file of [config, state, cache, path.join(app, "data"), path.join(app, "current"), temporary, lock]) {
    assert(!(await exists(file)), "Destination exists; refusing overwrite")
  }
  const manifest = JSON.parse(await readFile(path.join(release, "manifest.json"), "utf8"))
  assert(
    manifest.version === version && isDeepStrictEqual(manifest.files, await inventory(release)),
    "Installed release verification failed",
  )
  const launcher = await readFile(path.join(homedir(), ".local/bin/opencode2"), "utf8")
  assert(launcher.includes("migration.lock"), "Launcher must refuse starts during migration")
  await writeFile(lock, "Migration in progress. Do not launch the old profile.\n", { flag: "wx", mode: 0o600 })
  idle()
  const owners = await Promise.all(holders().map(processInfo))
  const parents = await Promise.all([...new Set(owners.map((owner) => owner.parent))].map(processInfo))
  idle()
  for (const parent of parents) process.kill(parent.pid, "SIGTERM")
  const deadline = Date.now() + 15_000
  while (holders().length) {
    assert(Date.now() < deadline, "Daily processes did not stop gracefully; refusing copy")
    await Bun.sleep(100)
  }
  idle()
  const before = { main: sqlite(sourceDb), ensemble: sqlite(sourceEnsemble) }
  const original = {
    data: await fingerprints(path.join(profile, "data")),
    state: await fingerprints(path.join(profile, "state")),
    config: await fingerprints(path.join(profile, "config")),
  }
  await mkdir(temporary, { mode: 0o700 })
  await cp(path.join(profile, "data"), path.join(temporary, "data"), {
    recursive: true,
    force: false,
    errorOnExist: true,
    verbatimSymlinks: true,
  })
  await cp(path.join(profile, "state"), path.join(temporary, "state"), {
    recursive: true,
    force: false,
    errorOnExist: true,
    verbatimSymlinks: true,
  })
  assert(
    isDeepStrictEqual(original.data, await fingerprints(path.join(temporary, "data"))),
    "Persistent data copy differs",
  )
  assert(
    isDeepStrictEqual(original.state, await fingerprints(path.join(temporary, "state"))),
    "Persistent state copy differs",
  )
  await cp(path.join(profile, "config/opencode"), path.join(temporary, "config"), {
    recursive: true,
    dereference: true,
    force: false,
    errorOnExist: true,
    filter: (file) =>
      !(
        path.dirname(file) === path.join(profile, "config/opencode") &&
        /^ensemble\.db(?:-wal|-shm)?$/.test(path.basename(file))
      ),
  })
  for (const suffix of ["", "-wal", "-shm"]) {
    if (await exists(sourceEnsemble + suffix))
      await cp(sourceEnsemble + suffix, path.join(temporary, "data/opencode/ensemble.db") + suffix, {
        force: false,
        errorOnExist: true,
      })
  }
  assert(isDeepStrictEqual(before.main, sqlite(path.join(temporary, "data/opencode/opencode.db"))))
  assert(isDeepStrictEqual(before.ensemble, sqlite(path.join(temporary, "data/opencode/ensemble.db"))))
  const settingsFile = path.join(temporary, "config/opencode.json")
  const settings = JSON.parse(await readFile(settingsFile, "utf8"))
  const previous = [
    "interactive-plugins-1/plugins/planning",
    "interactive-plugins-1/plugins/ponytail/package/.opencode/plugins",
    "opencode2-daily-1/plugins/ensemble",
    "interactive-plugins-1/plugins/agterm/opencode-v2",
    "interactive-plugins-1/plugins/vibeguard",
    "opencode2-daily-1/plugins/direnv",
    "opencode2-daily-1/plugins/auto-permissions",
  ].map((entry) => path.join(source, entry))
  const replacements = new Map(
    previous.map((entry, index) => [entry, path.join(app, "current", pluginDirectories[index])]),
  )
  assert(settings.plugins.length === replacements.size, "Unexpected plugin inventory")
  settings.plugins = settings.plugins.map((plugin: string | { package: string; options?: object }) => {
    const replacement = replacements.get(typeof plugin === "string" ? plugin : plugin.package)
    assert(replacement, "Unknown plugin source")
    return typeof plugin === "string" ? replacement : { ...plugin, package: replacement }
  })
  settings.policies = settings.policies?.map((rule: { action: string; resource: string; effect: string }) => {
    const replacement =
      rule.action === "integration.use" && rule.resource.startsWith("plugin:")
        ? replacements.get(rule.resource.slice(7))
        : undefined
    return replacement ? { ...rule, resource: `plugin:${replacement}` } : rule
  })
  const oldConfig = path.join(homedir(), ".config/opencode") + path.sep
  settings.instructions = settings.instructions?.map((value: string) =>
    value.startsWith(oldConfig) ? path.join(config, value.slice(oldConfig.length)) : value,
  )
  await writeFile(settingsFile, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600 })
  await mkdir(path.join(temporary, "config/xdg"))
  await symlink("..", path.join(temporary, "config/xdg/opencode"))
  if (await exists(path.join(profile, "config/ponytail")))
    await cp(path.join(profile, "config/ponytail"), path.join(temporary, "config/xdg/ponytail"), {
      recursive: true,
      dereference: true,
      force: false,
      errorOnExist: true,
    })
  await sharedDirenv(path.join(profile, "config/direnv"), path.join(temporary, "config/xdg/direnv"))
  const globalEnsemble = path.join(homedir(), ".config/opencode/ensemble.json")
  if (await exists(globalEnsemble))
    await cp(globalEnsemble, path.join(temporary, "config/ensemble.json"), { force: false, errorOnExist: true })
  assert(holders().length === 0, "Old profile was restarted")
  assert(
    isDeepStrictEqual(original.data, await fingerprints(path.join(profile, "data"))),
    "Source data changed during migration",
  )
  assert(
    isDeepStrictEqual(original.state, await fingerprints(path.join(profile, "state"))),
    "Source state changed during migration",
  )
  assert(
    isDeepStrictEqual(original.config, await fingerprints(path.join(profile, "config"))),
    "Source config changed during migration",
  )
  await rename(path.join(temporary, "config"), config)
  await rename(path.join(temporary, "data"), path.join(app, "data"))
  await rename(path.join(temporary, "state"), state)
  await mkdir(path.join(cache, "tmp"), { recursive: true, mode: 0o700 })
  await sharedDirenv(path.join(profile, "cache/direnv"), path.join(cache, "direnv"))
  await symlink(path.join("releases", version), path.join(app, "current"))
  await writeFile(
    path.join(app, "migration-result.json"),
    JSON.stringify(
      {
        version,
        rows: before,
        sourceUnchanged: true,
        stoppedClientPids: parents.map((parent) => parent.pid),
        config,
        data: path.join(app, "data"),
        state,
        cache,
      },
      null,
      2,
    ) + "\n",
    { flag: "wx", mode: 0o600 },
  )
  console.log(
    JSON.stringify({
      migrated: true,
      sessions: before.main.session_v2,
      messages: before.main.session_message,
      credentials: before.main.credential,
      sourceUnchanged: true,
      stoppedClients: parents.length,
    }),
  )
}

process.umask(0o077)
await (async () => {
  assert(["--inspect", "--migrate"].includes(process.argv[2]), "Use --inspect or --migrate")
  if (process.argv[2] === "--migrate") return migrate()
  idle()
  const owners = await Promise.all(holders().map(processInfo))
  const parents = await Promise.all([...new Set(owners.map((owner) => owner.parent))].map(processInfo))
  console.log(
    JSON.stringify({
      idle: true,
      databaseOwners: owners.map((owner) => owner.pid),
      clients: parents.map((parent) => parent.pid),
      sessions: sqlite(sourceDb).session_v2,
    }),
  )
})().catch(() => {
  console.error(
    "Migration stopped; private details suppressed. Do not restart the old profile or remove the lock until the incomplete migration is inspected.",
  )
  process.exitCode = 1
})
