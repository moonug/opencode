import assert from "node:assert/strict"
import path from "node:path"
import { activate, activateRolling, rehearsal, rollback, stage, verify } from "./flow"
import { exists, safePath } from "./fs"
import { assertOriginalPair, coordinator, operationFile, readOperation } from "./operation"
import { app } from "./paths"
import type { Migration } from "./types"

const commands = ["--stage", "--verify", "--rehearse", "--activate", "--activate-rolling", "--rollback"]

/** Runs one recorded step against the live installation. main.ts drives the chain through the same flow. */
export async function runMigrationCommand(migration: Migration, command: string | undefined) {
  assert(commands.includes(command ?? ""), "Unknown upgrade operation")
  try {
    if (command === "--activate") return await activate(migration)
    if (command === "--activate-rolling") return await activateRolling(migration)
    if (command === "--rollback") return await rollback(migration)
    const unlock = await coordinator(app)
    try {
      await safePath(path.join(app, "migration.lock"))
      assert(!(await exists(path.join(app, "migration.lock"))), "Migration requires recovery first")
      if (migration.requiresPair) await assertOriginalPair(app, migration)
      const file = operationFile(app, migration)
      const active = (await exists(file)) ? await readOperation(app, migration) : undefined
      assert(!active || active.phase === "restored", "Previous operation requires recovery")
      if (command === "--stage") await stage(migration)
      if (command === "--verify") await verify(migration)
      if (command === "--rehearse") await rehearsal(migration)
    } finally {
      unlock()
    }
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
