import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { constants } from "node:fs"
import { copyFile, lstat, mkdir, mkdtemp, open, realpath, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { isolatedDirectory, sandbox, verifyHistory } from "../../lib/checks"
import { exists } from "../../lib/fs"
import { app, releaseAt } from "../../lib/paths"
import { source } from "../../lib/source"
import { migration } from "./index"

let modules: { OpenCode: any; Host: any; Schema: any } | undefined
async function dependencies() {
  if (modules) return modules
  const root = source("241")
  modules = {
    OpenCode: (await import(path.join(root, "packages/client/src/promise/index"))).OpenCode,
    Host: (await import(path.join(root, "packages/plugin/src/host"))).Host,
    Schema: (await import(path.join(root, "packages/core/node_modules/effect/dist/index.js"))).Schema,
  }
  return modules
}

const { version, pluginPaths } = migration
const expected = migration.expectedPlugins
const release = releaseAt(version)
const staging = `${release}.staging`

const denied = [{ action: "*", resource: "*", effect: "deny" as const }]
const options = () => ({ signal: AbortSignal.timeout(30_000) })
export async function start(input: {
  target: string
  home?: string
  database?: string
  config?: string
  plugins?: boolean
  fixture?: boolean
}) {
  process.umask(0o077)
  const target = await realpath(input.target)
  assert([release, staging].includes(target), "Only the upgrade candidate may run")
  await isolatedDirectory(app, path.join(app, "checks"))
  const home = input.home ? path.resolve(input.home) : await mkdtemp(path.join(app, "checks/upgrade-220-"))
  assert(
    /^(checks|backups)\/upgrade-220-[A-Za-z0-9-]+(?:\/work)?$/.test(path.relative(app, home)),
    "Expected an isolated upgrade home",
  )
  assert((await realpath(home)) === home, "Isolated home must not be a symlink")
  for (const name of ["config", "data", "state", "cache", "tmp", "workspace", "xdg"])
    await isolatedDirectory(home, path.join(home, name))
  const database = path.resolve(input.database ?? path.join(home, "data/opencode/opencode.db"))
  assert(database.startsWith(home + path.sep), "Database must be an isolated copy under home")
  await isolatedDirectory(home, path.dirname(database))
  assert(
    !(await Bun.file(database).exists()) || (await realpath(database)) === database,
    "Database must not be a symlink",
  )
  if (await Bun.file(database).exists())
    assert((await lstat(database)).nlink === 1, "Database must be an independent copy")
  const copiedDirectory =
    input.config && (await lstat(input.config)).isDirectory() ? path.resolve(input.config) : undefined
  if (copiedDirectory)
    assert(
      copiedDirectory.startsWith(home + path.sep) && (await realpath(copiedDirectory)) === copiedDirectory,
      "Config must be an isolated copy",
    )
  const config = path.join(copiedDirectory ?? path.join(home, "config"), "opencode.json")
  if (input.config && !copiedDirectory) await copyFile(input.config, config, constants.COPYFILE_EXCL)
  if (!input.config) await writeFile(config, "{}\n", { flag: "wx", mode: 0o600 })
  const configInfo = await lstat(config)
  assert(configInfo.isFile() && configInfo.nlink === 1, "Config must be an independent regular file")
  const plugins = input.plugins === false ? [] : pluginPaths.map((name) => path.join(target, "plugins", name))
  const env = {
    HOME: home,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    SHELL: "/bin/sh",
    XDG_CONFIG_HOME: path.join(home, "xdg"),
    XDG_DATA_HOME: path.join(home, "data"),
    XDG_STATE_HOME: path.join(home, "state"),
    XDG_CACHE_HOME: path.join(home, "cache"),
    TMPDIR: path.join(home, "tmp"),
    OPENCODE_CONFIG_DIR: path.dirname(config),
    OPENCODE_DB: database,
    OPENCODE_CONFIG_PROJECT_DISABLE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      plugins,
      agents: { "auto-permissions-reviewer": { permissions: denied } },
      policies: [
        { action: "provider.use", resource: "*", effect: "deny" },
        ...(input.fixture ? [{ action: "provider.use", resource: "fixture", effect: "allow" }] : []),
        { action: "integration.use", resource: "plugin:*", effect: "deny" },
        ...plugins.map((plugin) => ({ action: "integration.use", resource: `plugin:${plugin}`, effect: "allow" })),
      ],
    }),
    AGTERM_SESSION_ID: "",
    AGTERM_STATUS_WRAPPER: path.join(target, "plugins/agterm/agterm-agent-status.sh"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  }
  const command = [
    "/usr/bin/sandbox-exec",
    "-p",
    sandbox(home, Boolean(input.fixture)),
    path.join(target, "host/bin/opencode"),
  ]
  const printed = Bun.spawnSync([...command, "--version"], { cwd: home, env, stdout: "pipe", stderr: "pipe" })
  assert(
    printed.exitCode === 0 && printed.stdout.toString().trim() === `opencode v${version}`,
    "Candidate version check failed",
  )
  const log = await open(path.join(home, "server.log"), "wx", 0o600)
  const password = crypto.randomUUID()
  const ready = Promise.withResolvers<string>()
  const child = Bun.spawn([...command, "serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: path.join(home, "workspace"),
    env: { ...env, OPENCODE_PASSWORD: password },
    stdin: "pipe",
    stdout: "pipe",
    stderr: log.fd,
  })
  const timer = setTimeout(() => {
    ready.reject(new Error("Candidate readiness timeout"))
    child.kill("SIGTERM")
  }, 60_000)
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
    ready.reject(new Error("Candidate exited before readiness"))
  })()
  const stop = async () => {
    clearTimeout(timer)
    child.stdin.end()
    const timeout = setTimeout(() => child.kill("SIGKILL"), 15_000)
    const code = await child.exited
    clearTimeout(timeout)
    await drain
    await log.close()
    assert(code === 0, "Candidate did not stop cleanly")
  }
  try {
    const { OpenCode } = await dependencies()
    const client = OpenCode.make({
      baseUrl: await ready.promise,
      headers: { authorization: `Basic ${btoa(`opencode:${password}`)}` },
    })
    clearTimeout(timer)
    const info = await client.server.info(options())
    assert(info.pid === child.pid && info.version === version)
    return { client, home, env, stop }
  } catch (error) {
    await stop()
    throw error
  }
}
export async function verify(target: string) {
  process.umask(0o077)
  const python = Bun.which("python3")
  assert(python, "Planning requires Python 3.10+ on the user's PATH")
  target = await realpath(target)
  const { Host, Schema } = await dependencies()
  for (const name of pluginPaths) {
    const entries = Host.resolve({ directory: path.join(target, "plugins", name) })
    assert(entries.server && entries.server.startsWith("file:"), "Host.resolve must return a server file URL")
    assert(fileURLToPath(entries.server).startsWith(path.join(target, "plugins", name) + path.sep))
    if (name === "ensemble")
      assert.equal(fileURLToPath(entries.server), path.join(target, "plugins/ensemble/server.ts"))
    if (["planning", "ensemble", "auto-permissions"].includes(name)) assert(entries.tui?.startsWith("file:"))
  }
  const Request = Schema.Struct({
    messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.Unknown })),
    tools: Schema.optional(Schema.Array(Schema.Unknown)),
    model: Schema.String,
  })
  const requests: Array<typeof Request.Type> = []
  const secret = ["fixture", "example.invalid"].join("@")
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = Schema.decodeUnknownSync(Request)(await request.json())
      requests.push(body)
      const text = JSON.stringify(body.messages)
      const token = text.match(/__VG_[A-Z0-9_]+_[a-f0-9]{12}__/)?.[0] ?? "fixture reply"
      const result =
        body.model === "reviewer"
          ? JSON.stringify({ decision: "allow", reasonCode: "fixture_only", reason: "Synthetic fixture" })
          : text.includes("You MUST use this format for your response")
            ? `## Objective\n${token}`
            : token
      const chunk = (delta: object, finish_reason: string | null) =>
        `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`
      return new Response(
        chunk({ role: "assistant", content: result }, null) + chunk({}, "stop") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  await isolatedDirectory(app, path.join(app, "checks"))
  const home = await mkdtemp(path.join(app, "checks/upgrade-220-fixture-"))
  await mkdir(path.join(home, "workspace"))
  await mkdir(path.join(home, "foreign"))
  await writeFile(
    path.join(home, "foreign/server.js"),
    'export default { id: "foreign.fixture", setup() { throw new Error("Foreign plugin executed") } }\n',
    { flag: "wx" },
  )
  await writeFile(path.join(home, "ambient.txt"), "AMBIENT_FIXTURE_MUST_NOT_REACH_REVIEWER\n", { flag: "wx" })
  await writeFile(
    path.join(home, "workspace/vibeguard.config.json"),
    JSON.stringify({ enabled: true, patterns: { builtin: ["email"] } }),
    { flag: "wx" },
  )
  const source = path.join(home, "fixture.json")
  await writeFile(
    source,
    JSON.stringify({
      plugins: [path.join(home, "foreign")],
      instructions: [path.join(home, "ambient.txt")],
      providers: {
        fixture: {
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: `http://127.0.0.1:${provider.port}/v1`, apiKey: "fixture-only" },
          models: {
            reviewer: { limit: { context: 16000, output: 1000 } },
            echo: { limit: { context: 16000, output: 1000 } },
          },
        },
      },
    }),
    { flag: "wx" },
  )
  const runtime = await start({ target, home, config: source, fixture: true }).catch((error) => {
    provider.stop(true)
    throw error
  })
  try {
    const client = runtime.client
    const location = { directory: path.join(home, "workspace") }
    const deadline = Date.now() + 30_000
    while (true) {
      const plugins = (await client.plugin.list({ location }, options())).data
      assert(!plugins.some((plugin) => plugin.state.status === "failed"), "Candidate plugin failed")
      assert(!plugins.some((plugin) => plugin.id === "foreign.fixture"), "Foreign plugin admitted")
      if (expected.every((id) => plugins.some((plugin) => plugin.id === id && plugin.state.status === "active"))) break
      assert(Date.now() < deadline, "Candidate plugins did not activate")
      await Bun.sleep(100)
    }
    const reviewer = (await client.agent.list({ location }, options())).data.find(
      (agent) => agent.id === "auto-permissions-reviewer",
    )
    assert(reviewer?.hidden && reviewer.steps === 1)
    const boundary = reviewer.permissions.findLastIndex(
      (rule) => rule.action === "*" && rule.resource === "*" && rule.effect === "deny",
    )
    assert(boundary >= 0 && reviewer.permissions.slice(boundary + 1).every((rule) => rule.effect === "deny"))
    const session = await client.session.create(
      {
        location,
        agent: "auto-permissions-reviewer",
        model: { providerID: "fixture", id: "reviewer" },
        permissions: denied,
      },
      options(),
    )
    const team = await client.rpc.call(
      { location, rpcID: "ensemble", method: "teamContext", input: { sessionID: session.id } },
      options(),
    )
    assert.deepEqual(team.output, { team: null, members: [], tasks: { pending: 0, done: 0 } })
    assert(await Bun.file(path.join(runtime.env.XDG_DATA_HOME, "opencode/ensemble.db")).exists())
    assert(!(await Bun.file(path.join(runtime.env.OPENCODE_CONFIG_DIR, "ensemble.db")).exists()))
    const response = await client.session.generate(
      { sessionID: session.id, prompt: "Review only a synthetic read request." },
      options(),
    )
    assert.equal(JSON.parse(response.text).decision, "allow")
    assert.equal(requests.length, 1)
    assert(!requests[0]?.tools?.length)
    assert(!JSON.stringify(requests[0]?.messages).includes("AMBIENT_FIXTURE_MUST_NOT_REACH_REVIEWER"))
    assert.equal((await client.message.list({ sessionID: session.id }, options())).data.length, 0)
    await client.session.remove({ sessionID: session.id }, options())
    const echo = await client.session.create(
      { location, model: { providerID: "fixture", id: "echo" }, permissions: denied },
      options(),
    )
    const generated = await client.session.generate(
      { sessionID: echo.id, prompt: `Repeat this exactly: ${secret}` },
      options(),
    )
    assert.equal(generated.text, secret, "Vibeguard generate restoration failed")
    assert.equal((await client.message.list({ sessionID: echo.id }, options())).data.length, 0)
    await client.session.prompt({ sessionID: echo.id, text: `Repeat this exactly: ${secret}` }, options())
    await client.session.wait({ sessionID: echo.id }, options())
    const messages = (await client.message.list({ sessionID: echo.id }, options())).data
    assert(
      messages.some(
        (message) =>
          message.type === "assistant" && message.content.some((part) => part.type === "text" && part.text === secret),
      ),
      "Vibeguard primary restoration failed",
    )
    const titleDeadline = Date.now() + 20_000
    while ((await client.session.get({ sessionID: echo.id }, options())).title !== secret) {
      assert(Date.now() < titleDeadline, "Vibeguard title restoration failed")
      await Bun.sleep(100)
    }
    await client.session.compact({ sessionID: echo.id }, options())
    await client.session.wait({ sessionID: echo.id }, options())
    assert(
      (await client.message.list({ sessionID: echo.id }, options())).data.some(
        (message) =>
          message.type === "compaction" &&
          message.status === "completed" &&
          message.summary === `## Objective\n${secret}`,
      ),
      "Vibeguard summary restoration failed",
    )
    assert(!JSON.stringify(requests).includes(secret), "Vibeguard leaked synthetic cleartext")
    const transfer = await client.session.export({ sessionID: echo.id }, options())
    const history = await client.session.import(
      {
        info: {
          ...transfer.info,
          id: `ses_${crypto.randomUUID()}`,
          parentID: echo.id,
          time: { ...transfer.info.time, archived: Date.now() },
        },
        messages: Array.from({ length: 201 }, (_, index) => ({
          id: `msg_${crypto.randomUUID()}`,
          type: "user",
          text: `History fixture ${index}`,
          time: { created: index + 1 },
        })),
        location,
      },
      options(),
    )
    const database = new Database(runtime.env.OPENCODE_DB)
    try {
      database
        .query("UPDATE session_v2 SET directory = ? WHERE id = ?")
        .run(path.join(home, "missing-directory"), history.id)
      assert.equal((await client.session.get({ sessionID: history.id }, options())).id, history.id)
      const before = requests.length
      assert.equal(await verifyHistory(client, database, history.id), 201)
      assert.equal(requests.length, before, "History reading must not invoke a model")
    } finally {
      database.close()
    }
    await client.session.remove({ sessionID: history.id }, options())
    await client.session.remove({ sessionID: echo.id }, options())
    const helper = Bun.spawnSync(
      [
        "/usr/bin/sandbox-exec",
        "-p",
        sandbox(home, false),
        python,
        path.join(target, "plugins/planning/bin/plan-review.py"),
        "--help",
      ],
      { cwd: home, env: runtime.env, stdout: "pipe", stderr: "pipe" },
    )
    assert.equal(helper.exitCode, 0, "Planning Python helper failed")
  } finally {
    provider.stop(true)
    await runtime.stop()
  }
  const tuiHome = await mkdtemp(path.join(app, "checks/upgrade-220-tui-"))
  const tui = Bun.spawn([python, path.join(import.meta.dir, "tui-probe.py"), target, tuiHome, sandbox(tuiHome, true)], {
    stdout: "pipe",
    stderr: "pipe",
  })
  const [output, errors, code] = await Promise.all([
    new Response(tui.stdout).text(),
    new Response(tui.stderr).text(),
    tui.exited,
  ])
  await writeFile(path.join(home, "tui-probe.log"), output + errors, { flag: "wx", mode: 0o600 })
  assert.equal(code, 0, "Compiled TUI probe failed; inspect private fixture evidence")
  await writeFile(
    path.join(home, "result.json"),
    JSON.stringify({
      version,
      target,
      serverPlugins: expected,
      tuiPlugins: 3,
      reviewerIsolation: true,
      vibeguard: ["generate", "primary", "title", "summary"],
      externalRequests: 0,
      paginatedHistory: 201,
    }) + "\n",
    { flag: "wx", mode: 0o600 },
  )
}

export async function inspect(input: { release: string; home: string; database: string; config: string }) {
  const running = await start({
    target: input.release,
    home: input.home,
    database: input.database,
    config: input.config,
    plugins: false,
  })
  try {
    assert.equal((await running.client.server.info()).version, version)
    const db = new Database(input.database, { readonly: true })
    try {
      const selected = [
        db
          .query<
            { id: string },
            []
          >("SELECT session_id AS id FROM session_message GROUP BY session_id ORDER BY count(*) DESC LIMIT 1")
          .get(),
        db.query<{ id: string }, []>("SELECT id FROM session_v2 WHERE time_archived IS NOT NULL LIMIT 1").get(),
        db.query<{ id: string }, []>("SELECT id FROM session_v2 WHERE parent_id IS NOT NULL LIMIT 1").get(),
      ]
      for (const row of db
        .query<{ id: string; directory: string }, []>("SELECT id,directory FROM session_v2 GROUP BY directory")
        .all()) {
        if (await exists(row.directory)) continue
        selected.push(row)
        break
      }
      for (const id of new Set(selected.flatMap((row) => (row ? [row.id] : [])))) {
        const session = await running.client.session.get({ sessionID: id }, { signal: AbortSignal.timeout(60_000) })
        assert.equal(session.id, id, "Session API identity mismatch")
        await verifyHistory(running.client, db, id)
      }
      assert.equal(Object.values(db.query("PRAGMA integrity_check").get()!)[0], "ok")
      assert.equal(
        db.query<{ count: number }, []>("SELECT count(*) AS count FROM pragma_foreign_key_check").get()!.count,
        0,
      )
    } finally {
      db.close()
    }
  } finally {
    await running.stop()
  }
}
