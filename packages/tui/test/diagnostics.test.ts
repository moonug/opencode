import { createTestRenderer } from "@opentui/core/testing"
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { afterEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdir, readdir, stat, symlink, utimes } from "node:fs/promises"
import path from "node:path"
import { startTuiDiagnostics } from "../src/diagnostics"
import { tmpdir } from "./fixture/fixture"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"
import { getOpencodeModeStack, registerOpencodeKeymap } from "../src/keymap"

const setting = process.env.OPENCODE_TUI_DIAGNOSTICS
afterEach(() => {
  if (setting === undefined) delete process.env.OPENCODE_TUI_DIAGNOSTICS
  if (setting !== undefined) process.env.OPENCODE_TUI_DIAGNOSTICS = setting
})

async function waitFor(check: () => Promise<boolean>) {
  const deadline = Date.now() + 2000
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for a diagnostic heartbeat")
    await Bun.sleep(10)
  }
}

test("disabled diagnostics do not attach listeners or change renderer state", async () => {
  await using tmp = await tmpdir()
  process.env.OPENCODE_TUI_DIAGNOSTICS = "0"
  const app = await createTestRenderer({ width: 40, height: 5 })
  try {
    const listeners = app.renderer.stdin.listenerCount("data")
    const keys = app.renderer.keyInput.listenerCount("keypress")
    const frames = app.renderer.listenerCount("frame")
    const state = app.renderer.getSchedulerState()
    const request = app.renderer.requestRender
    const own = Object.hasOwn(app.renderer, "requestRender")
    expect(startTuiDiagnostics(app.renderer, { log: tmp.path })).toBeUndefined()
    expect(await readdir(tmp.path)).toEqual([])
    expect(app.renderer.stdin.listenerCount("data")).toBe(listeners)
    expect(app.renderer.keyInput.listenerCount("keypress")).toBe(keys)
    expect(app.renderer.listenerCount("frame")).toBe(frames)
    expect(app.renderer.getSchedulerState()).toEqual(state)
    expect(app.renderer.requestRender).toBe(request)
    expect(Object.hasOwn(app.renderer, "requestRender")).toBe(own)
  } finally {
    app.renderer.destroy()
  }
})

test("records boundary counters without input content and cleans up on destroy", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "diagnostics.jsonl")
  const app = await createTestRenderer({ width: 40, height: 5 })
  const diagnostics = startTuiDiagnostics(app.renderer, { file, intervalMs: 10, version: "test-build" })
  try {
    diagnostics?.mark("event")
    diagnostics?.mark("batch")
    diagnostics?.mark("palette")
    await app.mockInput.typeText("private-prompt-do-not-log")
    app.mockInput.pressKey("p", { ctrl: true })
    app.renderer.emit("blur")
    app.renderer.requestRender()
    await app.renderOnce()
    await waitFor(async () => {
      const rows = (await Bun.file(file).text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
      return rows.some((row) => row.counters.parsed.count > 0 && row.counters.frame.count > 0)
    })
    const text = await Bun.file(file).text()
    const row = JSON.parse(text.trim().split("\n").at(-1)!)
    expect(row.version).toBe("test-build")
    expect(row.pid).toBe(process.pid)
    expect(row.focused).toBe(false)
    expect(row.counters.raw.count).toBeGreaterThan(0)
    expect(row.counters.parsed.count).toBeGreaterThan(0)
    expect(row.counters.event.count).toBe(1)
    expect(row.counters.batch.count).toBe(1)
    expect(row.counters.palette.count).toBe(1)
    expect(row.counters.request.count).toBeGreaterThan(0)
    expect(row.renderer.control).toBe(app.renderer.controlState)
    expect(text).not.toContain("private-prompt-do-not-log")
    expect((await stat(file)).mode & 0o777).toBe(0o600)
  } finally {
    app.renderer.destroy()
    diagnostics?.dispose()
  }
  expect(app.renderer.stdin.listenerCount("data")).toBe(0)
  expect(app.renderer.listenerCount("frame")).toBe(0)
  const text = await Bun.file(file).text()
  await Bun.sleep(30)
  expect(await Bun.file(file).text()).toBe(text)
})

test("bounds the log while preserving complete snapshots and cumulative counters", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "diagnostics.jsonl")
  const app = await createTestRenderer({ width: 40, height: 5 })
  const diagnostics = startTuiDiagnostics(app.renderer, { file, intervalMs: 10, maxBytes: 2048 })
  try {
    diagnostics?.mark("event")
    await waitFor(async () => {
      const rows = (await Bun.file(file).text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
      return rows[0].sequence > 0
    })
    diagnostics?.dispose()
    expect((await stat(file)).size).toBeLessThanOrEqual(2048)
    const rows = (await Bun.file(file).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.every((row) => row.counters.event.count === 1)).toBe(true)
  } finally {
    diagnostics?.dispose()
    app.renderer.destroy()
  }
})

test("request observation preserves scheduling and restores the method after overlapping collectors", async () => {
  await using tmp = await tmpdir()
  const app = await createTestRenderer({ width: 40, height: 5 })
  const original = app.renderer.requestRender
  const own = Object.hasOwn(app.renderer, "requestRender")
  const state = app.renderer.getSchedulerState()
  const first = startTuiDiagnostics(app.renderer, { file: path.join(tmp.path, "first.jsonl"), intervalMs: 10 })
  const second = startTuiDiagnostics(app.renderer, { file: path.join(tmp.path, "second.jsonl"), intervalMs: 10 })
  if (!first || !second) throw new Error("Diagnostics did not start")
  try {
    expect(app.renderer.getSchedulerState()).toEqual(state)
    expect(app.renderer.requestRender.call(app.renderer)).toBeUndefined()
    await waitFor(async () => {
      const row = JSON.parse((await Bun.file(second.file).text()).trim().split("\n").at(-1)!)
      return row.counters.request.count > 0
    })
    first.dispose()
    const text = await Bun.file(first.file).text()
    const row = JSON.parse((await Bun.file(second.file).text()).trim().split("\n").at(-1)!)
    app.renderer.requestRender()
    await waitFor(async () => {
      const next = JSON.parse((await Bun.file(second.file).text()).trim().split("\n").at(-1)!)
      return next.counters.request.count > row.counters.request.count
    })
    expect(await Bun.file(first.file).text()).toBe(text)
    second.dispose()
    expect(app.renderer.requestRender).toBe(original)
    expect(Object.hasOwn(app.renderer, "requestRender")).toBe(own)
  } finally {
    first.dispose()
    second.dispose()
    app.renderer.destroy()
  }
})

test("projection observations distinguish owner generations without writing Session identities", async () => {
  await using tmp = await tmpdir()
  const app = await createTestRenderer({ width: 40, height: 5 })
  const diagnostics = startTuiDiagnostics(app.renderer, {
    file: path.join(tmp.path, "projection.jsonl"),
    intervalMs: 10,
  })
  const first = diagnostics?.sync()
  const second = diagnostics?.sync()
  if (!diagnostics || !first || !second) throw new Error("Diagnostics did not start")
  try {
    const offFirst = first.select("ses_private_first")
    first.applied("ses_unselected_private")
    const offSecond = second.select("ses_private_second")
    offFirst()
    first.dispose()
    first.applied("ses_private_second")
    second.observed("ses_private_second", true, false)
    await waitFor(async () => {
      const row = JSON.parse((await Bun.file(diagnostics.file).text()).trim().split("\n").at(-1)!)
      return row.counters.view.count === 1
    })
    const text = await Bun.file(diagnostics.file).text()
    const row = JSON.parse(text.trim().split("\n").at(-1)!)
    expect(row.counters.store.count).toBe(1)
    expect(row.projection).toEqual({
      generation: 2,
      stores: 2,
      storeOwner: 1,
      viewOwner: 2,
      activeStores: 1,
      selected: true,
      storeOwnerActive: false,
      viewOwnerActive: true,
      question: true,
      permission: false,
    })
    expect(text).not.toContain("ses_private")
    expect(text).not.toContain("ses_unselected_private")
    offSecond()
    await waitFor(async () => {
      const next = JSON.parse((await Bun.file(diagnostics.file).text()).trim().split("\n").at(-1)!)
      return next.projection.selected === false && next.projection.question === false
    })
  } finally {
    first.dispose()
    second.dispose()
    diagnostics.dispose()
    app.renderer.destroy()
  }
})

test("keymap snapshots distinguish question-mode suppression without dispatching or exposing custom modes", async () => {
  await using tmp = await tmpdir()
  const app = await createTestRenderer({ width: 40, height: 5 })
  const keymap = createDefaultOpenTuiKeymap(app.renderer)
  const config = createTuiResolvedConfig()
  const offKeymap = registerOpencodeKeymap(keymap, app.renderer, config)
  const executions: number[] = []
  const offLayer = keymap.registerLayer({
    mode: "base",
    commands: [
      {
        name: "command.palette.show",
        run: () => {
          executions.push(1)
        },
      },
    ],
    bindings: config.keybinds.gather("app", ["command.palette.show"]),
  })
  const diagnostics = startTuiDiagnostics(app.renderer, {
    file: path.join(tmp.path, "keymap.jsonl"),
    intervalMs: 10,
    keymap,
  })
  if (!diagnostics) throw new Error("Diagnostics did not start")
  try {
    const base = JSON.parse((await Bun.file(diagnostics.file).text()).trim().split("\n").at(-1)!)
    expect(base.keymap).toEqual({ mode: "base", paletteBindings: 1 })
    const popQuestion = getOpencodeModeStack(keymap).push("question")
    await waitFor(async () => {
      const row = JSON.parse((await Bun.file(diagnostics.file).text()).trim().split("\n").at(-1)!)
      return row.keymap.mode === "question" && row.keymap.paletteBindings === 0
    })
    popQuestion()
    const popPrivate = getOpencodeModeStack(keymap).push("private-session-or-plugin-mode")
    await waitFor(async () => {
      const row = JSON.parse((await Bun.file(diagnostics.file).text()).trim().split("\n").at(-1)!)
      return row.keymap.mode === "other"
    })
    expect(await Bun.file(diagnostics.file).text()).not.toContain("private-session-or-plugin-mode")
    expect(executions).toEqual([])
    popPrivate()
  } finally {
    diagnostics.dispose()
    offLayer()
    offKeymap()
    app.renderer.destroy()
  }
})

test("does not overwrite an existing log or follow a symlink, without failing the TUI", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "existing")
  await Bun.write(file, "untouched")
  await symlink(file, path.join(tmp.path, "link"))
  const app = await createTestRenderer({ width: 40, height: 5 })
  const warnings: number[] = []
  try {
    expect(startTuiDiagnostics(app.renderer, { file, onError: () => warnings.push(1) })).toBeUndefined()
    expect(
      startTuiDiagnostics(app.renderer, { file: path.join(tmp.path, "link"), onError: () => warnings.push(1) }),
    ).toBeUndefined()
    expect(warnings).toEqual([1, 1])
    expect(await Bun.file(file).text()).toBe("untouched")
    expect(app.renderer.isDestroyed).toBe(false)
  } finally {
    app.renderer.destroy()
  }
})

test("automatically creates unique private logs without an environment setting", async () => {
  await using tmp = await tmpdir()
  delete process.env.OPENCODE_TUI_DIAGNOSTICS
  const app = await createTestRenderer({ width: 40, height: 5 })
  const first = startTuiDiagnostics(app.renderer, { log: tmp.path, intervalMs: 10 })
  const second = startTuiDiagnostics(app.renderer, { log: tmp.path, intervalMs: 10 })
  try {
    expect(first).toBeDefined()
    expect(second).toBeDefined()
    if (!first || !second) throw new Error("Automatic diagnostics did not start")
    expect(first?.file).not.toBe(second?.file)
    expect((await stat(path.join(tmp.path, "tui-diagnostics"))).mode & 0o777).toBe(0o700)
    expect((await stat(first.file)).mode & 0o777).toBe(0o600)
    await waitFor(async () => (await Bun.file(first.file).text()).trim().split("\n").length > 1)
    expect(await readdir(path.join(tmp.path, "tui-diagnostics"))).toHaveLength(2)
  } finally {
    first?.dispose()
    second?.dispose()
    app.renderer.destroy()
  }
})

test("a custom environment path overrides the automatic directory", async () => {
  await using tmp = await tmpdir()
  process.env.OPENCODE_TUI_DIAGNOSTICS = path.join(tmp.path, "custom.jsonl")
  const app = await createTestRenderer({ width: 40, height: 5 })
  const diagnostics = startTuiDiagnostics(app.renderer, { log: tmp.path })
  try {
    expect(diagnostics?.file).toBe(process.env.OPENCODE_TUI_DIAGNOSTICS)
    expect(await readdir(tmp.path)).toEqual(["custom.jsonl"])
  } finally {
    diagnostics?.dispose()
    app.renderer.destroy()
  }
})

test("unusable paths and a throwing warning handler do not fail startup", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "not-a-directory")
  await Bun.write(file, "untouched")
  const app = await createTestRenderer({ width: 40, height: 5 })
  const warnings: number[] = []
  try {
    expect(
      startTuiDiagnostics(app.renderer, {
        file: path.join(file, "diagnostics.jsonl"),
        onError: () => {
          warnings.push(1)
          throw new Error("Logger unavailable")
        },
      }),
    ).toBeUndefined()
    expect(warnings).toEqual([1])
    expect(await Bun.file(file).text()).toBe("untouched")
    app.renderer.requestRender()
    await app.renderOnce()
    expect(app.renderer.isDestroyed).toBe(false)
  } finally {
    app.renderer.destroy()
  }
})

test("refuses an automatic directory symlink without touching its target", async () => {
  await using tmp = await tmpdir()
  delete process.env.OPENCODE_TUI_DIAGNOSTICS
  await mkdir(path.join(tmp.path, "target"))
  await symlink(path.join(tmp.path, "target"), path.join(tmp.path, "tui-diagnostics"))
  const app = await createTestRenderer({ width: 40, height: 5 })
  try {
    expect(startTuiDiagnostics(app.renderer, { log: tmp.path })).toBeUndefined()
    expect(await readdir(path.join(tmp.path, "target"))).toEqual([])
  } finally {
    app.renderer.destroy()
  }
})

test("an oversized snapshot disables collection once and detaches its listeners", async () => {
  await using tmp = await tmpdir()
  const app = await createTestRenderer({ width: 40, height: 5 })
  const listeners = app.renderer.stdin.listenerCount("data")
  const warnings: number[] = []
  const file = path.join(tmp.path, "diagnostics.jsonl")
  try {
    expect(
      startTuiDiagnostics(app.renderer, {
        file,
        maxBytes: 2048,
        version: "x".repeat(4096),
        onError: () => warnings.push(1),
      }),
    ).toBeUndefined()
    expect((await stat(file)).size).toBe(0)
    expect(app.renderer.stdin.listenerCount("data")).toBe(listeners)
    await Bun.sleep(30)
    expect(warnings).toEqual([1])
    expect(app.renderer.isDestroyed).toBe(false)
  } finally {
    app.renderer.destroy()
  }
})

test("a renderer read failure stops collection without stopping the renderer", async () => {
  await using tmp = await tmpdir()
  const app = await createTestRenderer({ width: 40, height: 5 })
  const original = app.renderer.getSchedulerState
  const request = app.renderer.requestRender
  const warnings: number[] = []
  const file = path.join(tmp.path, "diagnostics.jsonl")
  const diagnostics = startTuiDiagnostics(app.renderer, { file, intervalMs: 10, onError: () => warnings.push(1) })
  try {
    // Inject only the public read boundary; no filesystem or global runtime behavior is replaced.
    app.renderer.getSchedulerState = () => {
      throw new Error("Renderer read unavailable")
    }
    await waitFor(async () => warnings.length === 1)
    const text = await Bun.file(file).text()
    await Bun.sleep(30)
    expect(await Bun.file(file).text()).toBe(text)
    expect(warnings).toEqual([1])
    expect(app.renderer.isDestroyed).toBe(false)
  } finally {
    app.renderer.getSchedulerState = original
    diagnostics?.dispose()
    expect(app.renderer.requestRender).toBe(request)
    app.renderer.destroy()
  }
})

test.skipIf(process.platform === "win32")(
  "a real write failure rolls back a partial snapshot without failing startup",
  async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "diagnostics.jsonl")
    const child = Bun.spawn(
      [
        "/bin/sh",
        "-c",
        'trap "" XFSZ; ulimit -f 1; exec "$@"',
        "diagnostic-write-limit",
        process.execPath,
        "--eval",
        `
      import { createTestRenderer } from "@opentui/core/testing"
      import { startTuiDiagnostics } from ${JSON.stringify(new URL("../src/diagnostics.ts", import.meta.url).href)}
      const app = await createTestRenderer({ width: 40, height: 5 })
      let warnings = 0
      const diagnostics = startTuiDiagnostics(app.renderer, {
        file: ${JSON.stringify(file)}, version: "x".repeat(2048), intervalMs: 10,
        onError: () => warnings++,
      })
      await Bun.sleep(30)
      if (diagnostics || warnings !== 1 || app.renderer.isDestroyed) process.exit(1)
      app.renderer.requestRender()
      await app.renderOnce()
      app.renderer.destroy()
    `,
      ],
      { stdout: "ignore", stderr: "pipe" },
    )
    const stderr = await new Response(child.stderr).text()
    expect(await child.exited, stderr).toBe(0)
    expect((await stat(file)).size).toBe(0)
  },
)

test("prunes only old or excess completed-process logs", async () => {
  await using tmp = await tmpdir()
  delete process.env.OPENCODE_TUI_DIAGNOSTICS
  const child = Bun.spawn([process.execPath, "-e", "process.exit(0)"], { stdout: "ignore", stderr: "ignore" })
  await child.exited
  const directory = path.join(tmp.path, "tui-diagnostics")
  await mkdir(directory)
  const now = Date.now()
  const files = await Promise.all(
    Array.from({ length: 40 }, async (_, index) => {
      const file = path.join(directory, `${child.pid}-${now}-${randomUUID()}.jsonl`)
      await Bun.write(file, "completed")
      const time = new Date(now - index * 1000)
      await utimes(file, time, time)
      return file
    }),
  )
  const live = path.join(directory, `${process.pid}-${now}-${randomUUID()}.jsonl`)
  const unknown = path.join(directory, `2147483648-${now}-${randomUUID()}.jsonl`)
  const stale = path.join(directory, `${child.pid}-${now}-${randomUUID()}.jsonl`)
  const link = path.join(directory, `${child.pid}-${now}-${randomUUID()}.jsonl`)
  await Bun.write(live, "live")
  await Bun.write(unknown, "unknown")
  await Bun.write(stale, "stale")
  await Bun.write(path.join(directory, "unrelated.txt"), "unrelated")
  await symlink(stale, link)
  const old = new Date(now - 8 * 24 * 60 * 60 * 1000)
  await utimes(live, old, old)
  await utimes(unknown, old, old)
  await utimes(stale, old, old)
  const app = await createTestRenderer({ width: 40, height: 5 })
  const diagnostics = startTuiDiagnostics(app.renderer, { log: tmp.path })
  try {
    expect(diagnostics).toBeDefined()
    expect(await Bun.file(live).text()).toBe("live")
    expect(await Bun.file(unknown).text()).toBe("unknown")
    expect(await Bun.file(path.join(directory, "unrelated.txt")).text()).toBe("unrelated")
    expect(await Bun.file(stale).exists()).toBe(false)
    expect((await readdir(directory)).includes(path.basename(link))).toBe(true)
    const retained = await Promise.all(files.map((file) => Bun.file(file).exists()))
    expect(retained).toEqual(files.map((_, index) => index < 32))
  } finally {
    diagnostics?.dispose()
    app.renderer.destroy()
  }
})
