import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { databaseFingerprint } from "../../lib/database"
import { runMigrationCommand } from "../../lib/cli"
import { app } from "../../lib/paths"
import { source } from "../../lib/source"

export { app }
import type { Migration, Settings } from "../../lib/types"
import { migration as first } from "../220"
import { migration as previous } from "../221"

export const version = "2.4.1+moonug.effect-stack.1"
export const upstream = "6f0514052a3c859894ad01bb14cc14dda1e44b96"
export const host = () => source("241")
const previousVersion = "2.2.1+moonug.effect-stack.1"
export const pluginPaths = [
  "planning",
  "ponytail/package/.opencode/plugins",
  "ensemble",
  "agterm/opencode-v2",
  "vibeguard",
  "direnv",
  "auto-permissions",
]
export const expected = [
  "opencode-plan-review",
  "ponytail",
  "ensemble",
  "agterm.status",
  "opencode-vibeguard",
  "opencode-direnv",
  "opencode.auto-permissions.server",
]

export const migrations = [
  {
    id: "20261029002625_session_part",
    sql: [
      `
        CREATE TABLE \`session_part\` (
          \`message_id\` text NOT NULL,
          \`session_id\` text NOT NULL,
          \`ordinal\` integer NOT NULL,
          \`type\` text NOT NULL,
          \`call_id\` text,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL,
          \`data\` text NOT NULL,
          CONSTRAINT \`session_part_pk\` PRIMARY KEY(\`message_id\`, \`ordinal\`),
          CONSTRAINT \`fk_session_part_message_id_session_message_id_fk\` FOREIGN KEY (\`message_id\`) REFERENCES \`session_message\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_session_part_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `,
      `CREATE INDEX \`session_part_session_message_idx\` ON \`session_part\` (\`session_id\`,\`message_id\`,\`ordinal\`);`,
    ],
  },
  {
    id: "20261029073502_session_time_busy",
    sql: [
      `ALTER TABLE \`session_v2\` ADD \`time_busy\` integer;`,
    ],
  },
  {
    id: "20261029165540_schedule_checks",
    sql: [
      `ALTER TABLE \`schedule\` ADD \`check\` text;`,
      `ALTER TABLE \`schedule\` ADD \`checks\` integer DEFAULT 0 NOT NULL;`,
      `ALTER TABLE \`schedule\` ADD \`failures\` integer DEFAULT 0 NOT NULL;`,
      `ALTER TABLE \`schedule\` ADD \`state\` text;`,
    ],
  },
  {
    id: "20261030054400_job",
    sql: [
      `
        CREATE TABLE \`job\` (
          \`notification_id\` text PRIMARY KEY,
          \`id\` text NOT NULL,
          \`session_id\` text NOT NULL,
          \`child_session_id\` text,
          \`kind\` text NOT NULL,
          \`title\` text,
          \`status\` text NOT NULL,
          \`output\` text,
          \`error\` text,
          \`recovery\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `,
      `CREATE INDEX \`job_session_idx\` ON \`job\` (\`session_id\`);`,
      `CREATE INDEX \`job_child_session_idx\` ON \`job\` (\`child_session_id\`);`,
      `CREATE INDEX \`job_id_idx\` ON \`job\` (\`id\`);`,
      `
        INSERT OR IGNORE INTO \`job\` (
          \`notification_id\`, \`id\`, \`session_id\`, \`child_session_id\`, \`kind\`, \`title\`,
          \`status\`, \`output\`, \`error\`, \`recovery\`, \`time_created\`, \`time_updated\`
        )
        SELECT
          json_extract(\`value\`, '$.notificationID'),
          json_extract(\`value\`, '$.id'),
          COALESCE(json_extract(\`value\`, '$.recovery.sessionID'), json_extract(\`value\`, '$.recovery.parentSessionID')),
          json_extract(\`value\`, '$.recovery.childSessionID'),
          json_extract(\`value\`, '$.recovery.kind'),
          COALESCE(
            json_extract(\`value\`, '$.recovery.command'),
            json_extract(\`value\`, '$.recovery.description'),
            json_extract(\`value\`, '$.recovery.path')
          ),
          json_extract(\`value\`, '$.status'),
          json_extract(\`value\`, '$.output'),
          json_extract(\`value\`, '$.error'),
          json_extract(\`value\`, '$.recovery'),
          \`time_created\`,
          \`time_updated\`
        FROM \`kv\`
        WHERE \`key\` LIKE 'job.background/%'
          AND json_extract(\`value\`, '$.notificationID') IS NOT NULL
          AND json_extract(\`value\`, '$.id') IS NOT NULL
          AND COALESCE(json_extract(\`value\`, '$.recovery.sessionID'), json_extract(\`value\`, '$.recovery.parentSessionID')) IS NOT NULL;
      `,
      `DELETE FROM \`kv\` WHERE \`key\` LIKE 'job.background/%';`,
    ],
  },
  {
    id: "20261116043204_automation",
    sql: [
      `
        CREATE TABLE \`automation\` (
          \`id\` text PRIMARY KEY,
          \`project_id\` text NOT NULL,
          \`session_id\` text,
          \`directory\` text NOT NULL,
          \`name\` text NOT NULL,
          \`trigger\` text NOT NULL,
          \`tz\` text NOT NULL,
          \`action\` text NOT NULL,
          \`status\` text DEFAULT 'active' NOT NULL,
          \`next_due_at\` integer,
          \`expires_at\` integer,
          \`run_count\` integer DEFAULT 0 NOT NULL,
          \`failures\` integer DEFAULT 0 NOT NULL,
          \`last_run_at\` integer,
          \`last_message_id\` text,
          \`last_outcome\` text,
          \`last_output\` text,
          \`retry_at\` integer,
          \`state\` text,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `,
      `DROP INDEX IF EXISTS \`schedule_session_idx\`;`,
      `DROP INDEX IF EXISTS \`schedule_due_idx\`;`,
      `CREATE INDEX \`automation_project_idx\` ON \`automation\` (\`project_id\`);`,
      `CREATE INDEX \`automation_session_idx\` ON \`automation\` (\`session_id\`);`,
      `CREATE INDEX \`automation_due_idx\` ON \`automation\` (\`next_due_at\`) WHERE "automation"."status" = 'active' and "automation"."next_due_at" is not null;`,
      `
        INSERT INTO \`automation\` (
          \`id\`, \`project_id\`, \`session_id\`, \`directory\`, \`name\`, \`trigger\`, \`tz\`, \`action\`, \`status\`,
          \`next_due_at\`, \`expires_at\`, \`run_count\`, \`last_run_at\`, \`last_message_id\`, \`last_outcome\`,
          \`retry_at\`, \`time_created\`, \`time_updated\`
        )
        SELECT
          'aut_' || substr(s.\`id\`, 5),
          v.\`project_id\`,
          s.\`session_id\`,
          v.\`directory\`,
          coalesce(s.\`name\`, substr(json_extract(s.\`action\`, '$.prompt'), 1, 60)),
          CASE json_extract(s.\`when\`, '$.type')
            WHEN 'in' THEN json_object('type', 'at', 'at', strftime('%Y-%m-%dT%H:%M:%fZ', s.\`next_due_at\` / 1000.0, 'unixepoch'))
            ELSE s.\`when\`
          END,
          s.\`tz\`,
          json_object('type', 'prompt', 'prompt', json_extract(s.\`action\`, '$.prompt'), 'to', json_object('session', s.\`session_id\`)),
          s.\`status\`,
          s.\`next_due_at\`,
          s.\`ends_at\`,
          s.\`run_count\`,
          s.\`last_fired_at\`,
          s.\`last_message_id\`,
          s.\`last_outcome\`,
          s.\`retry_at\`,
          s.\`time_created\`,
          s.\`time_updated\`
        FROM \`schedule\` s
        JOIN \`session_v2\` v ON v.\`id\` = s.\`session_id\`
        WHERE s.\`status\` IN ('active', 'paused')
          AND s.\`check\` IS NULL
          AND s.\`remaining_runs\` IS NULL
          AND s.\`next_due_at\` IS NOT NULL;
      `,
      `DROP TABLE \`schedule\`;`,
    ],
  },
  {
    id: "20261116181958_automation_event_position",
    sql: [
      `ALTER TABLE \`automation\` ADD \`event_position\` text;`,
    ],
  },
  {
    id: "20261116213417_automation_active_index",
    sql: [
      `DROP INDEX IF EXISTS \`automation_due_idx\`;`,
      `CREATE INDEX \`automation_active_idx\` ON \`automation\` (\`next_due_at\`) WHERE "automation"."status" = 'active';`,
    ],
  },
  {
    id: "20261119211416_machine",
    sql: [
      `
        CREATE TABLE \`machine\` (
          \`id\` text PRIMARY KEY,
          \`time_created\` integer NOT NULL
        );
      `,
    ],
  },
  {
    id: "20261120004954_machine-key",
    sql: [
      `ALTER TABLE \`machine\` ADD \`key\` text;`,
      `CREATE UNIQUE INDEX \`machine_key_idx\` ON \`machine\` (\`key\`);`,
    ],
  },
]

export function verifyMigration(beforeFile: string, afterFile: string) {
  const before = new Database(beforeFile, { readonly: true })
  const after = new Database(afterFile, { readonly: true })
  const expected = new Database(":memory:")
  let applied: Array<(typeof migrations)[number]> = []
  try {
    const old = before
      .query<{ id: string; time_completed: number }, []>("SELECT id,time_completed FROM migration ORDER BY id")
      .all()
    assert(old.some((row) => row.id === "20261026223005_schedule"), "Missing 221 migration baseline")
    assert(
      old.some((row) => row.id === "20261031155307_session_agent_models"),
      "Missing session agent models migration",
    )
    // The live database already carries the upstream migrations, so the upgrade applies only the missing ones.
    applied = migrations.filter((migration) => !old.some((row) => row.id === migration.id))
    // Virtual tables create shadow tables implicitly; replaying their SQL fails on reserved names.
    for (const row of before
      .query<
        { sql: string },
        []
      >(`SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
        AND NOT EXISTS (
          SELECT 1 FROM pragma_table_list
          WHERE pragma_table_list.name = sqlite_master.name AND pragma_table_list.type = 'shadow'
        )
        ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END,name`)
      .all())
      expected.exec(row.sql)
    for (const migration of applied) for (const statement of migration.sql) expected.exec(statement)
    const schema = "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name"
    assert(isDeepStrictEqual(after.query(schema).all(), expected.query(schema).all()), "Unexpected migrated schema")
    const next = after
      .query<{ id: string; time_completed: number }, []>("SELECT id,time_completed FROM migration ORDER BY id")
      .all()
    assert(
      isDeepStrictEqual(
        next.filter((row) => !applied.some((entry) => entry.id === row.id)),
        old,
      ),
      "Existing migration journal changed",
    )
    assert(
      isDeepStrictEqual(
        next.filter((row) => !old.some((entry) => entry.id === row.id)).map((row) => row.id),
        applied.map((row) => row.id),
      ),
      "Unexpected migration IDs",
    )
    const original = applied.length > 0 ? databaseFingerprint(beforeFile) : undefined
    if (original) {
      const candidate = databaseFingerprint(afterFile)
      for (const [table, fingerprint] of Object.entries(original)) {
        if (["migration", "$schema", "kv", "schedule", "session_v2"].includes(table)) continue
        assert(isDeepStrictEqual(candidate[table], fingerprint), `Migration changed ${table}`)
      }
      // The session table only gains the nullable `time_busy` column.
      const sessions = (file: string): Array<Record<string, unknown>> =>
        file === beforeFile
          ? before.query<Record<string, unknown>, []>("SELECT * FROM session_v2 ORDER BY rowid").all()
          : after.query<Record<string, unknown>, []>("SELECT * FROM session_v2 ORDER BY rowid").all()
      const withoutBusy = (rows: Array<Record<string, unknown>>) =>
        rows.map((row) => {
          const { time_busy, ...rest } = row
          return rest
        })
      assert(
        isDeepStrictEqual(withoutBusy(sessions(afterFile)), withoutBusy(sessions(beforeFile))),
        "Migration changed session_v2",
      )
      if (applied.some((migration) => migration.id === "20261029073502_session_time_busy"))
        assert(
          after.query<{ count: number }, []>("SELECT count(*) AS count FROM session_v2 WHERE time_busy IS NOT NULL")
            .get()!.count === 0,
          "Session busy markers must start empty",
        )
    }
    if (applied.some((migration) => migration.id === "20261030054400_job")) {
      // Only the background job entries move out of the key-value store.
      const moved = before
        .query<{ key: string }, []>("SELECT key FROM kv WHERE key LIKE 'job.background/%' ORDER BY rowid")
        .all()
      assert(
        isDeepStrictEqual(
          after.query("SELECT key,value FROM kv WHERE key NOT LIKE 'job.background/%' ORDER BY rowid").all(),
          before.query("SELECT key,value FROM kv WHERE key NOT LIKE 'job.background/%' ORDER BY rowid").all(),
        ),
        "Migration changed kv",
      )
      // The upstream migration copies every stored background job that names a notification and a session.
      const eligible = before
        .query<{ count: number }, []>(
          "SELECT count(*) AS count FROM kv WHERE key LIKE 'job.background/%' AND json_extract(value,'$.notificationID') IS NOT NULL AND json_extract(value,'$.id') IS NOT NULL AND COALESCE(json_extract(value,'$.recovery.sessionID'), json_extract(value,'$.recovery.parentSessionID')) IS NOT NULL",
        )
        .get()!.count
      const jobs = after.query<{ count: number }, []>("SELECT count(*) AS count FROM job").get()!
      assert.equal(jobs.count, eligible, "Job migration changed rows")
      assert(moved.length >= eligible, "Job migration invented rows")
    }
    if (applied.some((migration) => migration.id === "20261116043204_automation")) {
      // Live schedules that map onto automations carry over unchanged; the rest are dropped with the table.
      // The upstream migration reads the `check` column the previous migration just added as null.
      const carried = before
        .query<{ count: number }, []>(
          "SELECT count(*) AS count FROM schedule s JOIN session_v2 v ON v.id = s.session_id WHERE s.status IN ('active','paused') AND s.remaining_runs IS NULL AND s.next_due_at IS NOT NULL",
        )
        .get()!
      const automations = after.query<{ count: number }, []>("SELECT count(*) AS count FROM automation").get()!
      assert.equal(automations.count, carried.count, "Automation migration changed rows")
    }
    if (after.query("SELECT 1 FROM sqlite_master WHERE name = 'session_part'").get())
      assert(
        after
          .query<{ count: number }, []>(
            "SELECT count(*) AS count FROM session_part p LEFT JOIN session_message m ON m.id = p.message_id WHERE m.id IS NULL",
          )
          .get()!.count === 0,
        "Session parts reference missing messages",
      )
  } finally {
    before.close()
    after.close()
    expected.close()
  }
  return applied.length
}

export async function assertProviderPackages(settings: unknown) {
  const root = source("241")
  const { Effect, Option, Schema } = await import(
    path.join(root, "packages/core/node_modules/effect/dist/index.js")
  )
  const { ConfigProvider } = await import(path.join(root, "packages/schema/src/config/provider"))
  const { Provider } = await import(path.join(root, "packages/core/src/provider"))
  const { AISDKNative } = await import(path.join(root, "packages/core/src/aisdk-native"))
  const decoded = Schema.decodeUnknownOption(
    Schema.Struct({
      provider: Schema.optional(Schema.Never),
      providers: Schema.optional(Schema.Record(Schema.String, ConfigProvider.Info)),
    }),
  )(settings)
  assert(Option.isSome(decoded), "Invalid copied provider configuration")
  for (const [providerID, provider] of Object.entries((decoded as any).value.providers ?? {}) as Array<[string, any]>) {
    for (const [modelID, item] of [[undefined, provider], ...Object.entries(provider.models ?? {})] as Array<
      [string | undefined, any]
    >) {
      if (item.package === undefined) continue
      const target = {
        package: item.package,
        settings: { useCompletionUrls: item.settings?.useCompletionUrls === true },
      }
      AISDKNative.rewrite(target, {
        specifier: item.package,
        providerID,
        canonical: provider.canonical,
        modelID: "modelID" in item ? item.modelID ?? modelID : modelID,
        builtins: Provider.builtinPackages,
      })
      assert(!Provider.isAISDK(target.package), "Unsupported copied provider or model package")
      const specifier = Provider.packageName(target.package)
      // Never pass a configured third-party specifier to the loader's general import/npm fallback.
      assert(Provider.builtinPackages.has(specifier), "Unsupported copied provider or model package")
      assert(
        Option.isSome(await Effect.runPromise(Provider.loadPackage(specifier).pipe(Effect.option))),
        "Bundled copied provider or model package cannot load",
      )
    }
  }
}

// Activation never rewrites the live configuration, so every managed plugin path must resolve
// through the `current` symlink; out-of-release forks (for example planning-webrev) may stay.
function assertConfiguredPlugins(settings: Settings) {
  for (const item of settings.plugins) {
    const configured = typeof item === "string" ? item : item.package
    assert(
      !configured.startsWith(path.join(app, "releases") + path.sep),
      "Activation requires plugin paths through current",
    )
  }
  assert(
    !settings.policies?.some((rule) => rule.resource.startsWith(`plugin:${path.join(app, "releases") + path.sep}`)),
    "Activation refuses plugin policies pinned to a release",
  )
}

// A managed `serve --service` from another release survives the switch and keeps holding the
// managed port (local channel default 49375), so every later service start fails with "port
// already in use". Stop such leftovers; the target release spawns its own service on demand.
// Best effort: never throws.
export async function stopForeignServices(targetRelease: string) {
  const probe = Bun.spawnSync(["ps", "-axo", "pid=,command="], { stdout: "pipe" })
  const victims = probe.stdout
    .toString()
    .split("\n")
    .flatMap((line) => {
      const match = line.trim().match(/^(\d+)\s+(.*)$/)
      if (!match) return []
      // macOS ps escapes control characters in argv as \012 and can bleed env strings into the
      // command column; normalize before matching.
      const command = match[2].replace(/\\012/g, " ").replace(/\s+/g, " ")
      if (!command.includes(" serve --service") || command.startsWith(targetRelease)) return []
      return [Number(match[1])]
    })
  for (const pid of victims) {
    try {
      process.kill(pid, "SIGTERM")
    } catch {}
  }
  const deadline = Date.now() + 5000
  while (
    Date.now() < deadline &&
    victims.some((pid) => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    })
  )
    await Bun.sleep(200)
  for (const pid of victims) {
    try {
      process.kill(pid, 0)
      process.kill(pid, "SIGKILL")
    } catch {}
  }
  if (victims.length) console.log(JSON.stringify({ stoppedForeignServices: victims }))
}

export const migration: Migration = {
  id: "241",
  from: "2.2.1+moonug.effect-stack.1",
  version,
  upstream,
  host,
  pluginPaths,
  expectedPlugins: expected,
  databaseMigrations: migrations,
  earlier: [first, previous],
  requiresPair: true,
  allowForeignPlugins: true,
  assertBaseline: (database) => {
    assert(
      !database.query("SELECT 1 FROM sqlite_master WHERE name = 'session_pending'").get(),
      "Expected post-221 baseline",
    )
    // The upstream migrations already ran on this database, so the schedule table is gone and the
    // journal carries the 2.4.1 markers instead.
    assert(
      database.query("SELECT 1 FROM migration WHERE id='20261026223005_schedule'").get(),
      "Missing 221 migration baseline",
    )
    assert(
      database.query("SELECT 1 FROM migration WHERE id='20261031155307_session_agent_models'").get(),
      "Missing session agent models migration",
    )
  },
  assertBefore: (fingerprint) => {
    assert(!fingerprint.session_pending, "Unexpected session_pending table")
  },
  assertPlugins: assertConfiguredPlugins,
  assertProviders: assertProviderPackages,
  verifyMigration,
  afterSwitch: stopForeignServices,
  readme: (readme, report) => {
    assert(readme.includes(`Installed host: **${previousVersion}**`), "Unexpected installation README")
    return (
      readme.replace(/^Installed host:.*$/m, `Installed host: **${version}** (standalone release).`) +
      `\n## 2.4.1 Upgrade Verification\n\nPreserved ${report.after.session_v2.rows} sessions and ${report.after.session_message.rows} messages and all old table contents, including credentials and media blobs. ${report.migrations} native migrations, their exact schema and journal, API pagination, integrity, foreign keys and the copy-only pair rollback passed.\n\nSeven server plugins and three TUI modules passed isolated compiled checks. External models and MCP remain untested. Upgrade backup: \`${path.relative(app, report.directory)}\`. Operation: \`upgrade-241.json\`. Restore the matching database/release pair; new data or changed profile state blocks automatic rollback. Earlier operation records, old releases and backups remain intact.\n`
    )
  },
  check: () => import("./check"),
}

if (import.meta.main) {
  process.umask(0o077)
  await runMigrationCommand(migration, process.argv[2])
}
