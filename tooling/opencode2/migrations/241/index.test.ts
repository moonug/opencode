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
import { optionalSource } from "../../lib/source"
import { switchPair } from "../../lib/switch"
import { migration, migrations, stopForeignServices, upstream, verifyMigration, version } from "./index"
import { candidateEnvironment, candidateVersion, profileReply, start, verify } from "./check"

const directories: string[] = []
const host = optionalSource("241")
const sourceAvailable = host !== undefined
const previousVersion = "2.2.1+moonug.effect-stack.1"

test.each([
  [version, ""],
  [version, ".staging"],
])("candidate allowlist accepts %s%s", (candidate, suffix) => {
  expect(candidateVersion(path.join(app, "releases", candidate + suffix))).toBe(candidate)
})

test.each([
  "/foreign/2.4.1+moonug.effect-stack.1",
  `${app}/releases/../releases/2.4.1+moonug.effect-stack.1`,
  `${app}/releases/2.4.1+moonug.effect-stack.2`,
  `${app}/releases/2.4.1+moonug.effect-stack.1/`,
  `${app}/releases/2.2.1+moonug.effect-stack.1`,
  `${app}/releases/2.4.1+moonug.effect-stack.1.staging/`,
])("candidate rejects %s before filesystem or process startup", async (target) => {
  expect(() => candidateVersion(target)).toThrow("Only the upgrade candidate may run")
  await expect(start({ target })).rejects.toThrow("Only the upgrade candidate may run")
  await expect(verify(target)).rejects.toThrow("Only the upgrade candidate may run")
})

test("candidate environment is explicit and keeps the ambient profile roots", () => {
  const home = "/isolated/fixture"
  const env = candidateEnvironment(home, path.join(app, "releases", version))
  expect(env.HOME).toBe(home)
  expect(env.PATH).toBe("/usr/bin:/bin:/usr/sbin:/sbin")
  expect(env).not.toHaveProperty("OPENCODE_CONFIG_CONTENT")
  expect(env).not.toHaveProperty("OPENCODE_TEST_HOME")
  for (const key of ["DATA", "STATE", "CACHE"] as const) {
    const directory = key.toLowerCase()
    expect(env[`XDG_${key}_HOME`]).toBe(`${home}/ambient/${directory}`)
    expect(env[`OPENCODE_${key}_DIR`]).toBe(`${home}/${directory}/opencode`)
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
    const env = candidateEnvironment(process.env.HOME, app + '/releases/2.4.1+moonug.effect-stack.1');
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

/** The post-221 schema the live database carries, with the nine upstream migrations to apply. */
const baseline = `
CREATE TABLE migration (id TEXT PRIMARY KEY,time_completed INTEGER NOT NULL);
INSERT INTO migration VALUES ('old',1),('20261025123711_blob',2),('20261025154125_drop_session_pending',3),('20261026223005_schedule',4),('20261031155307_session_agent_models',5);
CREATE TABLE session_v2 (id TEXT PRIMARY KEY,project_id TEXT NOT NULL,directory TEXT NOT NULL,title TEXT,agent TEXT,model TEXT,agent_models TEXT,metadata TEXT,permissions TEXT,cost REAL,tokens_input INTEGER,tokens_output INTEGER,tokens_reasoning INTEGER,tokens_cache_read INTEGER,tokens_cache_write INTEGER,time_created INTEGER NOT NULL,time_updated INTEGER NOT NULL,time_compacting INTEGER,time_suspended INTEGER);
INSERT INTO session_v2 VALUES ('session','project','/tmp/project','Title','build','openai/gpt',NULL,NULL,NULL,0,0,0,0,0,0,1,1,NULL,NULL);
CREATE TABLE session_message (id TEXT PRIMARY KEY,session_id TEXT NOT NULL,type TEXT NOT NULL,seq INTEGER NOT NULL,time_created INTEGER NOT NULL,time_updated INTEGER NOT NULL,data TEXT NOT NULL);
INSERT INTO session_message VALUES ('message','session','assistant',1,1,1,'{}');
CREATE TABLE session_inbox (id TEXT PRIMARY KEY,session_id TEXT NOT NULL,type TEXT NOT NULL,seq INTEGER NOT NULL,time_created INTEGER NOT NULL);
CREATE TABLE kv (key TEXT PRIMARY KEY,value TEXT NOT NULL,time_created INTEGER NOT NULL,time_updated INTEGER NOT NULL);
INSERT INTO kv VALUES ('kept','{"keep":true}',1,1),('job.background/one','{"notificationID":"note","id":"job","recovery":{"sessionID":"session","kind":"command","command":"run"},"status":"pending"}',1,1);
CREATE TABLE schedule (id TEXT PRIMARY KEY,session_id TEXT,name TEXT,action TEXT NOT NULL,"when" TEXT NOT NULL,tz TEXT NOT NULL,status TEXT DEFAULT 'active' NOT NULL,next_due_at INTEGER,ends_at INTEGER,remaining_runs INTEGER,run_count INTEGER DEFAULT 0 NOT NULL,last_fired_at INTEGER,last_message_id TEXT,last_outcome TEXT,retry_at INTEGER,time_created INTEGER NOT NULL,time_updated INTEGER NOT NULL);
INSERT INTO schedule VALUES ('sch_job','session','Job','{"prompt":"run"}','{"type":"every","every":"1h"}','UTC','active',1700000000000,NULL,NULL,0,NULL,NULL,NULL,NULL,1,1);
`

async function fixture() {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), "opencode-upgrade-241-test-")))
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
  execute(database, baseline)
  const candidate = path.join(home, "candidate.db")
  await copyFile(database, candidate)
  for (const migration of migrations)
    for (const statement of migration.sql) execute(candidate, statement)
  for (const migration of migrations)
    execute(candidate, `INSERT INTO migration VALUES ('${migration.id}',${10 + migrations.indexOf(migration)})`)
  const current = path.join(root, "current")
  await symlink(path.relative(root, oldRelease), current)
  const previous = {
    id: crypto.randomUUID(),
    directory: path.join(root, `backups/upgrade-221-${crypto.randomUUID()}`),
    version: previousVersion,
    phase: "activated",
  }
  await writeFile(path.join(root, "upgrade-221.json"), JSON.stringify(previous))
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

test("the candidate pins exactly nine upstream migrations in order", async () => {
  const input = await fixture()
  expect(migrations.map((migration) => migration.id)).toEqual([
    "20261029002625_session_part",
    "20261029073502_session_time_busy",
    "20261029165540_schedule_checks",
    "20261030054400_job",
    "20261116043204_automation",
    "20261116181958_automation_event_position",
    "20261116213417_automation_active_index",
    "20261119211416_machine",
    "20261120004954_machine-key",
  ])
  const journal = new Database(input.candidate, { readonly: true })
  try {
    const rows = journal.query<{ id: string }, []>("SELECT id FROM migration ORDER BY id").all()
    expect(rows.filter((row) => !["old", "20261025123711_blob", "20261025154125_drop_session_pending", "20261026223005_schedule", "20261031155307_session_agent_models"].includes(row.id)).map((row) => row.id)).toEqual(migrations.map((migration) => migration.id))
  } finally {
    journal.close()
  }
  expect(() => verifyMigration(input.database, input.candidate)).not.toThrow()
})

test.each([
  ["valid", ""],
  ["wrong ID", "UPDATE migration SET id='wrong' WHERE id='20261029002625_session_part'"],
  ["extra ID", "INSERT INTO migration VALUES ('extra',99)"],
  ["missing index", "DROP INDEX session_part_session_message_idx"],
  ["wrong index", "DROP INDEX session_part_session_message_idx; CREATE INDEX session_part_session_message_idx ON session_part(ordinal)"],
  ["old timestamp", "UPDATE migration SET time_completed=9 WHERE id='old'"],
  ["old content", "UPDATE session_message SET data='{\"changed\":true}'"],
  ["session row", "UPDATE session_v2 SET title='changed'"],
  ["busy column", "UPDATE session_v2 SET time_busy=1"],
  ["kept key", "UPDATE kv SET value='{\"keep\":false}' WHERE key='kept'"],
  ["job row", "DELETE FROM job"],
  ["automation row", "DELETE FROM automation"],
])("exact pinned migration verification: %s", async (name, sql) => {
  const input = await fixture()
  if (sql) execute(input.candidate, sql)
  const candidate = databaseFingerprint(input.candidate)
  if (name === "valid") {
    expect(() => verifyMigration(input.database, input.candidate)).not.toThrow()
    expect(candidate.session_part!.rows).toBe(0)
    expect(candidate.automation!.rows).toBe(1)
    expect(candidate.job!.rows).toBe(1)
    expect(candidate.machine!.rows).toBe(0)
  } else expect(() => verifyMigration(input.database, input.candidate)).toThrow()
  expect(databaseFingerprint(input.candidate)).toEqual(candidate)
  expect(databaseFingerprint(input.database)).toEqual(input.before)
})

test.each(["missing-schedule-marker", "missing-agent-models-marker"])(
  "rejects an invalid baseline: %s",
  async (mutation) => {
    const input = await fixture()
    if (mutation === "missing-schedule-marker")
      execute(input.database, "DELETE FROM migration WHERE id='20261026223005_schedule'")
    if (mutation === "missing-agent-models-marker")
      execute(input.database, "DELETE FROM migration WHERE id='20261031155307_session_agent_models'")
    expect(() => verifyMigration(input.database, input.candidate)).toThrow()
    await expect(beginOperation(input.root, migration)).rejects.toThrow()
    expect(await Bun.file(path.join(input.root, "migration.lock")).exists()).toBe(false)
  },
)

test("accepts the already migrated live baseline", async () => {
  const input = await fixture()
  await copyFile(input.candidate, input.database)
  expect(() => verifyMigration(input.database, input.candidate)).not.toThrow()
})

test("migration verification supports FTS5 shadow tables", async () => {
  const input = await fixture()
  execute(input.database, "CREATE VIRTUAL TABLE session_search USING fts5(title)")
  execute(input.candidate, "CREATE VIRTUAL TABLE session_search USING fts5(title)")
  expect(() => verifyMigration(input.database, input.candidate)).not.toThrow()
})

test.each(["preparing", "switching", "foreign-current"])(
  "admission refuses %s before recording or marking",
  async (phase) => {
    const input = await fixture()
    if (phase === "foreign-current") {
      await unlink(input.current)
      await symlink(path.relative(input.root, input.newRelease), input.current)
    } else await writeFile(path.join(input.root, "upgrade-221.json"), JSON.stringify({ ...input.previous, phase }))
    const previous = await Bun.file(path.join(input.root, "upgrade-221.json")).text()
    await expect(beginOperation(input.root, migration)).rejects.toThrow()
    expect(await Bun.file(path.join(input.root, "migration.lock")).exists()).toBe(false)
    expect(await Bun.file(path.join(input.root, "upgrade-241.json")).exists()).toBe(false)
    expect(await Bun.file(path.join(input.root, "upgrade-221.json")).text()).toBe(previous)
    expect(databaseFingerprint(input.database)).toEqual(input.before)
  },
)

test("241 admission uses the 220 coordinator across processes", async () => {
  const input = await fixture()
  const unlock = await coordinator(input.root)
  try {
    const result = await child(input, [path.join(import.meta.dir, "index.ts"), "--activate"])
    expect(result.code).toBe(1)
    expect(await Bun.file(path.join(input.root, "upgrade-241.json")).exists()).toBe(false)
    expect(await Bun.file(path.join(input.root, "migration.lock")).exists()).toBe(false)
  } finally {
    unlock()
  }
  const guard = await beginOperation(input.root, migration)
  guard.close()
  expect((await readOperation(input.root, migration)).phase).toBe("preparing")
  expect(await Bun.file(path.join(input.root, "upgrade-221.json")).json()).toEqual(input.previous)
})

test.each(["activated", "restored"])(
  "failed activation preserves a %s 221 operation and removes its marker",
  async (phase) => {
    const input = await fixture()
    const previous = { ...input.previous, phase }
    await writeFile(path.join(input.root, "upgrade-221.json"), JSON.stringify(previous))
    const result = await child(input, [path.join(import.meta.dir, "index.ts"), "--activate"])
    expect(result.code).toBe(1)
    expect((await readOperation(input.root, migration)).phase).toBe("restored")
    expect(await Bun.file(path.join(input.root, "migration.lock")).exists()).toBe(false)
    expect(await Bun.file(path.join(input.root, "upgrade-221.json")).json()).toEqual(previous)
    expect(await realpath(input.current)).toBe(input.oldRelease)
    expect(databaseFingerprint(input.database)).toEqual(input.before)
  },
)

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
    if (position === "data") execute(input.database, "INSERT INTO session_message VALUES ('new','session','user',2,2,2,'{}')")
    if (position === "schema") execute(input.database, "CREATE INDEX user_index ON session_message(seq)")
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
      expect(await Bun.file(path.join(input.root, "upgrade-221.json")).json()).toEqual(input.previous)
    }
  },
)

test.skipIf(!sourceAvailable).each([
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
  expect(await Bun.file(path.join(input.root, "upgrade-221.json")).json()).toEqual(input.previous)
  expect(await Bun.file(path.join(input.root, "migration.lock")).exists()).toBe(false)
})

test.skipIf(!host)("the build checkout and the pinned upstream commit are the ones the release was built from", async () => {
  const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: host!, stdout: "pipe", stderr: "pipe" })
  expect(head.exitCode).toBe(0)
  expect(head.stdout.toString().trim()).toBe(upstream)
})

test("stopForeignServices kills foreign serve --service processes and keeps the target's", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "upgrade-241-service-"))
  directories.push(dir)
  const old = path.join(dir, "releases", "old")
  const target = path.join(dir, "releases", "target")
  await mkdir(path.join(old, "host/bin"), { recursive: true })
  await mkdir(path.join(target, "host/bin"), { recursive: true })
  // yes runs until killed, so the fake binaries stay up long enough for ps to see them.
  await symlink("/usr/bin/yes", path.join(old, "host/bin/opencode"))
  await symlink("/usr/bin/yes", path.join(target, "host/bin/opencode"))
  const foreign = Bun.spawn([path.join(old, "host/bin/opencode"), "serve", "--service"], { stdout: "ignore" })
  const kept = Bun.spawn([path.join(target, "host/bin/opencode"), "serve", "--service"], { stdout: "ignore" })
  await stopForeignServices(target)
  await foreign.exited
  expect(() => process.kill(kept.pid, 0)).not.toThrow()
  kept.kill("SIGKILL")
})
