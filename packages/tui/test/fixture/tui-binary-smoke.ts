import { mkdtemp, readdir, stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const binary = path.resolve(process.argv[2] ?? "")
const version = process.argv[3]
const profile =
  process.argv[4] && !process.argv[4].startsWith("--")
    ? await Bun.file(process.argv[4]).json()
    : { enabled_providers: [] }
const diagnostics = !process.argv.includes("--no-diagnostics")
if (!process.argv[2] || !version)
  throw new Error("Usage: tui-binary-smoke.ts <binary> <version> [profile.json] [--no-diagnostics]")
if (
  Object.keys(profile).some(
    (key) =>
      !["provider", "enabled_providers", "disabled_providers", "model", "small_model", "references"].includes(key),
  )
) {
  throw new Error(
    "Fixture profiles may contain only provider/model/reference configuration; do not use a personal config file",
  )
}
const directory = await mkdtemp(path.join(os.tmpdir(), "opencode-binary-smoke-"))
const logs = path.join(directory, "data/opencode/log/tui-diagnostics")
const socket = `opencode-binary-smoke-${process.pid}`
const target = "smoke:0.0"
const child = { pid: undefined as number | undefined }
// Do not inherit credentials, user configuration, terminal controls or diagnostic overrides.
const env = {
  PATH: process.env.PATH,
  TMPDIR: process.env.TMPDIR,
  HOME: directory,
  PWD: directory,
  XDG_CONFIG_HOME: path.join(directory, "config"),
  XDG_DATA_HOME: path.join(directory, "data"),
  XDG_STATE_HOME: path.join(directory, "state"),
  XDG_CACHE_HOME: path.join(directory, "cache"),
  TERM: "xterm-256color",
  OPENCODE_PURE: "1",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
  OPENCODE_DISABLE_MODELS_FETCH: "1",
  OPENCODE_DISABLE_PROJECT_CONFIG: "1",
  OPENCODE_CONFIG_CONTENT: JSON.stringify({
    ...profile,
    autoupdate: false,
    plugin: [],
    mcp: {},
    lsp: false,
    formatter: false,
  }),
}

function tmux(...args: string[]) {
  const result = Bun.spawnSync(["tmux", "-L", socket, ...args], { env, stdout: "pipe", stderr: "pipe" })
  if (result.exitCode !== 0) throw new Error(`tmux ${args[0]}: ${result.stderr.toString()}`)
  return result.stdout.toString()
}

async function waitFor(check: () => boolean | Promise<boolean>, label: string) {
  const deadline = Date.now() + 30000
  while (!(await check())) {
    if (tmux("display-message", "-p", "-t", target, "#{pane_dead}").trim() === "1") {
      throw new Error(`Binary smoke failed: process exited during ${label}`)
    }
    if (Date.now() > deadline) throw new Error(`Binary smoke failed: ${label}`)
    await Bun.sleep(100)
  }
}

async function rows() {
  const files = await readdir(logs).catch(() => [])
  if (files.length !== 1) return []
  const text = await Bun.file(path.join(logs, files[0])).text()
  return text
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

try {
  const output = Bun.spawnSync([binary, "--version"], { cwd: directory, env, stdout: "pipe", stderr: "pipe" })
  if (output.exitCode !== 0 || output.stdout.toString().trim() !== version) throw new Error("Incorrect binary version")
  tmux(
    "-f",
    "/dev/null",
    "new-session",
    "-d",
    "-s",
    "smoke",
    "-x",
    "110",
    "-y",
    "40",
    "-c",
    directory,
    "/bin/sleep",
    "300",
  )
  tmux("set-option", "-t", "smoke", "remain-on-exit", "on")
  tmux("respawn-pane", "-k", "-t", target, binary)
  child.pid = Number(tmux("display-message", "-p", "-t", target, "#{pane_pid}").trim())
  if (diagnostics) await waitFor(async () => (await rows()).some((row) => row.sequence > 0), "automatic heartbeat")
  await waitFor(() => tmux("capture-pane", "-p", "-t", target).includes("ctrl+p commands"), "startup UI")
  const initial = (await rows()).at(-1)
  if (diagnostics && (initial.pid !== child.pid || initial.version !== version || initial.renderer.destroyed)) {
    throw new Error("Unexpected diagnostic identity or renderer state")
  }
  const files = await readdir(logs).catch(() => [])
  if (
    diagnostics &&
    (((await stat(logs)).mode & 0o777) !== 0o700 || ((await stat(path.join(logs, files[0]))).mode & 0o777) !== 0o600)
  ) {
    throw new Error("Diagnostic permissions are not private")
  }
  await Bun.write(path.join(directory, "home.txt"), tmux("capture-pane", "-p", "-t", target))
  if (!profile.provider || Object.keys(profile.provider).length === 0) {
    await waitFor(
      () => /Connect a provider\s+esc/.test(tmux("capture-pane", "-p", "-t", target)),
      "fresh-profile provider modal",
    )
  }
  if (/Connect a provider\s+esc/.test(tmux("capture-pane", "-p", "-t", target))) {
    tmux("send-keys", "-t", target, "Escape")
    await waitFor(
      () => !/Connect a provider\s+esc/.test(tmux("capture-pane", "-p", "-t", target)),
      "startup modal dismissal",
    )
  }
  tmux("send-keys", "-t", target, "C-p")
  await waitFor(() => tmux("capture-pane", "-p", "-t", target).includes("Commands"), "visible command palette")
  if (diagnostics)
    await waitFor(
      async () =>
        (await rows()).some(
          (row) => row.counters.palette.count > 0 && row.counters.frame.count > initial.counters.frame.count,
        ),
      "palette and frame counters",
    )
  await Bun.write(path.join(directory, "palette.txt"), tmux("capture-pane", "-p", "-t", target))
  tmux("send-keys", "-t", target, "Escape")
  await waitFor(() => !tmux("capture-pane", "-p", "-t", target).includes("Commands"), "palette dismissal")
  console.log(
    JSON.stringify({
      result: "passed",
      binary,
      version,
      directory,
      log: files[0] ? path.join(logs, files[0]) : undefined,
    }),
  )
} catch (error) {
  try {
    await Bun.write(path.join(directory, "failure.txt"), tmux("capture-pane", "-p", "-t", target, "-S", "-200"))
  } catch {}
  console.error(`Binary smoke artifacts retained at ${directory}`)
  throw error
} finally {
  if (child.pid) {
    try {
      process.kill(child.pid, "SIGTERM")
    } catch {}
  }
  Bun.spawnSync(["tmux", "-L", socket, "kill-server"], { env, stdout: "ignore", stderr: "ignore" })
}
