import assert from "node:assert/strict"
import { realpath } from "node:fs/promises"
import path from "node:path"
import { activate, activateRolling, rehearsal, rollback, stage, verify } from "./lib/flow"
import { exists } from "./lib/fs"
import { operationFile, readOperation } from "./lib/operation"
import { app, releaseAt } from "./lib/paths"
import { migrations as recorded } from "./migrations"

export const commands = ["status", "--stage", "--verify", "--rehearse", "--activate", "--activate-rolling", "--rollback", "--upgrade"]

export function nextMigration(version: string) {
  return recorded.find((migration) => migration.from === version)
}

export function installedMigration(version: string) {
  return recorded.find((migration) => migration.version === version)
}

export async function currentVersion() {
  const current = await realpath(path.join(app, "current"))
  assert.equal(path.dirname(current), path.join(app, "releases"), "Current release is outside the release directory")
  const manifest = await Bun.file(path.join(current, "manifest.json")).json()
  assert.equal(manifest.version, path.basename(current), "Release manifest belongs to a different version")
  return manifest.version as string
}

async function status() {
  const version = await currentVersion()
  const next = nextMigration(version)
  console.log(
    JSON.stringify(
      {
        version,
        next: next
          ? {
              id: next.id,
              version: next.version,
              staged: await exists(releaseAt(next.version)),
              verified: await exists(path.join(app, `checks/upgrade-${next.id}-verified.json`)),
            }
          : null,
        recorded: recorded.map((migration) => ({ id: migration.id, from: migration.from, version: migration.version })),
      },
      null,
      2,
    ),
  )
}

async function upgrade() {
  for (;;) {
    const version = await currentVersion()
    const next = nextMigration(version)
    if (!next) return
    assert.notEqual(next.version, version, "Migration chain does not advance")
    await stage(next)
    await verify(next)
    await rehearsal(next)
    await activate(next)
  }
}

async function run(command: string) {
  if (command === "status") return status()
  if (command === "--upgrade") return upgrade()
  const version = await currentVersion()
  if (command === "--rollback") {
    const pending = nextMigration(version)
    if (pending?.activation === "rolling") {
      const file = operationFile(app, pending)
      if (await exists(file)) {
        const active = await readOperation(app, pending)
        if (active.mode === "rolling" && ["preparing", "migrating"].includes(active.phase)) return rollback(pending)
      }
    }
    const installed = installedMigration(version)
    assert(installed, `No recorded migration installed at ${version}`)
    return rollback(installed)
  }
  const next = nextMigration(version)
  assert(
    next,
    `No recorded migration from ${version}; recorded starts: ${recorded.map((migration) => migration.from).join(", ")}`,
  )
  if (command === "--stage") await stage(next)
  if (command === "--verify") await verify(next)
  if (command === "--rehearse") await rehearsal(next)
  if (command === "--activate") await activate(next)
  if (command === "--activate-rolling") await activateRolling(next)
}

if (import.meta.main) {
  process.umask(0o077)
  const command = process.argv[2] ?? "status"
  try {
    assert(commands.includes(command), "Unknown upgrade operation")
    await run(command)
  } catch (error) {
    if (process.env.OPENCODE_UPGRADE_DEBUG && !(error instanceof assert.AssertionError)) console.error(error)
    console.error(
      JSON.stringify({
        failed: command,
        error:
          error instanceof assert.AssertionError
            ? error.message.split("\n")[0]
            : "Operation failed; inspect private operation state",
        backupsRetained: true,
      }),
    )
    process.exitCode = 1
  }
}
