import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { mkdir, mkdtemp, open, realpath, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { OpenCode } from "../../../../opencode-v214-output/packages/client/src/promise/index"

process.umask(0o077)
export async function start(databaseFile?: string) {
  const app = path.join(homedir(), ".local/share/opencode2")
  const home = await mkdtemp(path.join(app, "checks/history-"))
  for (const name of ["config", "data", "state", "cache", "tmp", "workspace"]) await mkdir(path.join(home, name))
  await writeFile(
    path.join(home, "config/opencode.json"),
    JSON.stringify({
      policies: [
        { action: "provider.use", resource: "*", effect: "deny" },
        { action: "integration.use", resource: "*", effect: "deny" },
      ],
    }),
  )
  const database = databaseFile ?? path.join(home, "data/opencode/opencode.db")
  const policy = `(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))(deny file-read* (subpath ${JSON.stringify(path.join(homedir(), ".local/share/opencode"))}))(deny file-read* (subpath ${JSON.stringify(path.join(app, "data"))}))`
  const password = crypto.randomUUID()
  const log = await open(path.join(home, "server.log"), "wx", 0o600)
  const child = Bun.spawn(
    [
      "/usr/bin/sandbox-exec",
      "-p",
      policy,
      await realpath(path.join(app, "current/host/bin/opencode")),
      "serve",
      "--stdio",
      "--hostname",
      "127.0.0.1",
      "--port",
      "0",
    ],
    {
      cwd: path.join(home, "workspace"),
      env: {
        HOME: home,
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        XDG_CONFIG_HOME: path.join(home, "xdg"),
        XDG_DATA_HOME: path.join(home, "data"),
        XDG_STATE_HOME: path.join(home, "state"),
        XDG_CACHE_HOME: path.join(home, "cache"),
        TMPDIR: path.join(home, "tmp"),
        OPENCODE_CONFIG_DIR: path.join(home, "config"),
        OPENCODE_DB: database,
        OPENCODE_CONFIG_PROJECT_DISABLE: "1",
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        OPENCODE_DISABLE_CLAUDE_CODE: "1",
        OPENCODE_PASSWORD: password,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: log.fd,
    },
  )
  const ready = Promise.withResolvers<string>()
  const timer = setTimeout(() => child.kill("SIGTERM"), 7_200_000)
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
    ready.reject(new Error("Fixture server exited before readiness"))
  })()
  const stop = async () => {
    child.stdin.end()
    const code = await child.exited
    clearTimeout(timer)
    await drain
    await log.close()
    assert.equal(code, 0, "Maintenance server did not exit cleanly")
  }
  try {
    const url = await ready.promise
    const headers = { authorization: `Basic ${btoa(`opencode:${password}`)}` }
    return { home, database, url, headers, client: OpenCode.make({ baseUrl: url, headers }), stop }
  } catch {
    await stop()
    throw new Error("Maintenance server failed to start")
  }
}

async function probe() {
  const host = await start()
  let phase = "startup"
  try {
    const { home, database, url, headers, client } = host
    const options = () => ({ signal: AbortSignal.timeout(90_000) })
    const location = { directory: path.join(home, "workspace") }
    const source = await client.session.create({ location, title: "History import fixture" }, options())
    const payload = await client.session.export({ sessionID: source.id }, options())
    phase = "large-import"
    const info = { ...payload.info, id: `ses_${crypto.randomUUID()}` }
    const messages = Array.from({ length: 13_000 }, (_, index) => ({
      id: `msg_${crypto.randomUUID()}`,
      type: "user",
      text: `Fixture ${index}`,
      time: { created: index + 1 },
    }))
    const response = await fetch(new URL("/api/experimental/session/import", url), {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ info, messages, location }),
      signal: AbortSignal.timeout(90_000),
    })
    const status = response.status
    await response.arrayBuffer()
    const db = new Database(database, { readonly: true })
    try {
      const count = db
        .query<{ count: number }, [string]>("SELECT count(*) AS count FROM session_message WHERE session_id = ?")
        .get(info.id)!.count
      const sessions = db
        .query<{ count: number }, [string]>("SELECT count(*) AS count FROM session_v2 WHERE id = ?")
        .get(info.id)!.count
      assert(
        status === 200 ? count === messages.length && sessions === 1 : count === 0 && sessions === 0,
        "Import was not atomic",
      )
      const result = {
        status,
        requestedMessages: messages.length,
        importedMessages: count,
        atomic: true,
        fixture: home,
      }
      await writeFile(path.join(home, "result.json"), JSON.stringify(result) + "\n", { flag: "wx" })
      console.log(JSON.stringify(result))
      assert.equal(status, 200, "Large-session import failed")
    } finally {
      db.close()
    }
    phase = "conflict"
    const conflict = await fetch(new URL("/api/experimental/session/import", url), {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ info, messages: [], location }),
      signal: AbortSignal.timeout(20_000),
    })
    assert.equal(conflict.status, 409, "Existing history was not protected")
    await conflict.arrayBuffer()
  } catch {
    console.error(`History fixture failed at ${phase}; no live database was opened`)
    process.exitCode = 1
  } finally {
    await host.stop()
  }
}

if (import.meta.main) await probe()
