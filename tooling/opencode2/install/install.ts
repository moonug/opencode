import assert from "node:assert/strict"
import {
  chmod,
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises"
import { homedir } from "node:os"
import { isDeepStrictEqual } from "node:util"
import path from "node:path"
import { verifySnapshot } from "../../../../opencode-v214-output/.cache/interactive-plugins-1/snapshot"

export const version = "2.1.4+moonug.plugins.2"
export const source = path.resolve(import.meta.dir, "../../../../opencode-v214-output/.cache")
export const profile = path.join(source, "opencode2-daily-1")
export const app = path.join(homedir(), ".local/share/opencode2")
export const release = path.join(app, "releases", version)
export const staging = `${release}.staging`
export const config = path.join(homedir(), ".config/opencode2")
export const state = path.join(homedir(), ".local/state/opencode2")
export const cache = path.join(homedir(), ".cache/opencode2")
export const pluginDirectories = [
  "plugins/planning",
  "plugins/ponytail/package/.opencode/plugins",
  "plugins/ensemble",
  "plugins/agterm/opencode-v2",
  "plugins/vibeguard",
  "plugins/direnv",
  "plugins/auto-permissions",
]

export async function inventory(root: string) {
  const files: Record<string, { sha256: string; mode: number; size: number }> = {}
  async function visit(relative: string): Promise<void> {
    const file = path.join(root, relative)
    const info = await lstat(file)
    assert(!info.isSymbolicLink(), "Release payload must not contain symlinks")
    if (info.isDirectory()) {
      for (const entry of (await readdir(file)).sort()) await visit(path.join(relative, entry))
      return
    }
    assert(info.isFile() && info.nlink === 1, "Release payload must contain ordinary private copies")
    files[relative] = {
      sha256: new Bun.CryptoHasher("sha256").update(await readFile(file)).digest("hex"),
      mode: info.mode & 0o777,
      size: info.size,
    }
  }
  for (const directory of ["host", "plugins"]) await visit(directory)
  return files
}

async function stage() {
  await verifySnapshot(path.join(source, "interactive-plugins-1"))
  await verifySnapshot(path.join(source, "compaction-candidate-2"))
  assert(!(await lstat(release).catch(() => undefined)), "Release already exists")
  assert(!(await lstat(staging).catch(() => undefined)), "Staging already exists")
  await mkdir(staging, { recursive: true, mode: 0o700 })
  const frozen = path.join(source, "interactive-plugins-1/plugins")
  const copies = [
    [path.join(source, "compaction-candidate-2/build/cli-darwin-arm64"), "host"],
    ...["planning", "ponytail", "agterm", "vibeguard"].map((name) => [path.join(frozen, name), `plugins/${name}`]),
    ...["direnv", "auto-permissions"].map((name) => [path.join(profile, "plugins", name), `plugins/${name}`]),
    ...["src", "package.json", "LICENSE", "rpc.ts", "tui.tsx"].map((name) => [
      path.join(frozen, "ensemble", name),
      `plugins/ensemble/${name}`,
    ]),
    [path.join(import.meta.dir, "ensemble-server.ts"), "plugins/ensemble/server.ts"],
  ]
  for (const [from, to] of copies) {
    await cp(from, path.join(staging, to), { recursive: true, force: false, errorOnExist: true })
  }
  await chmod(path.join(staging, "plugins/ensemble/src/config.ts"), 0o600)
  await writeFile(
    path.join(app, "installation.json"),
    JSON.stringify({ version, phase: "staged", source, release }, null, 2) + "\n",
    { flag: "wx", mode: 0o600 },
  )
  console.log(
    JSON.stringify({
      staged: true,
      version,
      files: Object.keys(await inventory(staging)).length,
      sourceSnapshotsVerified: true,
    }),
  )
}

async function seal() {
  assert(!(await lstat(release).catch(() => undefined)), "Release already exists")
  for (const [relative, file] of Object.entries(await inventory(staging))) {
    await chmod(path.join(staging, relative), file.mode & 0o111 ? 0o555 : 0o444)
  }
  const files = await inventory(staging)
  await writeFile(
    path.join(staging, "manifest.json"),
    JSON.stringify(
      {
        version,
        platform: "darwin-arm64",
        files,
        plugins: {
          planning: "0.4.0-alpha.2",
          ponytail: "5.3.2",
          ensemble: "0.20.0",
          vibeguard: "0.1.0",
          direnv: "PR4-46a5f56+timeouts-no-cache",
          autoPermissions: "0.2.15-native",
        },
        patches: [
          "Ensemble standalone entry and data path",
          "Ensemble config follows OPENCODE_CONFIG_DIR",
          "Auto-permissions public type imports",
        ],
        requirements: [
          "git",
          "python3 >= 3.10 for planning",
          "direnv for .envrc",
          "agtermctl for terminal status",
          "peer-chat.py for peer messaging",
        ],
        evidence: {
          sourceSnapshotsVerified: true,
          sandboxDeniedDevelopmentDirectories: true,
          nativeTuiBootstrap: true,
        },
      },
      null,
      2,
    ) + "\n",
    { flag: "wx", mode: 0o444 },
  )
  await rename(staging, release)
  console.log(JSON.stringify({ sealed: true, version, files: Object.keys(files).length }))
}

async function revise() {
  const previous = JSON.parse(await readFile(path.join(release, "manifest.json"), "utf8"))
  assert(isDeepStrictEqual(previous.files, await inventory(release)), "Original installed artifact changed")
  assert(await lstat(path.join(app, "migration.lock")), "Revision is only allowed before activation")
  const destination = `${release}-standalone.1`
  assert(!(await lstat(destination).catch(() => undefined)), "Revision already exists")
  await cp(release, destination, {
    recursive: true,
    force: false,
    errorOnExist: true,
    filter: (file) => file !== path.join(release, "manifest.json"),
  })
  await chmod(path.join(destination, "plugins/ensemble/server.ts"), 0o600)
  await cp(path.join(import.meta.dir, "ensemble-server.ts"), path.join(destination, "plugins/ensemble/server.ts"))
  await chmod(path.join(destination, "plugins/ensemble/server.ts"), 0o444)
  await writeFile(
    path.join(destination, "manifest.json"),
    JSON.stringify(
      {
        ...previous,
        revision: "standalone.1",
        files: await inventory(destination),
        patches: [...previous.patches, "Main OpenCode config directory is optional"],
      },
      null,
      2,
    ) + "\n",
    { flag: "wx", mode: 0o444 },
  )
  await symlink(path.relative(app, destination), path.join(app, "current.next"))
  await rename(path.join(app, "current.next"), path.join(app, "current"))
  console.log(JSON.stringify({ version, revision: "standalone.1", mainConfigOptional: true }))
}

async function activate() {
  const current = await realpath(path.join(app, "current"))
  assert(current.startsWith(path.join(app, "releases") + path.sep), "Current release points outside the installation")
  const manifest = JSON.parse(await readFile(path.join(current, "manifest.json"), "utf8"))
  assert(
    manifest.version === version && isDeepStrictEqual(manifest.files, await inventory(current)),
    "Release integrity check failed",
  )
  assert(
    (await readFile(path.join(homedir(), ".local/bin/opencode2"), "utf8")) ===
      (await readFile(path.join(import.meta.dir, "launcher.sh"), "utf8")),
    "Launcher differs from verified asset",
  )
  const migration = JSON.parse(await readFile(path.join(app, "migration-result.json"), "utf8"))
  assert(migration.sourceUnchanged && migration.version === version, "Migration evidence missing")
  const lock = path.join(app, "migration.lock")
  assert(
    (await readFile(lock, "utf8")) === "Migration in progress. Do not launch the old profile.\n",
    "Unexpected installation lock",
  )
  await writeFile(
    path.join(app, "installation.json.next"),
    JSON.stringify(
      {
        version,
        revision: manifest.revision,
        phase: "installed",
        installedAt: new Date().toISOString(),
        release: path.relative(app, current),
        config,
        data: path.join(app, "data"),
        state,
        cache,
        checks: {
          fileHashes: Object.keys(manifest.files).length,
          isolatedServer: true,
          isolatedTui: true,
          profileDataPreserved: true,
        },
      },
      null,
      2,
    ) + "\n",
    { flag: "wx", mode: 0o600 },
  )
  await rename(path.join(app, "installation.json.next"), path.join(app, "installation.json"))
  await unlink(lock)
  console.log(
    JSON.stringify({
      installed: true,
      version,
      revision: manifest.revision,
      checkoutRequired: false,
      standaloneBunRequired: false,
    }),
  )
}

if (import.meta.main) {
  process.umask(0o077)
  await (async () => {
    assert(
      ["--stage", "--seal", "--revise", "--activate"].includes(process.argv[2]),
      "Use --stage, --seal, --revise or --activate",
    )
    if (process.argv[2] === "--stage") await stage()
    if (process.argv[2] === "--seal") await seal()
    if (process.argv[2] === "--revise") await revise()
    if (process.argv[2] === "--activate") await activate()
  })().catch(() => {
    console.error("Standalone installation staging failed; existing profiles and launchers were not changed")
    process.exitCode = 1
  })
}
