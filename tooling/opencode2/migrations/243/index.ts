import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { runMigrationCommand } from "../../lib/cli"
import { app } from "../../lib/paths"
import { source } from "../../lib/source"
import type { Migration, Settings } from "../../lib/types"
import { migration as first } from "../220"
import { migration as second } from "../221"
import { migration as third } from "../241"
import { migration as previous } from "../242"

export const version = "2.4.1+moonug.effect-stack.3"
export const upstream = "a0467dee3620810a44defafb2bfe0f16ba0079fa"
export const host = () => source("243")
export const previousVersion = "2.4.1+moonug.effect-stack.2"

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

// The host rebuild changes no schema, so the pair must move the journal and schema unchanged.
export function verifyMigration(beforeFile: string, afterFile: string) {
  const before = new Database(beforeFile, { readonly: true })
  const after = new Database(afterFile, { readonly: true })
  try {
    const schema =
      "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name"
    assert(isDeepStrictEqual(after.query(schema).all(), before.query(schema).all()), "Unexpected schema change")
    const journal = "SELECT id,time_completed FROM migration ORDER BY id"
    assert(isDeepStrictEqual(after.query(journal).all(), before.query(journal).all()), "Migration journal changed")
    return 0
  } finally {
    before.close()
    after.close()
  }
}

export const migration: Migration = {
  id: "243",
  from: previousVersion,
  version,
  upstream,
  host,
  pluginPaths,
  expectedPlugins: expected,
  databaseMigrations: [],
  earlier: [first, second, third, previous],
  requiresPair: false,
  activation: "release",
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
      database.query("SELECT 1 FROM migration WHERE id='20261031155307_session_agent_models'").get(),
      "Missing session agent models migration",
    )
  },
  assertBefore: (fingerprint) => {
    assert(!fingerprint.session_pending, "Unexpected session_pending table")
  },
  patches: (source) => [...(source.patches ?? []), "Per-model compaction thresholds"],
  assertPlugins: assertConfiguredPlugins,
  verifyMigration,
  afterSwitch: previous.afterSwitch,
  readme: (readme, report) => {
    assert(readme.includes("Installed host:"), "Unexpected installation README")
    return (
      readme.replace(/^Installed host:.*$/m, "Installed host: **" + version + "** (standalone release).") +
      "\n## Home Memory Model Release\n\nRebuilt from " +
      upstream +
      " with the home_memory configuration key. Preserved " +
      report.after.session_v2.rows +
      " sessions and " +
      report.after.session_message.rows +
      " messages; integrity checks passed. Upgrade backup: " +
      path.relative(app, report.directory) +
      ". Operation: upgrade-243.json.\n"
    )
  },
  check: () => import("./check"),
}

if (import.meta.main) {
  process.umask(0o077)
  await runMigrationCommand(migration, process.argv[2])
}
