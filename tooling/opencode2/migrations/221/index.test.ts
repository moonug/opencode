import { afterEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { copyFile, mkdir, mkdtemp, readdir, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { databaseFingerprint } from "../../lib/database"
import { hashFile, tree } from "../../lib/fs"
import { inventory } from "../../lib/inventory"
import { beginOperation, coordinator, readOperation } from "../../lib/operation"
import { app } from "../../lib/paths"
import { switchPair } from "../../lib/switch"
import { host, migration, migrations, upstream, verifyMigration, version } from "./index"
import { candidateEnvironment, candidateVersion, profileReply, start, verify } from "./check"

const directories: string[] = []
const previousVersion = "2.2.0+moonug.plugins.1"

test.each([
  ["2.2.1+moonug.plugins.1", ""],
  ["2.2.1+moonug.plugins.1", ".staging"],
  ["2.2.1+moonug.plugins.2", ""],
  ["2.2.1+moonug.plugins.2", ".staging"],
  ["2.2.1+moonug.plugins.3", ""],
  ["2.2.1+moonug.plugins.3", ".staging"],
])("candidate allowlist accepts %s%s", (version, suffix) => {
  expect(candidateVersion(path.join(app, "releases", version + suffix))).toBe(version)
})

test.each([
  "/foreign/2.2.1+moonug.plugins.2",
  `${app}/releases/../releases/2.2.1+moonug.plugins.2`,
  `${app}/releases/2.2.1+moonug.plugins.4`,
  `${app}/releases/2.2.1+moonug.plugins.2/`,
  `${app}/releases/2.2.1+moonug.plugins.3/`,
  `${app}/releases/2.2.1+moonug.plugins.3.staging/`,
  `${app}/releases/2.2.1+moonug.plugins.3.staging-extra`,
  `${app}/releases/../releases/2.2.1+moonug.plugins.3`,
])("candidate rejects %s before filesystem or process startup", async (target) => {
  expect(() => candidateVersion(target)).toThrow("Only the upgrade candidate may run")
  await expect(start({ target })).rejects.toThrow("Only the upgrade candidate may run")
  await expect(verify(target)).rejects.toThrow("Only the upgrade candidate may run")
})

test.each([1, 2, 3])("candidate %s environment is explicit and keeps old fixture roots", (patch) => {
  const home = "/isolated/fixture"
  const env = candidateEnvironment(home, path.join(app, "releases", `2.2.1+moonug.plugins.${patch}`))
  expect(env.HOME).toBe(home)
  expect(env.PATH).toBe("/usr/bin:/bin:/usr/sbin:/sbin")
  expect(env).not.toHaveProperty("OPENCODE_CONFIG_CONTENT")
  expect(env).not.toHaveProperty("OPENCODE_TEST_HOME")
  for (const key of ["DATA", "STATE", "CACHE"] as const) {
    const directory = key.toLowerCase()
    expect(env[`XDG_${key}_HOME`]).toBe(`${home}/${patch === 3 ? "ambient/" : ""}${directory}`)
    expect(env[`OPENCODE_${key}_DIR`]).toBe(patch === 3 ? `${home}/${directory}/opencode` : undefined)
  }
})

test("candidate environment does not inherit ambient OpenCode paths or credentials", async () => {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), "opencode-profile-env-")))
  directories.push(home)
  const result = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `
    import assert from 'node:assert/strict';
    import { candidateEnvironment } from ${JSON.stringify(path.join(import.meta.dir, "check.ts"))};
    import { app } from ${JSON.stringify(path.join(import.meta.dir, "index.ts"))};
    const env = candidateEnvironment(process.env.HOME, app + '/releases/2.2.1+moonug.plugins.3');
    assert(!JSON.stringify(env).includes('/foreign/'));
    assert(!('OPENCODE_PASSWORD' in env));
    assert(!('OPENCODE_CONFIG_CONTENT' in env));
    assert(!('OPENCODE_TEST_HOME' in env));
    assert(!('OPENAI_API_KEY' in env));
  `,
    ],
    {
      cwd: home,
      env: {
        HOME: home,
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        TMPDIR: home,
        OPENCODE_DATA_DIR: "/foreign/data",
        OPENCODE_STATE_DIR: "/foreign/state",
        OPENCODE_CACHE_DIR: "/foreign/cache",
        OPENCODE_CONFIG_DIR: "/foreign/config",
        OPENCODE_DB: "/foreign/database",
        OPENCODE_TEST_HOME: "/foreign/home",
        OPENCODE_CONFIG_CONTENT: "/foreign/config-content",
        OPENCODE_PASSWORD: "/foreign/password",
        OPENAI_API_KEY: "/foreign/key",
        XDG_CONFIG_HOME: "/foreign/xdg-config",
        XDG_DATA_HOME: "/foreign/xdg-data",
        XDG_STATE_HOME: "/foreign/xdg-state",
        XDG_CACHE_HOME: "/foreign/xdg-cache",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  expect(result.stderr.toString()).toBe("")
  expect(result.exitCode).toBe(0)
})

test.each([false, true])("source launcher preserves %s ambient XDG through a child shell", async (provided) => {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), "opencode-launcher-profile-")))
  directories.push(home)
  const bin = path.join(home, ".local/share/opencode2/current/host/bin")
  await mkdir(bin, { recursive: true })
  await writeFile(path.join(bin, "opencode"), "#!/bin/sh\nexec /bin/sh -c 'exec /usr/bin/env'\n", { mode: 0o700 })
  const ambient = Object.fromEntries(
    ["CONFIG", "DATA", "STATE", "CACHE"].map((name) => [`XDG_${name}_HOME`, path.join(home, `ambient/${name}`)]),
  )
  const sentinels = [
    ".config/opencode",
    ".local/share/opencode",
    ".local/state/opencode",
    ".cache/opencode",
    ...Object.values(ambient).map((directory) => path.relative(home, path.join(directory, "opencode"))),
  ]
  for (const directory of sentinels) {
    await mkdir(path.join(home, directory), { recursive: true })
    await writeFile(path.join(home, directory, "sentinel"), "V1 untouched")
  }
  const before = await Promise.all(sentinels.map((directory) => tree(path.join(home, directory))))
  const result = Bun.spawnSync(["/bin/sh", path.join(import.meta.dir, "../../install/launcher.sh")], {
    cwd: home,
    env: {
      HOME: home,
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      ...(provided ? ambient : {}),
      OPENCODE_DATA_DIR: "/foreign/data",
      OPENCODE_STATE_DIR: "/foreign/state",
      OPENCODE_CACHE_DIR: "/foreign/cache",
      OPENCODE_DB: "/foreign/database",
      OPENCODE_CONFIG_DIR: "/foreign/config",
      OPENCODE_CONFIG_CONTENT: "foreign",
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  expect(result.stderr.toString()).toBe("")
  expect(result.exitCode).toBe(0)
  const env = Object.fromEntries(
    result.stdout
      .toString()
      .trim()
      .split("\n")
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  )
  for (const [key, value] of Object.entries(ambient)) {
    if (provided) expect(env[key]).toBe(value)
    if (!provided) expect(env[key]).toBeUndefined()
  }
  expect(env.OPENCODE_CONFIG_CONTENT).toBeUndefined()
  expect(env.OPENCODE_CONFIG_DIR).toBe(path.join(home, ".config/opencode2"))
  expect(env.OPENCODE_DATA_DIR).toBe(path.join(home, ".local/share/opencode2/data/opencode"))
  expect(env.OPENCODE_STATE_DIR).toBe(path.join(home, ".local/state/opencode2/opencode"))
  expect(env.OPENCODE_CACHE_DIR).toBe(path.join(home, ".cache/opencode2/opencode"))
  expect(env.OPENCODE_DB).toBe(path.join(env.OPENCODE_DATA_DIR!, "opencode.db"))
  expect(await Promise.all(sentinels.map((directory) => tree(path.join(home, directory))))).toEqual(before)
})

test("PTY candidate tags retain earlier releases and reject non-exact plugins.3 paths", () => {
  const python = Bun.which("python3")
  expect(python).toBeTruthy()
  const result = Bun.spawnSync(
    [
      python!,
      "-c",
      `import pathlib, runpy, sys
probe = runpy.run_path(sys.argv[1])
root = pathlib.Path('/isolated/opencode2')
check = probe['candidate_version']
for tag, version in [('220', '2.2.0+moonug.plugins.1'), ('221', '2.2.1+moonug.plugins.1'), ('221-p2', '2.2.1+moonug.plugins.2'), ('221-p3', '2.2.1+moonug.plugins.3')]:
    for suffix in ['', '.staging']:
        assert check(str(root / 'releases' / (version + suffix)), root, tag) == version
for target, tag in [('/foreign/2.2.1+moonug.plugins.3', '221-p3'), (str(root / 'releases/2.2.1+moonug.plugins.3') + '/', '221-p3'), (str(root) + '/releases/../releases/2.2.1+moonug.plugins.3', '221-p3'), (str(root / 'releases/2.2.1+moonug.plugins.3'), '221-p4')]:
    try:
        check(target, root, tag)
    except AssertionError:
        continue
    raise AssertionError('accepted non-candidate')
`,
      path.join(import.meta.dir, "../220/tui-probe.py"),
    ],
    { stdout: "pipe", stderr: "pipe" },
  )
  expect(result.stderr.toString()).toBe("")
  expect(result.exitCode).toBe(0)
})

test("PTY fixture and reviewer options use the host's CLI plugin config", () => {
  const python = Bun.which("python3")!
  const result = Bun.spawnSync(
    [
      python,
      "-c",
      `import json, pathlib, runpy, sys, tempfile
probe = runpy.run_path(sys.argv[1])
with tempfile.TemporaryDirectory(prefix='profile-config-test-') as directory:
    root = pathlib.Path(directory)
    paths = ['/candidate/plugins/' + name for name in probe['plugins']]
    for phase in [1, 2]:
        probe['write_profile_config'](root, paths, root / 'fixture', {'experimental': {'todo': True}}, phase)
        assert (root / 'cli.json').exists(), 'TUI-only fixture was not configured in cli.json'
        server = json.loads((root / 'opencode.json').read_text())
        cli = json.loads((root / 'cli.json').read_text())
        assert server['plugins'] == paths, 'TUI-only fixture must not be a server plugin'
        assert cli['plugins'][-1] == {'package': str(root / 'fixture'), 'options': {'phase': phase}}
        reviewer = next(item for item in cli['plugins'] if isinstance(item, dict) and item['package'] == paths[-1])
        assert reviewer['options']['manualFallback'] is True and reviewer['options']['debug'] is True
        assert reviewer['options']['model'] == 'fixture/review-failure'
`,
      path.join(import.meta.dir, "../220/tui-probe.py"),
    ],
    { stdout: "pipe", stderr: "pipe" },
  )
  expect(result.stderr.toString()).toBe("")
  expect(result.exitCode).toBe(0)
})

test.each(["todo", "manual-deny", "manual-failure"])(
  "synthetic %s provider executes one todo step then completes",
  async (model) => {
    const body = { model, tools: [{ function: { name: "todowrite" } }], messages: [{ role: "user" }] }
    const response = profileReply(body)!
    expect(response.headers.get("content-type")).toBe("text/event-stream")
    const text = await response.text()
    const chunks = text
      .split("\n\n")
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(6)))
    const tool = chunks[0].choices[0].delta.tool_calls[0]
    expect(tool.function.name).toBe("todowrite")
    expect(JSON.parse(tool.function.arguments)).toEqual({
      todos: [{ content: "Synthetic acceptance todo", status: "completed" }],
    })
    expect(chunks[1].choices[0].finish_reason).toBe("tool_calls")
    expect(text).toEndWith("data: [DONE]\n\n")
    const resumed = await profileReply({ ...body, messages: [...body.messages, { role: "tool" }] })!.text()
    expect(resumed).toContain("Todo fixture completed")
    expect(resumed).not.toContain('"tool_calls"')
  },
)

test("synthetic reviewer denies or returns invalid JSON without offering tools; older fixtures fall through", async () => {
  const text = await profileReply({ model: "manual-deny", messages: [] })!.text()
  const chunk = JSON.parse(text.split("\n\n")[0]!.slice(6))
  expect(JSON.parse(chunk.choices[0].delta.content)).toEqual({
    decision: "deny",
    reasonCode: "fixture_deny",
    reason: "Synthetic fixture denial",
  })
  for (const model of ["review-failure", "manual-failure"]) {
    const response = await profileReply({ model, tools: [], messages: [] })!.text()
    expect(response).toContain("invalid reviewer JSON")
    expect(response).not.toContain('"tool_calls"')
  }
  for (const model of ["echo", "reviewer", "question-plain-1", "question-masked-3"])
    expect(profileReply({ model, messages: [] })).toBeUndefined()
  expect(() => profileReply({ model: "manual-deny", messages: [], tools: [{ function: { name: "shell" } }] })).toThrow(
    "Unexpected profile fixture tools",
  )
})

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

function execute(file: string, sql: string) {
  const db = new Database(file)
  try {
    db.exec(sql)
  } finally {
    db.close()
  }
}

async function fixture() {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), "opencode-upgrade-221-test-")))
  directories.push(home)
  const root = path.join(home, ".local/share/opencode2")
  const oldRelease = path.join(root, "releases", previousVersion)
  const newRelease = path.join(root, "releases", version)
  const config = path.join(home, ".config/opencode2")
  const state = path.join(home, ".local/state/opencode2")
  for (const directory of [
    oldRelease,
    newRelease,
    config,
    state,
    path.join(root, "backups"),
    path.join(root, "data/opencode"),
  ])
    await mkdir(directory, { recursive: true })
  const database = path.join(root, "data/opencode/opencode.db")
  execute(
    database,
    `
    CREATE TABLE migration (id TEXT PRIMARY KEY,time_completed INTEGER NOT NULL);
    INSERT INTO migration VALUES ('old',1),('20261025123711_blob',2),('20261025154125_drop_session_pending',3);
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY,time_suspended INTEGER,time_compacting INTEGER);
    INSERT INTO session_v2 VALUES ('session',NULL,NULL);
    CREATE TABLE session_inbox (id TEXT PRIMARY KEY);
    CREATE TABLE message (id TEXT PRIMARY KEY,text TEXT);
    INSERT INTO message VALUES ('original','before');
    CREATE TABLE blob (id TEXT PRIMARY KEY,bytes BLOB);
    INSERT INTO blob VALUES ('blob',X'001122FF');
    CREATE TABLE blob_ref (id TEXT PRIMARY KEY,blob_id TEXT REFERENCES blob(id));
    INSERT INTO blob_ref VALUES ('ref','blob');
  `,
  )
  const candidate = path.join(home, "candidate.db")
  await copyFile(database, candidate)
  const source = await Bun.file(
    path.join(host, "packages/core/src/database/migration/20261026223005_schedule.ts"),
  ).text()
  const statements = [...source.matchAll(/tx\.run\(\s*`((?:\\[\s\S]|[^`])*)`\s*,?\s*\)/g)]
  expect(statements).toHaveLength(3)
  for (const statement of statements) execute(candidate, statement[1]!.replace(/\\`/g, "`"))
  execute(candidate, "INSERT INTO migration VALUES ('20261026223005_schedule',4)")
  const current = path.join(root, "current")
  await symlink(path.relative(root, oldRelease), current)
  const previous = {
    id: crypto.randomUUID(),
    directory: path.join(root, `backups/upgrade-220-${crypto.randomUUID()}`),
    version: previousVersion,
    phase: "activated",
  }
  await writeFile(path.join(root, "upgrade-220.json"), JSON.stringify(previous))
  return {
    home,
    root,
    config,
    state,
    database,
    candidate,
    current,
    oldRelease,
    newRelease,
    previous,
    before: databaseFingerprint(database),
    after: databaseFingerprint(candidate),
  }
}

async function child(input: Awaited<ReturnType<typeof fixture>>, args: string[]) {
  const running = Bun.spawn([process.execPath, ...args], {
    env: {
      HOME: input.home,
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      TMPDIR: input.home,
      XDG_CONFIG_HOME: path.join(input.home, ".config"),
      XDG_DATA_HOME: path.join(input.home, ".local/share"),
      XDG_STATE_HOME: path.join(input.home, ".local/state"),
      XDG_CACHE_HOME: path.join(input.home, ".cache"),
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

test.each([
  ["valid", ""],
  ["wrong ID", "UPDATE migration SET id='wrong' WHERE id='20261026223005_schedule'"],
  ["extra ID", "INSERT INTO migration VALUES ('extra',5)"],
  ["missing index", "DROP INDEX schedule_due_idx"],
  ["wrong index", "DROP INDEX schedule_due_idx; CREATE INDEX schedule_due_idx ON schedule(status)"],
  ["old timestamp", "UPDATE migration SET time_completed=9 WHERE id='old'"],
  ["old content", "UPDATE message SET text='changed'"],
  ["blob content", "UPDATE blob SET bytes=X'FF'"],
  ["blob reference", "DELETE FROM blob_ref"],
  ["pending returned", "CREATE TABLE session_pending (id TEXT)"],
  [
    "scheduled work",
    "INSERT INTO schedule (id,action,\"when\",tz,time_created,time_updated) VALUES ('job','{}','{}','UTC',1,1)",
  ],
])("exact pinned schedule migration verification: %s", async (name, sql) => {
  const input = await fixture()
  expect(migrations.map((migration) => migration.id)).toEqual(["20261026223005_schedule"])
  expect(input.before.session_pending).toBeUndefined()
  expect(input.before.blob!.rows).toBe(1)
  expect(input.before.blob_ref!.rows).toBe(1)
  if (sql) execute(input.candidate, sql)
  const candidate = databaseFingerprint(input.candidate)
  if (name === "valid") {
    expect(() => verifyMigration(input.database, input.candidate)).not.toThrow()
    expect(candidate.schedule!.rows).toBe(0)
    expect(candidate.blob).toEqual(input.before.blob)
    expect(candidate.blob_ref).toEqual(input.before.blob_ref)
  } else expect(() => verifyMigration(input.database, input.candidate)).toThrow()
  expect(databaseFingerprint(input.candidate)).toEqual(candidate)
  expect(databaseFingerprint(input.database)).toEqual(input.before)
})

test.each(["pending", "missing-marker", "already-migrated"])("rejects invalid baseline: %s", async (mutation) => {
  const input = await fixture()
  if (mutation === "pending") execute(input.database, "CREATE TABLE session_pending (id TEXT)")
  if (mutation === "missing-marker")
    execute(input.database, "DELETE FROM migration WHERE id='20261025154125_drop_session_pending'")
  if (mutation === "already-migrated") await copyFile(input.candidate, input.database)
  expect(() => verifyMigration(input.database, input.candidate)).toThrow()
  await expect(beginOperation(input.root, migration)).rejects.toThrow()
  expect(await Bun.file(path.join(input.root, "migration.lock")).exists()).toBe(false)
})

test.each(["preparing", "switching", "foreign-current"])(
  "admission refuses %s before recording or marking",
  async (phase) => {
    const input = await fixture()
    if (phase === "foreign-current") {
      await unlink(input.current)
      await symlink(path.relative(input.root, input.newRelease), input.current)
    } else await writeFile(path.join(input.root, "upgrade-220.json"), JSON.stringify({ ...input.previous, phase }))
    const previous = await Bun.file(path.join(input.root, "upgrade-220.json")).text()
    await expect(beginOperation(input.root, migration)).rejects.toThrow()
    expect(await Bun.file(path.join(input.root, "migration.lock")).exists()).toBe(false)
    expect(await Bun.file(path.join(input.root, "upgrade-221.json")).exists()).toBe(false)
    expect(await Bun.file(path.join(input.root, "upgrade-220.json")).text()).toBe(previous)
    expect(databaseFingerprint(input.database)).toEqual(input.before)
  },
)

test("221 admission uses the 220 coordinator across processes", async () => {
  const input = await fixture()
  const unlock = await coordinator(input.root)
  try {
    const result = await child(input, [path.join(import.meta.dir, "index.ts"), "--activate"])
    expect(result.code).toBe(1)
    expect(await Bun.file(path.join(input.root, "upgrade-221.json")).exists()).toBe(false)
    expect(await Bun.file(path.join(input.root, "migration.lock")).exists()).toBe(false)
  } finally {
    unlock()
  }
  const guard = await beginOperation(input.root, migration)
  guard.close()
  expect((await readOperation(input.root, migration)).phase).toBe("preparing")
  expect(await Bun.file(path.join(input.root, "upgrade-220.json")).json()).toEqual(input.previous)
})

test.each(["activated", "restored"])(
  "failed activation preserves a %s 220 operation and removes its marker",
  async (phase) => {
    const input = await fixture()
    const previous = { ...input.previous, phase }
    await writeFile(path.join(input.root, "upgrade-220.json"), JSON.stringify(previous))
    const result = await child(input, [path.join(import.meta.dir, "index.ts"), "--activate"])
    expect(result.code).toBe(1)
    expect((await readOperation(input.root, migration)).phase).toBe("restored")
    expect(await Bun.file(path.join(input.root, "migration.lock")).exists()).toBe(false)
    expect(await Bun.file(path.join(input.root, "upgrade-220.json")).json()).toEqual(previous)
    expect(await realpath(input.current)).toBe(input.oldRelease)
    expect(databaseFingerprint(input.database)).toEqual(input.before)
  },
)

test("220 rollback refuses a 221 current release without leaving a marker", async () => {
  const input = await fixture()
  await unlink(input.current)
  await symlink(path.relative(input.root, input.newRelease), input.current)
  const result = await child(input, [path.join(import.meta.dir, "../220/index.ts"), "--rollback"])
  expect(result.code).toBe(1)
  expect(result.stderr).toContain("Current release changed independently")
  expect(await Bun.file(path.join(input.root, "migration.lock")).exists()).toBe(false)
  expect(await Bun.file(path.join(input.root, "upgrade-220.json")).json()).toEqual(input.previous)
  expect(databaseFingerprint(input.database)).toEqual(input.before)
  expect(await realpath(input.current)).toBe(input.newRelease)
})

test.each(["installed", "missing", "data", "schema"])(
  "CLI rollback preserves and recovers %s state",
  async (position) => {
    const input = await fixture()
    const guard = await beginOperation(input.root, migration)
    const directory = guard.operation.directory
    await mkdir(path.join(directory, "work"), { recursive: true })
    const trial = { ...input, directory, candidate: path.join(directory, "work/candidate.db") }
    await copyFile(input.candidate, trial.candidate)
    await copyFile(input.database, path.join(input.root, "data/opencode/ensemble.db"))
    await writeFile(path.join(input.config, "opencode.json"), "{}", { mode: 0o600 })
    await writeFile(
      path.join(directory, "report.json"),
      JSON.stringify({
        version,
        phase: "rehearsed",
        directory,
        candidate: trial.candidate,
        oldRelease: input.oldRelease,
        ensemble: input.before,
        config: await tree(input.config),
        state: await tree(input.state),
        configJSON: await hashFile(path.join(input.config, "opencode.json")),
      }),
    )
    await writeFile(path.join(directory, "installation.json"), '{"version":"old-fixture"}')
    await writeFile(path.join(directory, "README.md"), "old instructions")
    await writeFile(path.join(input.root, "installation.json"), '{"version":"new-fixture"}')
    await writeFile(path.join(input.root, "README.md"), "new instructions")
    try {
      await switchPair(trial)
    } finally {
      guard.close()
    }
    if (position === "missing") await rename(input.database, path.join(directory, "interrupted.db"))
    if (position === "data") execute(input.database, "INSERT INTO message VALUES ('new','new work')")
    if (position === "schema") execute(input.database, "CREATE INDEX user_index ON message(text)")
    const changed = databaseFingerprint(
      position === "missing" ? path.join(directory, "interrupted.db") : input.database,
    )
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await child(input, [path.join(import.meta.dir, "index.ts"), "--rollback"])
      if (position === "data" || position === "schema") {
        expect(result.code).toBe(1)
        expect(result.stderr).toContain("New V2 changes preserved")
        expect(databaseFingerprint(input.database)).toEqual(changed)
        expect(await realpath(input.current)).toBe(input.newRelease)
        expect(await Bun.file(path.join(input.root, "migration.lock")).exists()).toBe(true)
        expect(await Bun.file(path.join(input.root, "README.md")).text()).toBe("new instructions")
        const preserved = (await readdir(directory)).filter((name) => name.startsWith("post-upgrade-"))
        expect(preserved.length).toBeGreaterThan(0)
        for (const file of preserved) expect(databaseFingerprint(path.join(directory, file))).toEqual(changed)
      } else {
        expect(result.stderr).toBe("")
        expect(result.code).toBe(0)
        expect((await readOperation(input.root, migration)).phase).toBe("restored")
        expect(await Bun.file(path.join(input.root, "migration.lock")).exists()).toBe(false)
        expect(databaseFingerprint(input.database)).toEqual(input.before)
        expect(await realpath(input.current)).toBe(input.oldRelease)
        expect(await Bun.file(path.join(input.root, "installation.json")).json()).toEqual({ version: "old-fixture" })
        expect(await Bun.file(path.join(input.root, "README.md")).text()).toBe("old instructions")
      }
      expect(databaseFingerprint(path.join(directory, "previous.db"))).toEqual(input.before)
      expect(await Bun.file(path.join(input.root, "upgrade-220.json")).json()).toEqual(input.previous)
    }
  },
)

test.each([
  ["native", "@opencode/ai/providers/openai", true],
  ["legacy", "@opencode/ai/providers/google-vertex-chat", true],
  ["AI SDK", "@ai-sdk/openai", true],
  ["prefixed AI SDK", "aisdk:@ai-sdk/anthropic", true],
  ["unresolved prefix", "aisdk:@opencode/ai/providers/openai", false],
  ["unrecognized AI SDK", "aisdk:@fixture/not-a-package", false],
  ["third party", "@fixture/not-a-package", false],
  ["missing native", "@opencode/ai/providers/not-a-provider", false],
] as const)(
  "provider and model packages: %s",
  async (_name, packageName, accepted) => {
    const input = await fixture()
    for (const location of ["provider", "model"]) {
      const settings = {
        providers: {
          fixture: {
            ...(location === "provider" ? { package: packageName } : { models: { fixture: { package: packageName } } }),
            settings: { apiKey: "private-fixture-secret", baseURL: "https://secret.invalid" },
          },
        },
      }
      const script = `import assert from 'node:assert/strict';
      import { assertProviderPackages } from ${JSON.stringify(path.join(import.meta.dir, "index.ts"))};
      const settings = JSON.parse(process.argv[1]); const before = JSON.stringify(settings);
      try { await assertProviderPackages(settings); console.log('accepted') }
      catch (error) { console.error(error.message); process.exitCode = 1 }
      assert.equal(JSON.stringify(settings), before);`
      const result = await child(input, ["-e", script, JSON.stringify(settings)])
      expect(result.code).toBe(accepted ? 0 : 1)
      expect(result.stdout).toBe(accepted ? "accepted\n" : "")
      expect(result.stderr).not.toContain("private-fixture-secret")
      expect(result.stderr).not.toContain("secret.invalid")
      if (!accepted) expect(result.stderr).toContain("Unsupported copied provider or model package")
    }
  },
  30_000,
)

test("legacy provider field is refused without exposing or rewriting copied settings", async () => {
  const input = await fixture()
  const script = `import assert from 'node:assert/strict';
    import { assertProviderPackages } from ${JSON.stringify(path.join(import.meta.dir, "index.ts"))};
    const settings = { provider: { fixture: { apiKey: 'private-fixture-secret' } } };
    const before = JSON.stringify(settings);
    await assert.rejects(assertProviderPackages(settings), { message: 'Invalid copied provider configuration' });
    assert.equal(JSON.stringify(settings), before);
    for (const empty of [{}, { providers: {} }, { providers: { fixture: { models: { fixture: {} } } } }]) {
      const snapshot = JSON.stringify(empty);
      await assertProviderPackages(empty);
      assert.equal(JSON.stringify(empty), snapshot);
    }`
  const result = await child(input, ["-e", script])
  expect(result).toEqual({ code: 0, stdout: "", stderr: "" })
})

test("rehearsal refuses additional JSONC before starting a candidate and preserves the original profile", async () => {
  const input = await fixture()
  await mkdir(path.join(input.newRelease, "host"))
  await mkdir(path.join(input.newRelease, "plugins"))
  await writeFile(
    path.join(input.newRelease, "manifest.json"),
    JSON.stringify({
      version,
      upstream,
      files: await inventory(input.newRelease),
    }),
  )
  await copyFile(input.database, path.join(input.root, "data/opencode/ensemble.db"))
  await writeFile(path.join(input.config, "opencode.json"), "{}", { mode: 0o600 })
  await writeFile(
    path.join(input.config, "opencode.jsonc"),
    '{"providers":{"fixture":{"package":"private-invalid"}}}',
    { mode: 0o600 },
  )
  await writeFile(path.join(input.root, "installation.json"), "{}")
  await writeFile(path.join(input.root, "README.md"), "original instructions")
  const original = await tree(input.config)
  const result = await child(input, [path.join(import.meta.dir, "index.ts"), "--rehearse"])
  expect(result.code).toBe(1)
  expect(result.stderr).toContain("Additional copied JSONC configuration requires validation")
  expect(result.stderr).not.toContain("private-invalid")
  expect(await tree(input.config)).toEqual(original)
  expect(databaseFingerprint(input.database)).toEqual(input.before)
  expect(await realpath(input.current)).toBe(input.oldRelease)
  expect(await Bun.file(path.join(input.root, "upgrade-220.json")).json()).toEqual(input.previous)
  expect(await Bun.file(path.join(input.root, "migration.lock")).exists()).toBe(false)
})
