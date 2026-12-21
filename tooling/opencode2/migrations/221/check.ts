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

export { verifyHistory }

const denied = [{ action: "*", resource: "*", effect: "deny" as const }]
const options = () => ({ signal: AbortSignal.timeout(30_000) })

export function candidateVersion(target: string) {
  if ([release, staging].includes(target)) return version
  const patch = ["2.2.1+moonug.plugins.2", "2.2.1+moonug.plugins.3"].find((version) => {
    const directory = path.join(app, "releases", version)
    return [directory, `${directory}.staging`].includes(target)
  })
  assert(patch, "Only the upgrade candidate may run")
  return patch
}

export function candidateEnvironment(home: string, target: string) {
  const profile = candidateVersion(target) === "2.2.1+moonug.plugins.3"
  return {
    HOME: home,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    SHELL: "/bin/sh",
    XDG_CONFIG_HOME: path.join(home, "xdg"),
    XDG_DATA_HOME: path.join(home, profile ? "ambient/data" : "data"),
    XDG_STATE_HOME: path.join(home, profile ? "ambient/state" : "state"),
    XDG_CACHE_HOME: path.join(home, profile ? "ambient/cache" : "cache"),
    ...(profile
      ? {
          OPENCODE_DATA_DIR: path.join(home, "data/opencode"),
          OPENCODE_STATE_DIR: path.join(home, "state/opencode"),
          OPENCODE_CACHE_DIR: path.join(home, "cache/opencode"),
        }
      : {}),
    TMPDIR: path.join(home, "tmp"),
    BUN_INSTALL_CACHE_DIR: path.join(home, "cache/bun"),
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: path.join(home, "cache/transpiler"),
    OPENCODE_CONFIG_PROJECT_DISABLE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    AGTERM_SESSION_ID: "",
    AGTERM_STATUS_WRAPPER: path.join(target, "plugins/agterm/agterm-agent-status.sh"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  }
}

export async function start(input: {
  target: string
  home?: string
  database?: string
  config?: string
  plugins?: boolean
  fixture?: boolean
}) {
  process.umask(0o077)
  const expectedVersion = candidateVersion(input.target)
  const target = await realpath(input.target)
  assert.equal(target, input.target, "Candidate must be a canonical path")
  await isolatedDirectory(app, path.join(app, "checks"))
  const home = input.home ? path.resolve(input.home) : await mkdtemp(path.join(app, "checks/upgrade-221-"))
  assert(
    /^(checks|backups)\/upgrade-221-[A-Za-z0-9-]+(?:\/work)?$/.test(path.relative(app, home)),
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
    ...candidateEnvironment(home, target),
    OPENCODE_CONFIG_DIR: path.dirname(config),
    OPENCODE_DB: database,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      plugins,
      experimental: {
        schedules: false,
        image_generate: false,
        media_blob: false,
        ...(expectedVersion === "2.2.1+moonug.plugins.3" ? { todo: true } : {}),
      },
      agents: { "auto-permissions-reviewer": { permissions: denied } },
      policies: [
        { action: "provider.use", resource: "*", effect: "deny" },
        ...(input.fixture ? [{ action: "provider.use", resource: "fixture", effect: "allow" }] : []),
        { action: "integration.use", resource: "mcp:*", effect: "deny" },
        { action: "integration.use", resource: "plugin:*", effect: "deny" },
        ...plugins.map((plugin) => ({ action: "integration.use", resource: `plugin:${plugin}`, effect: "allow" })),
      ],
    }),
  }
  const command = [
    "/usr/bin/sandbox-exec",
    "-p",
    sandbox(home, Boolean(input.fixture)),
    path.join(target, "host/bin/opencode"),
  ]
  const printed = Bun.spawnSync([...command, "--version"], { cwd: home, env, stdout: "pipe", stderr: "pipe" })
  assert(
    printed.exitCode === 0 && printed.stdout.toString().trim() === `opencode v${expectedVersion}`,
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
    assert(info.pid === child.pid && info.version === expectedVersion)
    return { client, home, env, stop }
  } catch (error) {
    await stop()
    throw error
  }
}

export function profileReply(body: {
  model: string
  tools?: readonly { function: { name: string } }[]
  messages: readonly { role: string }[]
}) {
  if (!["todo", "manual-deny", "manual-failure", "review-failure"].includes(body.model)) return
  const todo = body.tools?.some((tool) => tool.function.name === "todowrite")
  assert(!body.tools?.length || (todo && body.tools.length === 1), "Unexpected profile fixture tools")
  const chunk = (delta: object, finish_reason: string | null) =>
    `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`
  const tool = todo && !body.messages.some((message) => message.role === "tool")
  const delta = tool
    ? {
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: `call_${body.model}`,
            type: "function",
            function: {
              name: "todowrite",
              arguments: JSON.stringify({ todos: [{ content: "Synthetic acceptance todo", status: "completed" }] }),
            },
          },
        ],
      }
    : {
        role: "assistant",
        content: todo
          ? "Todo fixture completed"
          : body.model === "manual-deny"
            ? JSON.stringify({ decision: "deny", reasonCode: "fixture_deny", reason: "Synthetic fixture denial" })
            : "invalid reviewer JSON",
      }
  return new Response(chunk(delta, null) + chunk({}, tool ? "tool_calls" : "stop") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  })
}

export async function verify(target: string) {
  process.umask(0o077)
  const expectedVersion = candidateVersion(target)
  const { Host, Schema } = await dependencies()
  assert.equal(await realpath(target), target, "Candidate must be a canonical path")
  const python = Bun.which("python3")
  assert(python, "Planning requires Python 3.10+ on the user's PATH")
  const pythonVersion = Bun.spawnSync([python, "-c", "import sys; assert sys.version_info >= (3, 10)"], {
    stdout: "pipe",
    stderr: "pipe",
  })
  assert.equal(pythonVersion.exitCode, 0, "Planning requires Python 3.10+")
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
    tools: Schema.optional(Schema.Array(Schema.Struct({ function: Schema.Struct({ name: Schema.String }) }))),
    model: Schema.String,
  })
  const requests: Array<typeof Request.Type> = []
  const secret = ["fixture", "example.invalid"].join("@")
  const questionInputs = new Map<
    string,
    { questions: { header: string; question: string; options: { label: string; description: string }[] }[] }
  >()
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const raw = await request.json()
      assert(!JSON.stringify(raw).includes(secret), "Synthetic provider received cleartext")
      const body = Schema.decodeUnknownSync(Request)(raw)
      requests.push(body)
      const profile = profileReply(body)
      if (profile) return profile
      const text = JSON.stringify(body.messages)
      const token = text.match(/__VG_[A-Z0-9_]+_[a-f0-9]{12}__/)?.[0] ?? "fixture reply"
      const question = body.model.match(/^question-(plain|masked)-(1|3)$/)
      const nativeQuestion = question && body.tools?.some((tool) => tool.function.name === "question")
      const result =
        body.model === "reviewer"
          ? JSON.stringify({ decision: "allow", reasonCode: "fixture_only", reason: "Synthetic fixture" })
          : text.includes("You MUST use this format for your response")
            ? `## Objective\n${token}`
            : token
      const chunk = (delta: object, finish_reason: string | null) =>
        `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`
      if (nativeQuestion && !body.messages.some((message) => message.role === "tool")) {
        assert(!questionInputs.has(body.model), "Question fixture unexpectedly repeated its first step")
        assert.deepEqual(
          body.tools?.map((tool) => tool.function.name),
          ["question"],
        )
        if (question[1] === "masked") assert.notEqual(token, "fixture reply", "Missing fixture placeholder")
        const value = question[1] === "masked" ? token : "plain fixture"
        const input = {
          questions: Array.from({ length: Number(question[2]) }, (_, index) => ({
            header: `Choice ${index + 1}`,
            question: `Select ${value} ${index + 1}`,
            options: [
              { label: `Use ${value}`, description: `Accept ${value}` },
              { label: "Skip", description: "Skip fixture" },
            ],
          })),
        }
        questionInputs.set(body.model, structuredClone(input))
        return new Response(
          chunk(
            {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: `call_${body.model}`,
                  type: "function",
                  function: { name: "question", arguments: JSON.stringify(input) },
                },
              ],
            },
            null,
          ) +
            chunk({}, "tool_calls") +
            "data: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } },
        )
      }
      return new Response(
        chunk({ role: "assistant", content: nativeQuestion ? "Question fixture completed" : result }, null) +
          chunk({}, "stop") +
          "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  await isolatedDirectory(app, path.join(app, "checks"))
  const home = await mkdtemp(path.join(app, "checks/upgrade-221-fixture-"))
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
            todo: { limit: { context: 16000, output: 1000 } },
            ...Object.fromEntries(
              ["plain", "masked"].flatMap((kind) =>
                [1, 3].map((count) => [`question-${kind}-${count}`, { limit: { context: 16000, output: 1000 } }]),
              ),
            ),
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
    assert(
      await Bun.file(
        path.join(runtime.env.OPENCODE_DATA_DIR ?? path.join(runtime.env.XDG_DATA_HOME, "opencode"), "ensemble.db"),
      ).exists(),
    )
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
    if (expectedVersion === "2.2.1+moonug.plugins.3") {
      const todo = await client.session.create(
        {
          location,
          model: { providerID: "fixture", id: "todo" },
          permissions: [...denied, { action: "todowrite", resource: "*", effect: "allow" }],
        },
        options(),
      )
      await client.session.prompt({ sessionID: todo.id, text: "Write the synthetic acceptance todo." }, options())
      await client.session.wait({ sessionID: todo.id }, options())
      const parts = (await client.message.list({ sessionID: todo.id }, options())).data.flatMap((message) =>
        message.type === "assistant" ? message.content : [],
      )
      const tools = parts.filter((part) => part.type === "tool")
      assert.equal(tools.length, 1)
      assert.equal(tools[0]!.name, "todowrite")
      assert.equal(tools[0]!.state.status, "completed")
      assert.deepEqual(tools[0]!.state.input, {
        todos: [{ content: "Synthetic acceptance todo", status: "completed" }],
      })
      assert(parts.some((part) => part.type === "text" && part.text === "Todo fixture completed"))
      assert(
        requests.some(
          (request) => request.model === "todo" && request.messages.some((message) => message.role === "tool"),
        ),
      )
      await client.session.remove({ sessionID: todo.id }, options())
    }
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
    for (const kind of ["plain", "masked"]) {
      for (const count of [1, 3]) {
        const model = `question-${kind}-${count}`
        const fixture = await client.session.create(
          {
            location,
            model: { providerID: "fixture", id: model },
            permissions: [...denied, { action: "question", resource: "*", effect: "allow" }],
          },
          options(),
        )
        await client.session.prompt(
          {
            sessionID: fixture.id,
            text: `Ask the fixture questions about ${kind === "masked" ? secret : "plain fixture"}.`,
          },
          options(),
        )
        const deadline = Date.now() + 30_000
        while (true) {
          const forms = await client.session.form.list({ sessionID: fixture.id }, options())
          if (!forms.length) {
            const messages = (await client.message.list({ sessionID: fixture.id }, options())).data
            for (const message of messages) {
              if (message.type !== "assistant") continue
              for (const part of message.content) {
                if (part.type === "tool" && part.name === "question" && part.state.status === "error")
                  assert.fail(`Question fixture tool failed: ${part.state.error.message}`)
              }
            }
            assert(Date.now() < deadline, "Question fixture form did not appear")
            await Bun.sleep(100)
            continue
          }
          assert.equal(forms.length, 1)
          const form = forms[0]!
          assert.equal(form.sessionID, fixture.id)
          assert.equal(form.metadata?.kind, "question")
          const input = questionInputs.get(model)
          assert(input)
          assert.equal(form.fields.length, count)
          const restored = kind === "masked" ? secret : "plain fixture"
          form.fields.forEach((field, index) => {
            assert.equal(field.type, "string")
            assert.equal(field.title, `Choice ${index + 1}`)
            assert.equal(field.description, `Select ${restored} ${index + 1}`)
            assert("options" in field)
            assert.deepEqual(field.options, [
              { value: `Use ${restored}`, label: `Use ${restored}`, description: `Accept ${restored}` },
              { value: "Skip", label: "Skip", description: "Skip fixture" },
            ])
          })
          await client.session.form.reply(
            {
              sessionID: fixture.id,
              formID: form.id,
              answer: Object.fromEntries(form.fields.map((field) => [field.key, `Use ${restored}`])),
            },
            options(),
          )
          break
        }
        await client.session.wait({ sessionID: fixture.id }, options())
        const history = (await client.message.list({ sessionID: fixture.id }, options())).data
        const parts = history.flatMap((message) => (message.type === "assistant" ? message.content : []))
        const tools = parts.filter((part) => part.type === "tool")
        assert.equal(tools.length, 1)
        assert.equal(tools[0]!.name, "question")
        assert.equal(tools[0]!.state.status, "completed")
        assert.deepEqual(tools[0]!.state.input, questionInputs.get(model), "Question durable input was mutated")
        assert(parts.some((part) => part.type === "text" && part.text === "Question fixture completed"))
        assert(
          requests.some(
            (request) => request.model === model && request.messages.some((message) => message.role === "tool"),
          ),
          "Provider did not receive the question result",
        )
        assert(!history.some((message) => message.type === "assistant" && message.error))
        assert(!JSON.stringify(requests).includes(secret), "Question leaked synthetic cleartext to provider")
        await client.session.remove({ sessionID: fixture.id }, options())
      }
    }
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
    await verifyTui(target, python, home, `http://127.0.0.1:${provider.port}/v1`)
    assert(!JSON.stringify(requests).includes(secret), "TUI acceptance leaked synthetic cleartext")
  } finally {
    provider.stop(true)
    await runtime.stop()
  }
  await writeFile(
    path.join(home, "result.json"),
    JSON.stringify({
      version: expectedVersion,
      target,
      serverPlugins: expected,
      tuiPlugins: 3,
      reviewerIsolation: true,
      vibeguard: ["generate", "primary", "title", "summary"],
      question: {
        counts: [1, 3],
        fixtures: ["plain", "masked"],
        restoredForms: true,
        completed: true,
        durableInputUnchanged: true,
        providerCleartext: false,
      },
      externalRequests: 0,
      paginatedHistory: 201,
      ...(expectedVersion === "2.2.1+moonug.plugins.3"
        ? {
            todo: true,
            launcherXdg: ["provided", "absent"],
            v1SentinelsUntouched: true,
            manualFallback: ["deny", "failure"],
            agentPreferencesRestart: true,
          }
        : {}),
    }) + "\n",
    { flag: "wx", mode: 0o600 },
  )
}

export async function verifyTui(target: string, python: string, home: string, provider: string) {
  candidateVersion(target)
  assert.equal(await realpath(target), target, "Candidate must be a canonical path")
  const candidate = {
    "2.2.1+moonug.plugins.1": "221",
    "2.2.1+moonug.plugins.2": "221-p2",
    "2.2.1+moonug.plugins.3": "221-p3",
  }[candidateVersion(target)]!
  const tuiHome = await mkdtemp(path.join(app, `checks/upgrade-${candidate}-tui-`))
  if (candidate === "221-p3") {
    await mkdir(path.join(tuiHome, "fixture"))
    await copyFile(
      path.join(import.meta.dir, "profile-fixture.ts"),
      path.join(tuiHome, "fixture/tui.ts"),
      constants.COPYFILE_EXCL,
    )
    await writeFile(path.join(tuiHome, "fixture/provider.json"), JSON.stringify({ provider }), { flag: "wx" })
  }
  const tui = Bun.spawn(
    [
      python,
      path.join(import.meta.dir, "../opencode2-upgrade-220/tui-probe.py"),
      target,
      tuiHome,
      sandbox(tuiHome, true),
      candidate,
    ],
    { stdout: "pipe", stderr: "pipe" },
  )
  const [output, errors, code] = await Promise.all([
    new Response(tui.stdout).text(),
    new Response(tui.stderr).text(),
    tui.exited,
  ])
  await writeFile(path.join(home, "tui-probe.log"), output + errors, { flag: "wx", mode: 0o600 })
  assert.equal(code, 0, "Compiled TUI probe failed; inspect private fixture evidence")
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
