import { afterEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { hashFile } from "../../lib/fs"
import { inventory } from "../../lib/inventory"
import { operationFile, readOperation } from "../../lib/operation"
import { migration, migrations, pluginPaths, version } from "./index"

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

const baseline = `
CREATE TABLE migration (id TEXT PRIMARY KEY,time_completed INTEGER NOT NULL);
INSERT INTO migration VALUES ('old',1),('20261026223005_schedule',2),('20261120004954_machine-key',3);
CREATE TABLE project (id TEXT PRIMARY KEY);
CREATE TABLE session_v2 (id TEXT PRIMARY KEY,parent_id TEXT,time_updated INTEGER NOT NULL);
INSERT INTO session_v2 VALUES ('session',NULL,1);
CREATE TABLE session_message (id TEXT PRIMARY KEY,session_id TEXT NOT NULL,type TEXT NOT NULL,seq INTEGER NOT NULL,time_created INTEGER NOT NULL,time_updated INTEGER NOT NULL,data TEXT NOT NULL);
INSERT INTO session_message VALUES ('message','session','assistant',1,1,1,'{}');
CREATE TABLE session_inbox (id TEXT PRIMARY KEY,session_id TEXT NOT NULL,type TEXT NOT NULL,delivery TEXT NOT NULL,seq INTEGER NOT NULL,payload TEXT NOT NULL,time_created INTEGER NOT NULL);
INSERT INTO session_inbox VALUES ('inbox','session','prompt','queue',1,'{"text":"kept"}',1);
CREATE TABLE kv (key TEXT PRIMARY KEY,value TEXT NOT NULL,time_created INTEGER NOT NULL,time_updated INTEGER NOT NULL);
INSERT INTO kv VALUES ('kept','{"keep":true}',1,1);
`

async function fixture() {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), "rolling-251-")))
  directories.push(home)
  const app = path.join(home, ".local/share/opencode2")
  const config = path.join(home, ".config/opencode2")
  const state = path.join(home, ".local/state/opencode2")
  const oldRelease = path.join(app, "releases", migration.from)
  const newRelease = path.join(app, "releases", version)
  for (const directory of [
    oldRelease,
    newRelease,
    config,
    state,
    path.join(app, "checks"),
    path.join(app, "backups"),
    path.join(app, "data/opencode"),
  ])
    await mkdir(directory, { recursive: true })
  await writeFile(path.join(oldRelease, "manifest.json"), JSON.stringify({ version: migration.from }) + "\n")
  await mkdir(path.join(newRelease, "host/bin"), { recursive: true })
  await mkdir(path.join(newRelease, "plugins"), { recursive: true })
  await writeFile(
    path.join(newRelease, "host/bin/opencode"),
    "#!/bin/sh\necho 'opencode v" + version + "'\n",
    { mode: 0o755 },
  )
  await writeFile(path.join(newRelease, "plugins/plugin.js"), "// fixture\n")
  const manifest = {
    version,
    upstream: migration.upstream,
    platform: "darwin-arm64",
    channel: "local",
    files: await inventory(newRelease),
  }
  await writeFile(path.join(newRelease, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n")
  await writeFile(
    path.join(app, "checks/upgrade-251-verified.json"),
    JSON.stringify({
      version,
      release: newRelease,
      manifest: await hashFile(path.join(newRelease, "manifest.json")),
      verified: new Date().toISOString(),
    }) + "\n",
  )
  const configText =
    JSON.stringify(
      {
        home_memory: "zai-coding-plan/glm-5.3-flash",
        plugins: pluginPaths.map((name) => path.join(app, "current", "plugins", name)),
        experimental: { todo: true },
      },
      null,
      2,
    ) + "\n"
  await writeFile(path.join(config, "opencode.json"), configText)
  const readme = "Installed host: **" + migration.from + "** (standalone release).\n"
  await writeFile(path.join(app, "README.md"), readme)
  await writeFile(path.join(app, "installation.json"), JSON.stringify({ version: migration.from, marker: "old" }) + "\n")
  const live = path.join(app, "data/opencode/opencode.db")
  const db = new Database(live)
  try {
    db.exec(baseline)
  } finally {
    db.close()
  }
  const ensemble = path.join(app, "data/opencode/ensemble.db")
  const other = new Database(ensemble)
  try {
    other.exec("CREATE TABLE meta (id TEXT PRIMARY KEY); INSERT INTO meta VALUES ('ok');")
  } finally {
    other.close()
  }
  const current = path.join(app, "current")
  await symlink(path.relative(app, oldRelease), current)
  return { home, app, config, live, current, oldRelease, newRelease, readme, configText }
}

async function runChild(home: string, args: string[]) {
  const running = Bun.spawn([process.execPath, path.join(import.meta.dir, "../../main.ts"), ...args], {
    cwd: path.join(import.meta.dir, "../.."),
    env: {
      HOME: home,
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      TMPDIR: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_DATA_HOME: path.join(home, ".local/share"),
      XDG_STATE_HOME: path.join(home, ".local/state"),
      XDG_CACHE_HOME: path.join(home, ".cache"),
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(running.stdout).text(),
    new Response(running.stderr).text(),
    running.exited,
  ])
  return { stdout, stderr, code }
}

test("rolling activation migrates in place, swaps the release and rolls back the symlink only", async () => {
  const input = await fixture()
  const activated = await runChild(input.home, ["--activate-rolling"])
  expect(activated.stderr).toBe("")
  expect(activated.code).toBe(0)
  const output = JSON.parse(activated.stdout.trim().split("\n").at(-1)!)
  expect(output).toMatchObject({ activated: true, mode: "rolling", version })
  expect(output.backup).toMatch(new RegExp("^" + input.app.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&") + "/backups/upgrade-251-"))
  expect(await realpath(input.current)).toBe(input.newRelease)
  expect(await Bun.file(path.join(input.app, "migration.lock")).exists()).toBe(false)
  expect(await Bun.file(path.join(input.config, "opencode.json")).text()).toBe(input.configText)
  expect(await Bun.file(path.join(input.app, "installation.json")).json()).toMatchObject({
    version,
    phase: "installed",
    marker: "old",
    upgradeBackup: output.backup,
  })
  expect(await Bun.file(path.join(input.app, "README.md")).text()).toContain("Installed host: **" + version + "**")
  expect(await Bun.file(path.join(output.backup, "before.db")).exists()).toBe(true)
  expect(await Bun.file(path.join(output.backup, "report.json")).exists()).toBe(true)
  const operation = await readOperation(input.app, migration)
  expect(operation).toMatchObject({ phase: "switched", mode: "rolling", directory: output.backup })
  const db = new Database(input.live, { readonly: true })
  try {
    expect(
      db
        .query<{ id: string }, []>("SELECT id FROM migration WHERE id >= '20261123115523_space' AND id GLOB '2026*' ORDER BY id")
        .all()
        .map((row) => row.id),
    ).toEqual(migrations.map((entry) => entry.id))
    expect(db.query<{ count: number }, []>("SELECT count(*) AS count FROM session_v2").get()!.count).toBe(1)
    expect(db.query<{ count: number }, []>("SELECT count(*) AS count FROM session_message").get()!.count).toBe(1)
    expect(db.query<{ count: number }, []>("SELECT count(*) AS count FROM session_inbox WHERE wake_on_restart = 0").get()!.count).toBe(1)
  } finally {
    db.close()
  }

  const rolled = await runChild(input.home, ["--rollback"])
  expect(rolled.stderr).toBe("")
  expect(rolled.code).toBe(0)
  expect(JSON.parse(rolled.stdout.trim().split("\n").at(-1)!)).toMatchObject({
    restored: true,
    mode: "rolling",
    backup: output.backup,
  })
  expect(await realpath(input.current)).toBe(input.oldRelease)
  expect((await Bun.file(path.join(input.app, "installation.json")).json()).version).toBe(migration.from)
  expect(await Bun.file(path.join(input.app, "README.md")).text()).toBe(input.readme)
  expect((await readOperation(input.app, migration)).phase).toBe("restored")
  expect(await Bun.file(path.join(input.app, "migration.lock")).exists()).toBe(false)
  const preserved = new Database(input.live, { readonly: true })
  try {
    expect(
      preserved.query<{ count: number }, []>("SELECT count(*) AS count FROM migration WHERE id >= '20261123115523_space' AND id GLOB '2026*'").get()!.count,
    ).toBe(11)
  } finally {
    preserved.close()
  }
})

test("main rollback targets an interrupted rolling operation while the old release is active", async () => {
  const input = await fixture()
  const operation = {
    id: crypto.randomUUID(),
    directory: path.join(input.app, "backups", "upgrade-251-" + crypto.randomUUID()),
    version,
    phase: "migrating",
    mode: "rolling",
  }
  await writeFile(operationFile(input.app, migration), JSON.stringify(operation) + "\n")
  const result = await runChild(input.home, ["--rollback"])
  expect(result.stderr).toBe("")
  expect(result.code).toBe(0)
  expect(JSON.parse(result.stdout.trim().split("\n").at(-1)!)).toMatchObject({
    restored: true,
    mode: "rolling",
    backup: operation.directory,
  })
  expect((await readOperation(input.app, migration)).phase).toBe("restored")
  expect(await realpath(input.current)).toBe(input.oldRelease)
  expect(await Bun.file(path.join(input.app, "migration.lock")).exists()).toBe(false)
})
