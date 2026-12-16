import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { runMigrationCommand } from "../../lib/cli"
import { databaseFingerprint } from "../../lib/database"
import { app } from "../../lib/paths"
import { source } from "../../lib/source"
import type { Migration, Settings } from "../../lib/types"
import { migration as first } from "../220"
import { migration as second } from "../221"
import { migration as third } from "../241"
import { migration as fourth } from "../242"
import { migration as previous } from "../243"

export const version = "2.5.1+moonug.1"
export const upstream = "711913a7e5b04a64128102b56c240310067df402"
export const host = () => source("251")
export const previousVersion = "2.4.1+moonug.effect-stack.3"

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

// The 2.5.1 schema additions. The three imperative blob migrations are pinned by their DDL only:
// their file-backed blob adoption runs in the candidate's isolated data directory and is checked
// separately by verifyMigration (all pre-existing tables stay byte-identical; blob_v2 is new).
export const migrations = [
  {
    id: "20261123115523_space",
    sql: [
      `
        CREATE TABLE \`space\` (
          \`space\` text NOT NULL,
          \`key\` text NOT NULL,
          \`value\` text,
          \`revision\` integer NOT NULL,
          CONSTRAINT \`space_pk\` PRIMARY KEY(\`space\`, \`key\`)
        );
      `,
      `CREATE INDEX \`space_revision_idx\` ON \`space\` (\`space\`,\`revision\`);`,
      `CREATE INDEX \`space_live_idx\` ON \`space\` (\`space\`,\`revision\`) WHERE "space"."value" is not null;`,
      `CREATE INDEX \`space_tombstone_idx\` ON \`space\` (\`space\`,\`revision\`,\`value\`) WHERE "space"."value" is null;`,
    ],
  },
  {
    id: "20261125001949_artifact",
    sql: [
      `
        CREATE TABLE \`artifact\` (
          \`id\` text PRIMARY KEY,
          \`project_id\` text NOT NULL,
          \`session_id\` text,
          \`directory\` text NOT NULL,
          \`provider\` text NOT NULL,
          \`title\` text NOT NULL,
          \`entry\` text NOT NULL,
          \`url\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `,
      `CREATE INDEX \`artifact_project_idx\` ON \`artifact\` (\`project_id\`,\`time_updated\`);`,
      `CREATE INDEX \`artifact_session_idx\` ON \`artifact\` (\`session_id\`);`,
      `
        INSERT INTO \`artifact\` (
          \`id\`, \`project_id\`, \`session_id\`, \`directory\`, \`provider\`, \`title\`, \`entry\`, \`url\`, \`time_created\`, \`time_updated\`
        )
        SELECT
          json_extract(\`value\`, '$.info.id'),
          json_extract(\`value\`, '$.projectID'),
          json_extract(\`value\`, '$.info.sessionID'),
          json_extract(\`value\`, '$.directory'),
          json_extract(\`value\`, '$.info.provider'),
          json_extract(\`value\`, '$.info.title'),
          json_extract(\`value\`, '$.info.entry'),
          json_extract(\`value\`, '$.info.url'),
          json_extract(\`value\`, '$.info.time.created'),
          json_extract(\`value\`, '$.info.time.updated')
        FROM \`kv\`
        WHERE \`key\` >= 'artifact:item:' AND \`key\` < 'artifact:item;'
      `,
      `DELETE FROM \`kv\` WHERE \`key\` >= 'artifact:item:' AND \`key\` < 'artifact:item;'`,
    ],
  },
  {
    id: "20261125002931_artifact-provider",
    sql: [
      `ALTER TABLE \`artifact\` ADD \`visibility\` text;`,
      `ALTER TABLE \`artifact\` ADD \`destination\` text;`,
      `ALTER TABLE \`artifact\` ADD \`manifest\` text DEFAULT '{"spa":false,"bindings":[],"crons":[]}' NOT NULL;`,
      `ALTER TABLE \`artifact\` ADD \`receipt\` text;`,
      `UPDATE \`artifact\` SET \`visibility\` = 'private' WHERE \`provider\` = 'console';`,
      `UPDATE \`artifact\` SET \`visibility\` = 'local', \`destination\` = 'local' WHERE \`provider\` = 'local';`,
    ],
  },
  {
    id: "20261130201611_blob_catalog",
    sql: [
      `
        CREATE TABLE \`blob_v2\` (
          \`id\` text PRIMARY KEY,
          \`session_id\` text,
          \`mime\` text NOT NULL,
          \`bytes\` integer NOT NULL,
          \`name\` text,
          \`width\` integer,
          \`height\` integer,
          \`duration_ms\` integer,
          \`metadata\` text,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `,
      `CREATE INDEX \`blob_v2_session_idx\` ON \`blob_v2\` (\`session_id\`,\`time_created\`) WHERE "blob_v2"."session_id" is not null;`,
    ],
  },
  {
    id: "20261201211559_inbox_wake_on_restart",
    sql: [`ALTER TABLE \`session_inbox\` ADD \`wake_on_restart\` integer DEFAULT false NOT NULL;`],
  },
  {
    id: "20261202041631_blob_hash",
    sql: [
      `
        CREATE TABLE \`__new_blob_v2\` (
          \`id\` text PRIMARY KEY,
          \`session_id\` text,
          \`hash\` text NOT NULL,
          \`mime\` text NOT NULL,
          \`bytes\` integer NOT NULL,
          \`name\` text,
          \`width\` integer,
          \`height\` integer,
          \`duration_ms\` integer,
          \`metadata\` text,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `,
      `DROP TABLE \`blob_v2\`;`,
      `ALTER TABLE \`__new_blob_v2\` RENAME TO \`blob_v2\`;`,
      `CREATE INDEX \`blob_v2_hash_idx\` ON \`blob_v2\` (\`hash\`);`,
      `CREATE INDEX \`blob_v2_session_idx\` ON \`blob_v2\` (\`session_id\`,\`time_created\`) WHERE "blob_v2"."session_id" is not null;`,
    ],
  },
  {
    id: "20261202051500_blob_hash_cleanup",
    sql: [],
  },
  {
    id: "20261203211648_session_parent_time_updated",
    sql: [
      `DROP INDEX IF EXISTS \`session_v2_parent_idx\`;`,
      `CREATE INDEX \`session_v2_parent_time_updated_idx\` ON \`session_v2\` (\`parent_id\`,\`time_updated\`);`,
    ],
  },
  {
    id: "20261206024613_codemode_repl",
    sql: [
      `
        CREATE TABLE \`codemode_repl_blob_ref\` (
          \`session_id\` text NOT NULL,
          \`hash\` text NOT NULL,
          CONSTRAINT \`codemode_repl_blob_ref_pk\` PRIMARY KEY(\`session_id\`, \`hash\`),
          CONSTRAINT \`fk_codemode_repl_blob_ref_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `,
      `
        CREATE TABLE \`codemode_repl_blob\` (
          \`hash\` text PRIMARY KEY,
          \`bytes\` integer NOT NULL,
          \`data\` blob NOT NULL
        );
      `,
      `
        CREATE TABLE \`codemode_repl_session\` (
          \`session_id\` text PRIMARY KEY,
          \`mode_key\` text NOT NULL,
          \`visible_seq\` integer NOT NULL,
          \`root_blob\` blob NOT NULL,
          \`bytes\` integer NOT NULL,
          \`binding_names\` text NOT NULL,
          \`time_updated\` integer NOT NULL,
          CONSTRAINT \`fk_codemode_repl_session_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `,
      `CREATE INDEX \`codemode_repl_blob_ref_hash_idx\` ON \`codemode_repl_blob_ref\` (\`hash\`);`,
    ],
  },
  {
    id: "20261206082423_codemode_repl_metadata",
    sql: [
      `ALTER TABLE \`codemode_repl_session\` ADD \`metadata\` text;`,
      `ALTER TABLE \`codemode_repl_session\` DROP COLUMN \`mode_key\`;`,
      `ALTER TABLE \`codemode_repl_session\` DROP COLUMN \`binding_names\`;`,
    ],
  },
  {
    id: "20261209143635_add_env_secret",
    sql: [
      `
        CREATE TABLE \`env_secret\` (
          \`id\` text PRIMARY KEY,
          \`name\` text NOT NULL,
          \`scope\` text NOT NULL,
          \`scope_key\` text NOT NULL,
          \`project_id\` text,
          \`value\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL,
          CONSTRAINT \`fk_env_secret_project_id_project_id_fk\` FOREIGN KEY (\`project_id\`) REFERENCES \`project\`(\`id\`) ON DELETE CASCADE
        );
      `,
      `CREATE UNIQUE INDEX \`env_secret_scope_key_name_idx\` ON \`env_secret\` (\`scope_key\`,\`name\`);`,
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
    assert(old.some((row) => row.id === "20261120004954_machine-key"), "Missing 2.4.1 migration baseline")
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
    for (const migration of applied)
      for (const statement of Array.isArray(migration.sql) ? migration.sql : [migration.sql])
        expected.exec(statement)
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
    if (applied.length > 0) {
      const original = databaseFingerprint(beforeFile)
      const candidate = databaseFingerprint(afterFile)
      for (const [table, fingerprint] of Object.entries(original)) {
        if (["migration", "$schema", "kv", "session_inbox"].includes(table)) continue
        assert(isDeepStrictEqual(candidate[table], fingerprint), `Migration changed ${table}`)
      }
      // The artifact migration moves only the `artifact:item:` key range out of `kv`.
      assert(
        isDeepStrictEqual(
          after
            .query("SELECT * FROM kv WHERE key < 'artifact:item:' OR key >= 'artifact:item;' ORDER BY key")
            .all(),
          before
            .query("SELECT * FROM kv WHERE key < 'artifact:item:' OR key >= 'artifact:item;' ORDER BY key")
            .all(),
        ),
        "Migration changed kv",
      )
      assert.equal(
        after
          .query<{ count: number }, []>(
            "SELECT count(*) AS count FROM kv WHERE key >= 'artifact:item:' AND key < 'artifact:item;'",
          )
          .get()!.count,
        0,
        "Artifact KV entries were not cleared",
      )
      const artifacts = before
        .query<{ count: number }, []>(
          "SELECT count(*) AS count FROM kv WHERE key >= 'artifact:item:' AND key < 'artifact:item;'",
        )
        .get()!.count
      assert.equal(
        after.query<{ count: number }, []>("SELECT count(*) AS count FROM artifact").get()!.count,
        artifacts,
        "Artifact migration changed rows",
      )
      // The inbox migration only appends the defaulted `wake_on_restart` column.
      const strip = (rows: Array<Record<string, unknown>>) =>
        rows.map(({ wake_on_restart: _, ...rest }) => rest)
      assert(
        isDeepStrictEqual(
          strip(after.query<Record<string, unknown>, []>("SELECT * FROM session_inbox ORDER BY id").all()),
          strip(before.query<Record<string, unknown>, []>("SELECT * FROM session_inbox ORDER BY id").all()),
        ),
        "Migration changed session_inbox",
      )
      if (applied.some((migration) => migration.id === "20261201211559_inbox_wake_on_restart"))
        assert.equal(
          after
            .query<{ count: number }, []>("SELECT count(*) AS count FROM session_inbox WHERE wake_on_restart <> 0")
            .get()!.count,
          0,
          "Inbox wake markers must start clear",
        )
    }
  } finally {
    before.close()
    after.close()
    expected.close()
  }
  return applied.length
}

export async function assertProviderPackages(settings: unknown) {
  const root = source("251")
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
      assert(Provider.builtinPackages.has(specifier), "Unsupported copied provider or model package")
      assert(
        Option.isSome(await Effect.runPromise(Provider.loadPackage(specifier).pipe(Effect.option))),
        "Bundled copied provider or model package cannot load",
      )
    }
  }
}

// Activation never rewrites the live configuration, so every managed plugin path must resolve
// through the "current" symlink; out-of-release forks may stay.
function assertConfiguredPlugins(settings: Settings) {
  for (const item of settings.plugins) {
    const configured = typeof item === "string" ? item : item.package
    assert(
      !configured.startsWith(path.join(app, "releases") + path.sep),
      "Activation requires plugin paths through current",
    )
  }
  assert(
    !settings.policies?.some((rule) => rule.resource.startsWith("plugin:" + path.join(app, "releases") + path.sep)),
    "Activation refuses plugin policies pinned to a release",
  )
}

export const migration: Migration = {
  id: "251",
  from: previousVersion,
  version,
  upstream,
  host,
  pluginPaths,
  expectedPlugins: expected,
  databaseMigrations: migrations,
  earlier: [first, second, third, fourth, previous],
  requiresPair: true,
  activation: "rolling",
  allowForeignPlugins: true,
  assertBaseline: (database) => {
    assert(
      !database.query("SELECT 1 FROM sqlite_master WHERE name = 'session_pending'").get(),
      "Expected post-221 baseline",
    )
    assert(
      database.query("SELECT 1 FROM migration WHERE id='20261026223005_schedule'").get(),
      "Missing 221 migration baseline",
    )
    assert(
      database.query("SELECT 1 FROM migration WHERE id='20261120004954_machine-key'").get(),
      "Missing 2.4.1 migration baseline",
    )
    for (const migration of migrations)
      assert(
        !database.query("SELECT 1 FROM migration WHERE id=?").get(migration.id),
        "Database already carries 2.5.1 migrations",
      )
    for (const table of ["space", "artifact", "blob_v2", "codemode_repl_session", "env_secret"])
      assert(
        !database.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table),
        "Database already carries 2.5.1 tables",
      )
  },
  assertBefore: (fingerprint) => {
    assert(!fingerprint.session_pending, "Unexpected session_pending table")
    for (const table of ["space", "artifact", "blob_v2", "codemode_repl_session", "env_secret"])
      assert(!fingerprint[table], `Unexpected ${table} table`)
  },
  assertPlugins: assertConfiguredPlugins,
  assertProviders: assertProviderPackages,
  verifyMigration,
  afterSwitch: previous.afterSwitch,
  readme: (readme, report) => {
    assert(readme.includes("Installed host:"), "Unexpected installation README")
    return (
      readme.replace(/^Installed host:.*$/m, "Installed host: **" + version + "** (standalone release).") +
      "\n## 2.5.1 Upgrade Verification\n\nRebuilt from " +
      upstream +
      " with the local patch stack. Preserved " +
      report.after.session_v2.rows +
      " sessions and " +
      report.after.session_message.rows +
      " messages. " +
      report.migrations +
      " native migrations, their exact schema and journal, selected API histories, integrity, foreign keys and copy-only pair rollback passed. Upgrade backup: " +
      path.relative(app, report.directory) +
      ". Operation: upgrade-251.json.\n"
    )
  },
  check: () => import("./check"),
}

if (import.meta.main) {
  process.umask(0o077)
  await runMigrationCommand(migration, process.argv[2])
}
