import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { mkdir, mkdtemp, open, realpath, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { OpenCode } from "../../../../opencode-v214-output/packages/client/src/promise/index"
import { app, cache, config, pluginDirectories, staging, state, version } from "./install"

process.umask(0o077)
const useProfile = process.argv.includes("--profile")
const target = process.argv[2] ? await realpath(process.argv[2]) : staging
assert(target.startsWith(path.join(app, "releases") + path.sep), "Expected an installed release")
await mkdir(path.join(app, "checks"), { recursive: true, mode: 0o700 })
const home = await mkdtemp(path.join(app, "checks/isolated-"))
for (const name of ["config", "data", "state", "cache", "tmp", "workspace"])
  await mkdir(path.join(home, name), { recursive: true })
await writeFile(
  path.join(home, "config/opencode.json"),
  JSON.stringify({
    plugins: pluginDirectories.map((directory) => path.join(target, directory)),
    agents: { "auto-permissions-reviewer": { permissions: [{ action: "*", resource: "*", effect: "deny" }] } },
    policies: [{ action: "provider.use", resource: "*", effect: "deny" }],
  }),
)
const policy = `(version 1)(allow default)(deny file-read* (subpath ${JSON.stringify(path.join(homedir(), "projects"))}))(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))`
const env = {
  HOME: useProfile ? homedir() : home,
  PATH: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin",
  SHELL: "/bin/sh",
  XDG_CONFIG_HOME: useProfile ? path.join(config, "xdg") : path.join(home, "xdg"),
  XDG_DATA_HOME: useProfile ? path.join(app, "data") : path.join(home, "data"),
  XDG_STATE_HOME: useProfile ? state : path.join(home, "state"),
  XDG_CACHE_HOME: useProfile ? cache : path.join(home, "cache"),
  TMPDIR: path.join(home, "tmp"),
  OPENCODE_CONFIG_DIR: useProfile ? config : path.join(home, "config"),
  OPENCODE_DB: useProfile ? path.join(app, "data/opencode/opencode.db") : path.join(home, "data/opencode/opencode.db"),
  OPENCODE_CONFIG_PROJECT_DISABLE: "1",
  OPENCODE_DISABLE_MODELS_FETCH: "1",
  OPENCODE_DISABLE_CLAUDE_CODE: useProfile ? undefined : "1",
  OPENCODE_CONFIG_CONTENT: JSON.stringify({ policies: [{ action: "provider.use", resource: "*", effect: "deny" }] }),
  AGTERM_SESSION_ID: "",
  AGTERM_STATUS_WRAPPER: path.join(target, "plugins/agterm/agterm-agent-status.sh"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
}
const command = ["/usr/bin/sandbox-exec", "-p", policy, path.join(target, "host/bin/opencode")]
const printed = Bun.spawnSync([...command, "--version"], { cwd: home, env, stdout: "pipe", stderr: "pipe" })
assert(
  printed.exitCode === 0 && printed.stdout.toString().trim() === `opencode v${version}`,
  "Isolated binary version check failed",
)
const password = crypto.randomUUID()
const log = await open(path.join(home, "server.log"), "wx", 0o600)
const ready = Promise.withResolvers<string>()
const child = Bun.spawn([...command, "serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"], {
  cwd: path.join(home, "workspace"),
  env: { ...env, OPENCODE_PASSWORD: password },
  stdin: "pipe",
  stdout: "pipe",
  stderr: log.fd,
})
const timer = setTimeout(() => child.kill("SIGTERM"), 90_000)
const drain = (async () => {
  let pending = ""
  for await (const chunk of child.stdout) {
    await log.write(chunk)
    pending += new TextDecoder().decode(chunk)
    const lines = pending.split("\n")
    pending = lines.pop() ?? ""
    for (const line of lines) {
      const match = line.match(/^\{"url":"(http:\/\/127\.0\.0\.1:\d+)"\}$/)
      if (match?.[1]) ready.resolve(match[1])
    }
  }
  ready.reject(new Error("Isolated host exited before readiness"))
})()
let phase = "startup"
try {
  const client = OpenCode.make({
    baseUrl: await ready.promise,
    headers: { authorization: `Basic ${btoa(`opencode:${password}`)}` },
  })
  const options = () => ({ signal: AbortSignal.timeout(20_000) })
  const info = await client.server.info(options())
  assert(info.pid === child.pid && info.version === version)
  const location = { directory: await realpath(path.join(home, "workspace")) }
  phase = "plugins"
  const expected = [
    "opencode-plan-review",
    "ponytail",
    "ensemble",
    "agterm.status",
    "opencode-vibeguard",
    "opencode-direnv",
    "opencode.auto-permissions.server",
  ]
  const deadline = Date.now() + 30_000
  while (true) {
    const plugins = (await client.plugin.list({ location }, options())).data
    if (plugins.some((plugin) => plugin.state.status === "failed")) {
      console.error(
        JSON.stringify(
          plugins
            .filter((plugin) => plugin.state.status === "failed")
            .map((plugin) => ({ id: plugin.id, failed: true })),
        ),
      )
      throw new Error("Isolated plugin failed")
    }
    if (expected.every((id) => plugins.some((plugin) => plugin.id === id && plugin.state.status === "active"))) break
    assert(Date.now() < deadline, "Isolated plugins did not activate")
    await Bun.sleep(50)
  }
  phase = "reviewer"
  const agent = (await client.agent.list({ location }, options())).data.find(
    (agent) => agent.id === "auto-permissions-reviewer",
  )
  assert(agent?.hidden && agent.steps === 1)
  const boundary = agent.permissions.findLastIndex(
    (rule) => rule.action === "*" && rule.resource === "*" && rule.effect === "deny",
  )
  assert(boundary >= 0 && agent.permissions.slice(boundary + 1).every((rule) => rule.effect === "deny"))
  phase = "ensemble"
  if (!useProfile) {
    const session = await client.session.create({ location, title: "Installed runtime check" }, options())
    const team = await client.rpc.call(
      { location, rpcID: "ensemble", method: "teamContext", input: { sessionID: session.id } },
      options(),
    )
    assert.deepEqual(team.output, { team: null, members: [], tasks: { pending: 0, done: 0 } })
    await client.session.remove({ sessionID: session.id }, options())
  }
  assert(await Bun.file(path.join(env.XDG_DATA_HOME, "opencode/ensemble.db")).exists())
  assert(!(await Bun.file(path.join(env.OPENCODE_CONFIG_DIR, "ensemble.db")).exists()))
  if (useProfile) {
    const expected = await Bun.file(path.join(app, "migration-result.json")).json()
    const db = new Database(env.OPENCODE_DB, { readonly: true })
    try {
      for (const table of ["session_v2", "session_message", "credential"]) {
        assert(
          db.query<{ count: number }, []>(`SELECT count(*) AS count FROM ${table}`).get()!.count ===
            expected.rows.main[table],
          "Persistent records changed",
        )
      }
    } finally {
      db.close()
    }
    assert((await client.skill.list({ location }, options())).data.some((skill) => skill.id === "peer-chat"))
    assert((await client.agent.list({ location }, options())).data.length >= 230)
  }
  phase = "planning-asset"
  const helper = Bun.spawnSync(
    [
      "/usr/bin/sandbox-exec",
      "-p",
      policy,
      "/usr/bin/env",
      "python3",
      path.join(target, "plugins/planning/bin/plan-review.py"),
      "--help",
    ],
    { cwd: home, env, stdout: "pipe", stderr: "pipe" },
  )
  assert(helper.exitCode === 0, "Installed planning helper failed")
  await writeFile(
    path.join(app, "checks", `passed-${crypto.randomUUID()}.json`),
    JSON.stringify({
      version,
      target,
      plugins: expected,
      developmentDirectoriesDenied: true,
      separateEnsembleDatabase: true,
      planningHelper: true,
    }) + "\n",
    { flag: "wx", mode: 0o600 },
  )
  console.log(
    JSON.stringify({
      version,
      plugins: expected.length,
      profile: useProfile,
      developmentDirectoriesDenied: true,
      externalNetworkDenied: true,
      separateEnsembleDatabase: true,
      planningHelper: true,
      modelRequests: 0,
    }),
  )
} catch {
  console.error(`Installed runtime check failed at ${phase}; inspect the isolated fixture, not private live settings`)
  process.exitCode = 1
} finally {
  child.stdin.end()
  const code = await child.exited
  clearTimeout(timer)
  await drain
  await log.close()
  assert(code === 0, "Isolated host did not exit cleanly")
}
