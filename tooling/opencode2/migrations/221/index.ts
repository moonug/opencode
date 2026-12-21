import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { assertCurrentPlugins } from "../../lib/checks"
import { databaseFingerprint } from "../../lib/database"
import { runMigrationCommand } from "../../lib/cli"
import { app } from "../../lib/paths"
import { source } from "../../lib/source"

export { app }
import type { Migration } from "../../lib/types"
import { migration as previous } from "../220"

export const version = "2.2.1+moonug.plugins.1"
export const upstream = "3ebcf9a32c7b28f658cfee80775448929361727a"
export const host = () => source("241")
const previousVersion = "2.2.0+moonug.plugins.1"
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
    id: "20261026223005_schedule",
    sql: `CREATE TABLE \`schedule\` (
          \`id\` text PRIMARY KEY,
          \`session_id\` text,
          \`name\` text,
          \`action\` text NOT NULL,
          \`when\` text NOT NULL,
          \`tz\` text NOT NULL,
          \`status\` text DEFAULT 'active' NOT NULL,
          \`next_due_at\` integer,
          \`ends_at\` integer,
          \`remaining_runs\` integer,
          \`run_count\` integer DEFAULT 0 NOT NULL,
          \`last_fired_at\` integer,
          \`last_message_id\` text,
          \`last_outcome\` text,
          \`retry_at\` integer,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL,
          CONSTRAINT \`fk_schedule_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
CREATE INDEX \`schedule_session_idx\` ON \`schedule\` (\`session_id\`);
CREATE INDEX \`schedule_due_idx\` ON \`schedule\` (\`next_due_at\`) WHERE "schedule"."status" = 'active' and "schedule"."next_due_at" is not null;`,
  },
]

export function verifyMigration(beforeFile: string, afterFile: string) {
  const before = new Database(beforeFile, { readonly: true })
  const after = new Database(afterFile, { readonly: true })
  const expected = new Database(":memory:")
  try {
    assert(
      !before.query("SELECT 1 FROM sqlite_master WHERE name IN ('session_pending','schedule')").get(),
      "Expected post-220 baseline",
    )
    const old = before
      .query<{ id: string; time_completed: number }, []>("SELECT id,time_completed FROM migration ORDER BY id")
      .all()
    assert(
      old.some((row) => row.id === "20261025154125_drop_session_pending"),
      "Missing 220 migration baseline",
    )
    assert(!old.some((row) => row.id === migrations[0]!.id), "Schedule migration already applied")
    for (const row of before
      .query<
        { sql: string },
        []
      >("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END,name")
      .all())
      expected.exec(row.sql)
    expected.exec(migrations[0]!.sql)
    const schema = "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name"
    assert(isDeepStrictEqual(after.query(schema).all(), expected.query(schema).all()), "Unexpected migrated schema")
    const next = after
      .query<{ id: string; time_completed: number }, []>("SELECT id,time_completed FROM migration ORDER BY id")
      .all()
    assert(
      isDeepStrictEqual(
        next.filter((row) => row.id !== migrations[0]!.id),
        old,
      ),
      "Existing migration journal changed",
    )
    assert(
      isDeepStrictEqual(
        next.filter((row) => !old.some((entry) => entry.id === row.id)).map((row) => row.id),
        migrations.map((row) => row.id),
      ),
      "Unexpected migration IDs",
    )
    const original = databaseFingerprint(beforeFile)
    const candidate = databaseFingerprint(afterFile)
    for (const [table, fingerprint] of Object.entries(original)) {
      if (table === "migration" || table === "$schema") continue
      assert(isDeepStrictEqual(candidate[table], fingerprint), `Migration changed ${table}`)
    }
    assert.equal(candidate.schedule!.rows, 0, "Schedules must remain disabled and empty")
    assert(!candidate.session_pending, "Pending table unexpectedly returned")
  } finally {
    before.close()
    after.close()
    expected.close()
  }
  return migrations.length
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

export const migration: Migration = {
  id: "221",
  from: "2.2.0+moonug.plugins.1",
  version,
  upstream,
  host,
  pluginPaths,
  expectedPlugins: expected,
  databaseMigrations: migrations,
  earlier: [previous],
  requiresPair: true,
  assertBaseline: (database) => {
    assert(
      !database.query("SELECT 1 FROM sqlite_master WHERE name IN ('session_pending','schedule')").get(),
      "Expected post-220 baseline",
    )
    assert(
      database.query("SELECT 1 FROM migration WHERE id='20261025154125_drop_session_pending'").get(),
      "Missing 220 migration baseline",
    )
  },
  assertBefore: (fingerprint) => {
    assert(!fingerprint.session_pending && !fingerprint.schedule, "Expected post-220 baseline")
  },
  assertPlugins: assertCurrentPlugins,
  assertProviders: assertProviderPackages,
  verifyMigration,
  readme: (readme, report) => {
    assert(readme.includes(`Installed host: **${previousVersion}**`), "Unexpected installation README")
    return (
      readme.replace(/^Installed host:.*$/m, `Installed host: **${version}** (standalone release).`) +
      `\n## 2.2.1 Upgrade Verification\n\nPreserved ${report.after.session_v2.rows} sessions and ${report.after.session_message.rows} messages and all old table contents, including credentials and media blobs. One native schedule migration, its exact schema/indexes and unchanged previous migration timestamps passed. The schedule table remains empty. Full selected API histories, integrity, foreign keys and copy-only pair rollback passed.\n\nSeven server plugins and three TUI modules passed isolated compiled checks. External models and MCP remain untested. Upgrade backup: \`${path.relative(app, report.directory)}\`. Operation: \`upgrade-221.json\`. Restore the matching database/release pair; new data or changed profile state blocks automatic rollback. The 220 operation record, old releases and backups remain intact.\n`
    )
  },
  check: () => import("./check"),
}

if (import.meta.main) {
  process.umask(0o077)
  await runMigrationCommand(migration, process.argv[2])
}
