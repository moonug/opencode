import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { homedir } from "node:os"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { assertCurrentPlugins } from "../../lib/checks"
import { runMigrationCommand } from "../../lib/cli"
import { app, config, releaseAt, state } from "../../lib/paths"

export { app }
import type { Migration } from "../../lib/types"

export const version = "2.2.0+moonug.plugins.1"
export const upstream = "1097e2668b1e08ad63bdf0b1c4860b9bc01e420c"
export const host = path.resolve(import.meta.dir, "../../../../../opencode-v220-output")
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
  { id: "20261024002554_session_allowance", sql: "ALTER TABLE `session_v2` ADD `allowance` real DEFAULT 0 NOT NULL;" },
  { id: "20261024175301_drop_session_allowance", sql: "ALTER TABLE `session_v2` DROP COLUMN `allowance`;" },
  {
    id: "20261025123711_blob",
    sql: `CREATE TABLE \`blob_ref\` (
          \`session_id\` text NOT NULL,
          \`message_id\` text NOT NULL,
          \`hash\` text NOT NULL,
          \`seq\` integer NOT NULL,
          CONSTRAINT \`blob_ref_pk\` PRIMARY KEY(\`session_id\`, \`message_id\`, \`hash\`),
          CONSTRAINT \`fk_blob_ref_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_blob_ref_hash_blob_hash_fk\` FOREIGN KEY (\`hash\`) REFERENCES \`blob\`(\`hash\`) ON DELETE CASCADE
        );
        CREATE TABLE \`blob\` (
          \`hash\` text PRIMARY KEY,
          \`mime\` text NOT NULL,
          \`bytes\` integer NOT NULL,
          \`width\` integer,
          \`height\` integer,
          \`data\` blob NOT NULL,
          \`time_created\` integer NOT NULL
        );
        CREATE INDEX \`blob_ref_hash_idx\` ON \`blob_ref\` (\`hash\`);
        CREATE INDEX \`blob_ref_session_seq_idx\` ON \`blob_ref\` (\`session_id\`,\`seq\`);`,
  },
  {
    id: "20261025154125_drop_session_pending",
    sql: `DROP INDEX IF EXISTS \`session_pending_session_delivery_seq_idx\`;
        DROP INDEX IF EXISTS \`session_pending_session_compaction_idx\`;
        DROP INDEX IF EXISTS \`session_pending_session_admitted_seq_idx\`;
        DROP TABLE IF EXISTS \`session_pending\`;`,
  },
]

export function verifyMigration(beforeFile: string, afterFile: string) {
  const before = new Database(beforeFile, { readonly: true })
  const after = new Database(afterFile, { readonly: true })
  const expected = new Database(":memory:")
  try {
    const schema = "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name"
    for (const row of before
      .query<
        { sql: string },
        []
      >("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END,name")
      .all())
      expected.exec(row.sql)
    for (const migration of migrations) expected.exec(migration.sql)
    assert(isDeepStrictEqual(after.query(schema).all(), expected.query(schema).all()), "Unexpected migrated schema")
    const old = before
      .query<{ id: string; time_completed: number }, []>("SELECT id,time_completed FROM migration ORDER BY id")
      .all()
    const next = after
      .query<{ id: string; time_completed: number }, []>("SELECT id,time_completed FROM migration ORDER BY id")
      .all()
    assert(
      isDeepStrictEqual(
        next.filter((row) => !migrations.some((migration) => migration.id === row.id)),
        old,
      ),
      "Existing migration journal changed",
    )
    assert(
      isDeepStrictEqual(
        next.filter((row) => !old.some((previous) => previous.id === row.id)).map((row) => row.id),
        migrations.map((row) => row.id),
      ),
      "Unexpected migration IDs",
    )
  } finally {
    before.close()
    after.close()
    expected.close()
  }
  return migrations.length
}

export const migration: Migration = {
  id: "220",
  from: "2.1.4+moonug.plugins.2-standalone.1",
  version,
  upstream,
  host,
  pluginPaths,
  expectedPlugins: expected,
  databaseMigrations: migrations,
  earlier: [],
  requiresPair: false,
  patches: (source) => [
    ...(source.patches ?? []),
    "text.complete and checkpoint masking",
    "compaction thresholds with upstream Estimate",
    "Ensemble package server export",
    "Planning public type imports",
  ],
  assertBefore: (fingerprint) => {
    assert.equal(fingerprint.session_pending.rows, 0)
  },
  assertAfter: (before, after) => {
    for (const [table, hash] of Object.entries(before)) {
      if (table === "migration" || table === "session_pending" || table === "$schema") continue
      assert(isDeepStrictEqual(after[table], hash), `Migration changed ${table}`)
    }
    assert.equal(after.blob.rows, 0)
    assert.equal(after.blob_ref.rows, 0)
    assert(!after.session_pending)
  },
  assertPlugins: assertCurrentPlugins,
  verifyMigration,
  installation: (report) => ({
    version,
    phase: "installed",
    installedAt: new Date().toISOString(),
    release: path.relative(app, releaseAt(version)),
    config,
    data: path.join(app, "data"),
    state,
    cache: path.join(homedir(), ".cache/opencode2"),
    upgradeBackup: report.directory,
    checks: { manifest: true, isolatedServer: true, isolatedTui: true, historyPreserved: true },
  }),
  readme: (readme, report) => {
    assert(readme.includes("Installed host: **2.1.4+moonug.plugins.2**"), "Unexpected installation README")
    return (
      readme
        .replace(/^Installed host:.*$/m, `Installed host: **${version}** (standalone release).`)
        .replace("releases/2.1.4+moonug.plugins.2-standalone.1/host", "current/host")
        .replace("## Verification", "## Original Standalone Verification") +
      `\n## 2.2.0 Upgrade Verification\n\n` +
      `Preserved ${report.after.session_v2.rows} sessions and ${report.after.session_message.rows} messages, plus credentials and all other existing table contents. Four native migrations and their exact schema/journal were verified. Selected histories passed full API pagination; integrity, foreign keys and copy-only pair rollback passed.\n\n` +
      `Seven server plugins and three TUI modules passed compiled isolated checks. External model and MCP connectivity remain untested. Normal startup may archive missing projects through upstream maintenance.\n\n` +
      `Upgrade backup: \`${path.relative(app, report.directory)}\`. Operation record: \`upgrade-220.json\`. Recovery must restore the matching database/release pair, not just the symlink; new data or changed profile state blocks automatic rollback. Old releases and backups remain intact.\n`
    )
  },
  check: () => import("./check"),
}

if (import.meta.main) {
  process.umask(0o077)
  await runMigrationCommand(migration, process.argv[2])
}
