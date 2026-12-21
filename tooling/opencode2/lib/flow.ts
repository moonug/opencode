import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { constants } from "node:fs"
import { chmod, copyFile, cp, mkdir, mkdtemp, rename, stat, statfs, symlink, unlink, writeFile } from "node:fs/promises"
import { realpath } from "node:fs/promises"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { assertClosed, assertIdle, backup, checkpoint, databaseFingerprint, restoreSweep } from "./database"
import { exists, hashFile, journal, safePath, tree } from "./fs"
import { inventory, privateCopy, verifyManifest } from "./inventory"
import {
  assertTerminalOperations,
  beginOperation,
  coordinator,
  operationFile,
  readOperation,
  recoverUnswitched,
  type OperationRecord,
} from "./operation"
import { app, config, ensemble, live, releaseAt, state } from "./paths"
import { appliedMigrationIds, applyOnlineMigrations, assertRollingPreflight } from "./rolling"
import { restorePair, restoreRelease, switchPair, switchRelease } from "./switch"
import { fingerprint } from "./schema"
import type { Migration, Report, Settings } from "./types"

const activationOf = (migration: Migration) => migration.activation ?? "pair"

/** A sealed release carries a verification marker that pins the manifest it was verified with. */
async function assertVerifiedMarker(migration: Migration, release: string) {
  const marker = path.join(app, `checks/upgrade-${migration.id}-verified.json`)
  await safePath(marker)
  const verified = await Bun.file(marker).json()
  assert.equal(verified.version, migration.version)
  assert.equal(verified.release, release)
  assert.equal(verified.manifest, await hashFile(path.join(release, "manifest.json")))
}

/** Both activation modes take the same lock; a foreign owner means another operation is running. */
async function claimOperationLock(active: { id: string; directory: string; version: string }) {
  const lock = path.join(app, "migration.lock")
  await safePath(lock)
  if (await exists(lock)) {
    const owner = await Bun.file(lock).json()
    assert.equal(owner.id, active.id, "Foreign migration lock")
    assert.equal(owner.directory, active.directory, "Foreign migration lock")
    assert.equal(owner.version, active.version, "Foreign migration lock")
  } else await writeFile(lock, JSON.stringify(active) + "\n", { flag: "wx", mode: 0o600 })
  return lock
}

/** Session and message counters plus the integrity check the activation report records. */
function countSessions() {
  const snapshot = new Database(live, { readonly: true })
  try {
    assert.equal(Object.values(snapshot.query("PRAGMA integrity_check").get()!)[0], "ok", "Live database is damaged")
    return {
      sessions: snapshot.query<{ count: number }, []>("SELECT count(*) AS count FROM session_v2").get()!.count,
      messages: snapshot.query<{ count: number }, []>("SELECT count(*) AS count FROM session_message").get()!.count,
    }
  } finally {
    snapshot.close()
  }
}

export async function stage(migration: Migration) {
  const host = migration.host()
  const release = releaseAt(migration.version)
  const staging = `${release}.staging`
  assert(!(await exists(release)) && !(await exists(staging)), "Release destination already exists")
  const cache = path.join(host, `.cache/upgrade-${migration.id}`)
  const baselineFile = path.join(cache, "baseline.json")
  assert(await exists(baselineFile), `Missing prepared baseline ${baselineFile}`)
  const baseline = await Bun.file(baselineFile).json()
  assert.equal(baseline.current, releaseAt(migration.from))
  assert.equal(baseline.sourceManifest.version, migration.from)
  const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
    cwd: host,
    stdout: "pipe",
    stderr: "pipe",
  })
  assert.equal(head.exitCode, 0)
  assert.equal(head.stdout.toString().trim(), migration.upstream, "Unexpected build checkout")
  assert(
    isDeepStrictEqual(
      await inventory(releaseAt(migration.from)),
      baseline.installedFiles ?? baseline.sourceManifest.files,
    ),
    "Original installed payload changed",
  )
  await safePath(staging)
  await mkdir(staging, { mode: 0o700 })
  await cp(path.join(cache, "build/cli-darwin-arm64"), path.join(staging, "host"), {
    recursive: true,
    force: false,
    errorOnExist: true,
  })
  await cp(path.join(cache, "plugins"), path.join(staging, "plugins"), {
    recursive: true,
    force: false,
    errorOnExist: true,
  })
  const patch = Bun.spawnSync(["git", "diff", "--binary", "HEAD"], {
    cwd: host,
    stdout: "pipe",
    stderr: "pipe",
  })
  assert.equal(patch.exitCode, 0)
  await writeFile(path.join(staging, "host/source.patch"), patch.stdout, { flag: "wx", mode: 0o600 })
  await writeFile(
    path.join(staging, "manifest.json"),
    JSON.stringify(
      {
        version: migration.version,
        upstream: migration.upstream,
        platform: "darwin-arm64",
        channel: "local",
        plugins: baseline.sourceManifest.plugins,
        patches: migration.patches
          ? migration.patches(baseline.sourceManifest)
          : baseline.sourceManifest.patches,
        files: await inventory(staging),
      },
      null,
      2,
    ) + "\n",
    { flag: "wx", mode: 0o600 },
  )
  await verifyManifest(staging, migration)
  console.log(JSON.stringify({ staged: true, version: migration.version }))
}

export async function verify(migration: Migration) {
  if (activationOf(migration) === "release") {
    assert.equal(migration.databaseMigrations.length, 0, "Release activation requires no database migrations")
    assert((await migration.check()).schema, "Release activation requires a schema check")
  }
  const release = releaseAt(migration.version)
  const staging = `${release}.staging`
  const manifest = await verifyManifest(staging, migration)
  assert(!(await exists(release)), "Release already exists")
  const check = await migration.check()
  await check.verify(staging)
  await verifyManifest(staging, migration)
  for (const [file, info] of Object.entries(await inventory(staging)))
    await chmod(path.join(staging, file), info.mode & 0o111 ? 0o555 : 0o444)
  await writeFile(
    path.join(staging, "manifest.json"),
    JSON.stringify({ ...manifest, files: await inventory(staging) }, null, 2) + "\n",
  )
  await chmod(path.join(staging, "manifest.json"), 0o444)
  await rename(staging, release)
  await verifyManifest(release, migration)
  const marker = path.join(app, `checks/upgrade-${migration.id}-verified.json`)
  await safePath(marker)
  if (await exists(marker)) {
    // Re-sealing the same version supersedes the previous marker; a foreign version must not be touched.
    const previous = await Bun.file(marker).json()
    assert(previous && previous.version === migration.version, "Verification marker belongs to a different version")
    await unlink(marker)
  }
  await writeFile(
    marker,
    JSON.stringify({
      version: migration.version,
      release,
      manifest: await hashFile(path.join(release, "manifest.json")),
      verified: new Date().toISOString(),
    }) + "\n",
    { flag: "wx", mode: 0o600 },
  )
  console.log(JSON.stringify({ sealed: true, verified: true, version: migration.version }))
}

export async function rehearsal(migration: Migration, directory?: string) {
  if (activationOf(migration) === "release") return rehearsalRelease(migration, directory)
  await rehearsalPair(migration, directory)
}

async function rehearsalPair(
  migration: Migration,
  directory = path.join(app, `backups/upgrade-${migration.id}-${crypto.randomUUID()}`),
) {
  const release = releaseAt(migration.version)
  const oldRelease = releaseAt(migration.from)
  await safePath(directory)
  await verifyManifest(release, migration)
  const free = await statfs(app)
  assert(free.bavail * free.bsize > (await stat(live)).size * 3 + 5 * 1024 ** 3, "Insufficient backup space")
  // The rehearsal works entirely on copies, so the live installation may keep running: the online
  // backup is a consistent snapshot. The strict idle checks stay on activation, which switches for real.
  await mkdir(directory, { mode: 0o700 })
  await backup(live, path.join(directory, "before.db"))
  await backup(ensemble, path.join(directory, "ensemble.db"))
  for (const [source, name] of [
    [config, "config"],
    [state, "state"],
    [path.join(app, "installation.json"), "installation.json"],
    [path.join(app, "README.md"), "README.md"],
  ] as const)
    await cp(source, path.join(directory, name), {
      recursive: true,
      force: false,
      errorOnExist: true,
      verbatimSymlinks: true,
    })
  const before = databaseFingerprint(path.join(directory, "before.db"))
  migration.assertBefore(before)
  const home = path.join(directory, "work")
  await mkdir(home)
  const candidate = path.join(home, "candidate.db")
  await copyFile(path.join(directory, "before.db"), candidate, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
  const copiedConfig = path.join(home, "config")
  await privateCopy(config, copiedConfig)
  assert(
    !(await exists(path.join(copiedConfig, "opencode.jsonc"))),
    "Additional copied JSONC configuration requires validation",
  )
  const configJSON = await hashFile(path.join(copiedConfig, "opencode.json"))
  const settings: Settings = Bun.JSONC.parse(await Bun.file(path.join(copiedConfig, "opencode.json")).text()) as Settings
  await migration.assertProviders?.(settings)
  const replacements = new Map(
    [path.join(app, "current"), oldRelease].flatMap((root) =>
      migration.pluginPaths.map(
        (name) => [path.join(root, "plugins", name), path.join(release, "plugins", name)] as const,
      ),
    ),
  )
  if (!migration.allowForeignPlugins)
    assert.equal(settings.plugins.length, migration.pluginPaths.length, "Unexpected configured plugin set")
  settings.plugins = settings.plugins.map((item) => {
    const configured = typeof item === "string" ? item : item.package
    const replacement = replacements.get(configured)
    if (replacement) return typeof item === "string" ? replacement : { ...item, package: replacement }
    // Out-of-release plugin paths (user forks outside the managed releases) pass through untouched.
    assert(
      migration.allowForeignPlugins === true &&
        !configured.startsWith(path.join(app, "current") + path.sep) &&
        !configured.startsWith(oldRelease + path.sep),
      "Unexpected configured plugin path",
    )
    return item
  })
  settings.policies = settings.policies?.map((rule) => {
    const replacement =
      rule.action === "integration.use" && rule.resource.startsWith("plugin:")
        ? replacements.get(rule.resource.slice(7))
        : undefined
    return replacement ? { ...rule, resource: `plugin:${replacement}` } : rule
  })
  await writeFile(path.join(copiedConfig, "opencode.json"), JSON.stringify(settings) + "\n", { mode: 0o600 })
  const check = await migration.check()
  const started = Date.now()
  await check.inspect({ release, home, database: candidate, config: copiedConfig })
  const maintenanceArchivesRestored = restoreSweep(path.join(directory, "before.db"), candidate, started, Date.now())
  checkpoint(candidate)
  const migrationsApplied = migration.verifyMigration(path.join(directory, "before.db"), candidate)
  const after = databaseFingerprint(candidate)
  migration.assertAfter?.(before, after)
  const drill = path.join(directory, "rollback-drill")
  await mkdir(drill, { mode: 0o700 })
  // The drill reuses switchPair/restorePair verbatim; both assert an idle database, which activation
  // will have for real after a shutdown. Copies of the live snapshot and the verified candidate
  // inherit claimed sessions and inbox rows, so each drill copy is sanitized to that shutdown state
  // and fingerprinted locally. The report's own before/after stay the untouched fingerprints.
  const sanitizeShutdownState = (file: string) => {
    const db = new Database(file)
    try {
      db.run("UPDATE session_v2 SET time_suspended = NULL, time_compacting = NULL, resume_attempts = 0")
      db.run("DELETE FROM session_inbox")
    } finally {
      db.close()
    }
  }
  const trial = {
    directory: drill,
    database: path.join(drill, "active.db"),
    candidate: path.join(drill, "candidate.db"),
    current: path.join(drill, "current"),
    oldRelease,
    newRelease: release,
    before,
    after,
  }
  await copyFile(
    path.join(directory, "before.db"),
    trial.database,
    constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
  )
  sanitizeShutdownState(trial.database)
  checkpoint(trial.database)
  trial.before = databaseFingerprint(trial.database)
  await copyFile(candidate, trial.candidate, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
  sanitizeShutdownState(trial.candidate)
  checkpoint(trial.candidate)
  trial.after = databaseFingerprint(trial.candidate)
  await symlink(path.relative(drill, oldRelease), trial.current)
  await switchPair(trial)
  await restorePair(trial)
  const report: Report = {
    directory,
    candidate,
    oldRelease,
    before,
    after,
    ensemble: databaseFingerprint(path.join(directory, "ensemble.db")),
    config: await tree(path.join(directory, "config")),
    configJSON,
    state: await tree(path.join(directory, "state")),
    version: migration.version,
    phase: "rehearsed",
    rollbackDrill: true,
    maintenanceArchivesRestored,
    migrations: migrationsApplied,
    created: new Date().toISOString(),
  }
  await journal(path.join(directory, "report.json"), report)
  console.log(
    JSON.stringify({
      rehearsed: true,
      directory,
      sessions: after.session_v2.rows,
      messages: after.session_message.rows,
      migrations: migrationsApplied,
      rollbackDrill: true,
      maintenanceArchivesRestored,
    }),
  )
  return report
}


function sessionCounts(file: string) {
  const db = new Database(file, { readonly: true })
  try {
    return {
      sessions: db.query<{ count: number }, []>("SELECT count(*) AS count FROM session_v2").get()!.count,
      messages: db.query<{ count: number }, []>("SELECT count(*) AS count FROM session_message").get()!.count,
    }
  } finally {
    db.close()
  }
}

async function releaseMigrationLock(operation: { id: string }) {
  const lock = path.join(app, "migration.lock")
  await safePath(lock)
  if (!(await exists(lock))) return
  assert.equal((await Bun.file(lock).json()).id, operation.id, "Migration lock ownership changed")
  await unlink(lock)
}

/** Migrate the live database in place while baseline processes keep running, then swap the symlink. */
export async function activateRolling(migration: Migration) {
  assert.equal(activationOf(migration), "rolling", "Step has no rolling activation")
  assert(migration.databaseMigrations.length > 0, "Rolling activation requires database migrations")
  const release = releaseAt(migration.version)
  const oldRelease = releaseAt(migration.from)
  const base = path.join(app, "data/opencode")
  const file = operationFile(app, migration)
  const lock = path.join(app, "migration.lock")
  await assertTerminalOperations(app, migration.earlier)
  const unlock = await coordinator(app)
  let operation: OperationRecord | undefined
  let resuming = false
  let cutoverStarted = false
  let switched = false
  let report: {
    directory: string
    candidate: string
    oldRelease: string
    after: { session_v2: { rows: number }; session_message: { rows: number } }
    migrations: number
    schema: string
    version: string
    phase: string
    mode: string
    created: string
  } | undefined
  try {
    await assertVerifiedMarker(migration, release)
    const settings: Settings = Bun.JSONC.parse(await Bun.file(path.join(config, "opencode.json")).text()) as Settings
    migration.assertPlugins(settings, migration)
    await verifyManifest(release, migration)
    assert.equal(
      (await Bun.file(path.join(oldRelease, "manifest.json")).json()).version,
      migration.from,
      "Original release manifest mismatch",
    )

    const active = (await exists(file)) ? await readOperation(app, migration) : undefined
    if (
      active &&
      (active.phase === "migrating" || (active.phase === "preparing" && (await exists(lock))))
    ) {
      assert.equal(active.mode, "rolling", "Unexpected operation mode")
      operation = active
      resuming = true
      if (await exists(lock)) {
        const owner = await Bun.file(lock).json()
        assert.equal(owner.id, active.id, "Foreign migration lock")
        assert.equal(owner.directory, active.directory, "Foreign migration lock")
        assert.equal(owner.version, active.version, "Foreign migration lock")
      }
    } else {
      if (active?.phase === "preparing") {
        assert(!(await exists(lock)), "Migration lock exists without a resumable operation")
        await journal(file, { ...active, phase: "restored" })
      } else {
        assert(!active || active.phase === "restored", "Previous operation requires recovery")
      }
      assert(!(await exists(lock)), "Migration requires recovery first")
      assert.equal(await realpath(path.join(app, "current")), oldRelease, "Unexpected original release")
      operation = {
        id: crypto.randomUUID(),
        directory: path.join(app, `backups/upgrade-${migration.id}-${crypto.randomUUID()}`),
        version: migration.version,
        phase: "preparing",
        mode: "rolling",
      }
      await safePath(operation.directory)
      await journal(file, operation)
    }

    const current = await realpath(path.join(app, "current"))
    assert(current === oldRelease || current === release, "Current release changed independently")
    await assertRollingPreflight({
      migration,
      settings,
      database: live,
      data: base,
      baseline: !resuming,
    })

    if (resuming) {
      const reportFile = path.join(operation.directory, "report.json")
      await safePath(reportFile)
      report = await Bun.file(reportFile).json()
      assert(
        report &&
          report.mode === "rolling" &&
          report.version === migration.version &&
          report.directory === operation.directory &&
          report.oldRelease === oldRelease &&
          typeof report.migrations === "number" &&
          typeof report.schema === "string" &&
          report.after?.session_v2 &&
          report.after?.session_message,
        "Invalid rolling rehearsal report",
      )
      assert.equal(
        report.candidate,
        path.join(operation.directory, "work/candidate.db"),
        "Unauthorized rolling candidate database",
      )
      await safePath(report.candidate)
    } else {
      await mkdir(operation.directory, { recursive: true, mode: 0o700 })
      await backup(live, path.join(operation.directory, "before.db"))
      await backup(ensemble, path.join(operation.directory, "ensemble.db"))
      for (const [source, name] of [
        [config, "config"],
        [state, "state"],
      ] as const)
        await cp(source, path.join(operation.directory, name), {
          recursive: true,
          force: false,
          errorOnExist: true,
          verbatimSymlinks: true,
        })
      const work = path.join(operation.directory, "work")
      await mkdir(work, { mode: 0o700 })
      const candidate = path.join(work, "candidate.db")
      const before = path.join(operation.directory, "before.db")
      await copyFile(before, candidate, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
      const applied = await applyOnlineMigrations(candidate, migration.databaseMigrations)
      const verified = migration.verifyMigration(before, candidate)
      assert.equal(applied, verified, "Online migration diverged from verified candidate")
      const schema = fingerprint(candidate)
      const counts = sessionCounts(candidate)
      report = {
        directory: operation.directory,
        candidate,
        oldRelease,
        after: {
          session_v2: { rows: counts.sessions },
          session_message: { rows: counts.messages },
        },
        migrations: verified,
        schema,
        version: migration.version,
        phase: "rehearsed",
        mode: "rolling",
        created: new Date().toISOString(),
      }
      await journal(path.join(operation.directory, "report.json"), report)
    }

    if (current === oldRelease) {
      await claimOperationLock(operation)
      cutoverStarted = true
      await journal(file, { ...operation, phase: "migrating" })
      await applyOnlineMigrations(live, migration.databaseMigrations)
      assert.equal(fingerprint(live), report.schema, "Live schema differs from verified candidate")
      const switchFile = path.join(operation.directory, "switch.json")
      await safePath(switchFile)
      if (await exists(switchFile)) {
        await restoreRelease({
          id: migration.id,
          current: path.join(app, "current"),
          oldRelease,
          newRelease: release,
          directory: operation.directory,
        })
        await unlink(switchFile)
      }
      await switchRelease({
        id: migration.id,
        current: path.join(app, "current"),
        oldRelease,
        newRelease: release,
        directory: operation.directory,
      })
      switched = true
    } else {
      await claimOperationLock(operation)
      cutoverStarted = true
      switched = true
      await journal(file, { ...operation, phase: "migrating" })
      assert.equal(fingerprint(live), report.schema, "Live schema differs from verified candidate")
    }

    await safePath(path.join(operation.directory, "installation.json"))
    const installation = await Bun.file(path.join(operation.directory, "installation.json")).json()
    await safePath(path.join(app, "installation.json"))
    await journal(path.join(app, "installation.json"), {
      ...installation,
      version: migration.version,
      phase: "installed",
      installedAt: new Date().toISOString(),
      release: path.relative(app, release),
      upgradeBackup: operation.directory,
      checks: { manifest: true, isolatedServer: true, isolatedTui: true, historyPreserved: true, schemaMatched: true },
    })
    await safePath(path.join(operation.directory, "README.md"))
    const readme = await Bun.file(path.join(operation.directory, "README.md")).text()
    await safePath(path.join(app, "README.md"))
    await writeFile(path.join(app, "README.md"), migration.readme(readme, report))
    await journal(path.join(operation.directory, "activation.json"), {
      version: migration.version,
      activated: new Date().toISOString(),
      mode: "rolling",
      backup: operation.directory,
      migrations: report.migrations,
      schema: report.schema,
      sessions: report.after.session_v2.rows,
      messages: report.after.session_message.rows,
    })
    await journal(file, { ...operation, phase: "switched" })
    await releaseMigrationLock(operation)
    console.log(
      JSON.stringify({
        activated: true,
        mode: "rolling",
        version: migration.version,
        backup: operation.directory,
      }),
    )
  } catch (error) {
    if (operation) {
      if (!cutoverStarted) {
        if (!resuming) await journal(file, { ...operation, phase: "restored" })
      } else {
        const current = await realpath(path.join(app, "current")).catch(() => undefined)
        let applied = 0
        try {
          applied = appliedMigrationIds(live, migration.databaseMigrations).length
        } catch {}
        if (current === oldRelease && applied === 0 && !switched) {
          await journal(file, { ...operation, phase: "restored" })
          await releaseMigrationLock(operation)
        } else {
          await journal(file, { ...operation, phase: "migrating" })
        }
      }
    }
    throw error
  } finally {
    unlock()
  }
}

async function restoreRollingOperation(migration: Migration, active: OperationRecord) {
  const release = releaseAt(migration.version)
  const oldRelease = releaseAt(migration.from)
  await assertTerminalOperations(app, migration.earlier)
  const current = await realpath(path.join(app, "current"))
  assert(current === oldRelease || current === release, "Current release changed independently")
  const lock = await claimOperationLock(active)
  const switchFile = path.join(active.directory, "switch.json")
  await safePath(switchFile)
  if (await exists(switchFile)) {
    await restoreRelease({
      id: migration.id,
      current: path.join(app, "current"),
      oldRelease,
      newRelease: release,
      directory: active.directory,
    })
  } else assert.equal(current, oldRelease, "Original release is not active")
  await journal(operationFile(app, migration), { ...active, phase: "restored" })
  await releaseMigrationLock(active)
  assert(!(await exists(lock)), "Migration lock was not released")
  console.log(JSON.stringify({ restored: true, mode: "rolling", backup: active.directory }))
}

export async function activate(migration: Migration) {
  if (activationOf(migration) === "release") return activateRelease(migration)
  const release = releaseAt(migration.version)
  const lock = path.join(app, "migration.lock")
  const guard = await beginOperation(app, migration)
  const operation = guard.operation
  try {
    await assertVerifiedMarker(migration, release)
    const settings: Settings = Bun.JSONC.parse(await Bun.file(path.join(config, "opencode.json")).text()) as Settings
    migration.assertPlugins(settings, migration)
    assertClosed(live)
    assertClosed(ensemble)
    assertIdle(live)
    const report = await rehearsalPair(migration)
    assert(isDeepStrictEqual(report.ensemble, databaseFingerprint(ensemble)), "Ensemble data changed")
    assert(isDeepStrictEqual(report.config, await tree(config)), "Configuration changed")
    assert.equal(report.configJSON, await hashFile(path.join(config, "opencode.json")), "Configuration target changed")
    assert(isDeepStrictEqual(report.state, await tree(state)), "Client state changed")
    await journal(path.join(app, `upgrade-${migration.id}.json`), { ...operation, phase: "switching" })
    await switchPair({
      database: live,
      candidate: report.candidate,
      current: path.join(app, "current"),
      oldRelease: releaseAt(migration.from),
      newRelease: release,
      directory: report.directory,
      before: report.before,
      after: report.after,
    })
    await verifyManifest(release, migration)
    migration.verifyMigration(path.join(report.directory, "before.db"), live)
    assertIdle(live)
    const installed = new Database(live, { readonly: true })
    try {
      assert.equal(Object.values(installed.query("PRAGMA integrity_check").get()!)[0], "ok")
      assert.equal(
        installed.query<{ count: number }, []>("SELECT count(*) AS count FROM pragma_foreign_key_check").get()!.count,
        0,
      )
    } finally {
      installed.close()
    }
    const result = Bun.spawnSync([path.join(release, "host/bin/opencode"), "--version"], {
      stdout: "pipe",
      stderr: "pipe",
    })
    assert.equal(result.exitCode, 0)
    assert.equal(result.stdout.toString().trim(), `opencode v${migration.version}`)
    await safePath(path.join(app, "installation.json"))
    const installation = migration.installation
      ? migration.installation(report)
      : {
          ...(await Bun.file(path.join(report.directory, "installation.json")).json()),
          version: migration.version,
          phase: "installed",
          installedAt: new Date().toISOString(),
          release: path.relative(app, release),
          upgradeBackup: report.directory,
          checks: { manifest: true, isolatedServer: true, isolatedTui: true, historyPreserved: true },
        }
    await journal(path.join(app, "installation.json"), installation)
    await safePath(path.join(app, "README.md"))
    const readme = await Bun.file(path.join(report.directory, "README.md")).text()
    await writeFile(path.join(app, "README.md"), migration.readme(readme, report))
    await journal(path.join(app, `upgrade-${migration.id}.json`), { ...operation, phase: "activated" })
    await journal(path.join(report.directory, "activation.json"), {
      version: migration.version,
      activated: new Date().toISOString(),
      sessions: report.after.session_v2.rows,
      messages: report.after.session_message.rows,
    })
    await unlink(lock)
    await migration.afterSwitch?.(release)
    console.log(JSON.stringify({ activated: true, version: migration.version, backup: report.directory }))
  } catch (error) {
    await restoreOperation(migration)
    throw error
  } finally {
    await guard.close()
  }
}

export async function restoreOperation(migration: Migration) {
  const release = releaseAt(migration.version)
  const oldRelease = releaseAt(migration.from)
  const active = await readOperation(app, migration)
  await assertTerminalOperations(app, migration.earlier)
  const current = await realpath(path.join(app, "current"))
  assert(current === oldRelease || current === release, "Current release changed independently")
  const lock = await claimOperationLock(active)
  if (await recoverUnswitched(app, path.join(app, "current"), oldRelease, migration)) {
    await unlink(lock)
    console.log(JSON.stringify({ restored: true, backup: active.directory, switchStarted: false }))
    return
  }
  for (const name of ["report.json", "installation.json", "README.md"])
    await safePath(path.join(active.directory, name))
  const report = await Bun.file(path.join(active.directory, "report.json")).json()
  assert(report && report.version === migration.version && report.phase === "rehearsed", "Invalid rehearsal report")
  assert.equal(report.directory, active.directory, "Unauthorized rehearsal directory")
  assert.equal(report.candidate, path.join(active.directory, "work/candidate.db"), "Unauthorized candidate database")
  assert.equal(report.oldRelease, oldRelease, "Unauthorized original release")
  for (const name of ["installation.json", "README.md"]) await safePath(path.join(app, name))
  if (await exists(live)) assertClosed(live)
  assertClosed(ensemble)
  assert(
    isDeepStrictEqual(report.ensemble, databaseFingerprint(ensemble)),
    "Ensemble changed; manual reconciliation required",
  )
  assert(isDeepStrictEqual(report.config, await tree(config)), "Configuration changed; manual reconciliation required")
  assert.equal(report.configJSON, await hashFile(path.join(config, "opencode.json")), "Configuration target changed")
  assert(isDeepStrictEqual(report.state, await tree(state)), "Client state changed; manual reconciliation required")
  await restorePair({
    directory: active.directory,
    database: live,
    candidate: report.candidate,
    current: path.join(app, "current"),
    oldRelease,
    newRelease: release,
  })
  await journal(
    path.join(app, "installation.json"),
    await Bun.file(path.join(active.directory, "installation.json")).json(),
  )
  await writeFile(path.join(app, "README.md"), await Bun.file(path.join(active.directory, "README.md")).text())
  await journal(path.join(app, `upgrade-${migration.id}.json`), { ...active, phase: "restored" })
  await unlink(lock)
  await migration.afterSwitch?.(oldRelease)
  console.log(JSON.stringify({ restored: true, backup: active.directory }))
}

export async function rollback(migration: Migration) {
  const unlock = await coordinator(app)
  try {
    const file = operationFile(app, migration)
    const active = (await exists(file)) ? await readOperation(app, migration) : undefined
    if (active?.mode === "rolling") return await restoreRollingOperation(migration, active)
    if (activationOf(migration) === "release") return await restoreReleaseOperation(migration)
    await restoreOperation(migration)
  } finally {
    unlock()
  }
}

async function activateRelease(migration: Migration) {
  // beginOperation skips the pair check for this mode, so the journal guard is explicit here.
  await assertTerminalOperations(app, migration.earlier)
  const release = releaseAt(migration.version)
  const oldRelease = releaseAt(migration.from)
  const lock = path.join(app, "migration.lock")
  const guard = await beginOperation(app, migration)
  const operation = guard.operation
  try {
    await assertVerifiedMarker(migration, release)
    const settings: Settings = Bun.JSONC.parse(await Bun.file(path.join(config, "opencode.json")).text()) as Settings
    migration.assertPlugins(settings, migration)

    const check = await migration.check()
    assert(check.schema, "Release activation requires a schema check")
    assert.equal(
      fingerprint(live),
      await check.schema(),
      "Live schema differs from the candidate; stop opencode2 and use pair activation",
    )

    const { sessions, messages } = countSessions()

    const installation = await Bun.file(path.join(app, "installation.json")).json()
    const readme = await Bun.file(path.join(app, "README.md")).text()
    await mkdir(operation.directory, { recursive: true, mode: 0o700 })
    await switchRelease({
      id: migration.id,
      current: path.join(app, "current"),
      oldRelease,
      newRelease: release,
      directory: operation.directory,
    })

    await safePath(path.join(app, "installation.json"))
    await journal(path.join(app, "installation.json"), {
      ...installation,
      version: migration.version,
      phase: "installed",
      installedAt: new Date().toISOString(),
      release: path.relative(app, release),
      upgradeBackup: operation.directory,
      checks: { manifest: true, isolatedServer: true, isolatedTui: false, schemaMatched: true },
    })
    await safePath(path.join(app, "README.md"))
    await writeFile(
      path.join(app, "README.md"),
      migration.readme(readme, {
        directory: operation.directory,
        after: { session_v2: { rows: sessions }, session_message: { rows: messages } },
        migrations: 0,
      }),
    )
    await journal(path.join(app, "upgrade-" + migration.id + ".json"), {
      ...operation,
      phase: "activated",
      mode: "release",
      sessions,
      messages,
    })
    await unlink(lock)
    console.log(JSON.stringify({ activated: true, mode: "release", version: migration.version }))
  } catch (error) {
    await restoreReleaseOperation(migration)
    throw error
  } finally {
    await guard.close()
  }
}

async function restoreReleaseOperation(migration: Migration) {
  const release = releaseAt(migration.version)
  const oldRelease = releaseAt(migration.from)
  const active = await readOperation(app, migration)
  await assertTerminalOperations(app, migration.earlier)
  const current = await realpath(path.join(app, "current"))
  assert(current === oldRelease || current === release, "Current release changed independently")
  const lock = await claimOperationLock(active)
  const file = path.join(active.directory, "switch.json")
  await safePath(file)
  if (await exists(file)) {
    await restoreRelease({
      id: migration.id,
      current: path.join(app, "current"),
      oldRelease,
      newRelease: release,
      directory: active.directory,
    })
  } else assert.equal(current, oldRelease, "Original release is not active")
  await journal(path.join(app, "upgrade-" + migration.id + ".json"), { ...active, phase: "restored" })
  await unlink(lock)
  console.log(JSON.stringify({ restored: true, mode: "release" }))
}

async function rehearsalRelease(migration: Migration, directory?: string) {
  const root = directory ?? (await mkdtemp(path.join(app, "checks/upgrade-" + migration.id + "-release-")))
  const oldRelease = path.join(root, "releases", migration.from)
  const newRelease = path.join(root, "releases", migration.version)
  await mkdir(oldRelease, { recursive: true, mode: 0o700 })
  await mkdir(newRelease, { recursive: true, mode: 0o700 })
  await symlink(path.relative(root, oldRelease), path.join(root, "current"))
  await writeFile(path.join(root, "installation.json"), JSON.stringify({ version: migration.from }) + "\n")
  await writeFile(path.join(root, "README.md"), "Installed host: **" + migration.from + "**\n")
  const check = await migration.check()
  assert(check.schema, "Release activation requires a schema check")
  // Fail here when the live schema drifted, instead of only at the real activation.
  assert.equal(
    fingerprint(live),
    await check.schema(),
    "Live schema differs from the candidate; stop opencode2 and use pair activation",
  )
  const operation = path.join(root, "operation")
  await mkdir(operation, { mode: 0o700 })
  await switchRelease({ id: migration.id, current: path.join(root, "current"), oldRelease, newRelease, directory: operation })
  assert.equal(await realpath(path.join(root, "current")), newRelease)
  await restoreRelease({ id: migration.id, current: path.join(root, "current"), oldRelease, newRelease, directory: operation })
  assert.equal(await realpath(path.join(root, "current")), oldRelease)
  console.log(JSON.stringify({ rehearsed: true, mode: "release", version: migration.version }))
  return { directory: operation, version: migration.version }
}

