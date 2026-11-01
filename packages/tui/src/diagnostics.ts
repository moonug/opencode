import type { CliRenderer } from "@opentui/core"
import { randomUUID } from "node:crypto"
import { closeSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, unlinkSync, writeSync } from "node:fs"
import path from "node:path"
import type { OpenTuiKeymap } from "./keymap"

export type TuiDiagnostics = NonNullable<ReturnType<typeof startTuiDiagnostics>>
const requests = new WeakMap<CliRenderer, { listeners: Set<() => void>; dispose(): void }>()

export function startTuiDiagnostics(
  renderer: CliRenderer,
  input: {
    file?: string
    log?: string
    intervalMs?: number
    maxBytes?: number
    version?: string
    onError?: () => void
    keymap?: OpenTuiKeymap
  } = {},
) {
  const file = input.file ?? process.env.OPENCODE_TUI_DIAGNOSTICS
  if (file === "0" || (!file && !input.log)) return
  const maxBytes = input.maxBytes ?? 2 * 1024 * 1024
  const intervalMs = input.intervalMs ?? 5000
  const warning = { emitted: false }
  const warn = () => {
    if (warning.emitted) return
    warning.emitted = true
    try {
      input.onError?.()
    } catch {}
  }
  const output = (() => {
    try {
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 2048 || !Number.isSafeInteger(intervalMs) || intervalMs < 10) {
        throw new Error("Invalid TUI diagnostic limits")
      }
      const target =
        file ||
        (() => {
          const directory = path.join(input.log ?? "", "tui-diagnostics")
          mkdirSync(directory, { recursive: true, mode: 0o700 })
          if (!lstatSync(directory).isDirectory()) throw new Error("Invalid TUI diagnostic directory")
          pruneDiagnostics(directory)
          return path.join(directory, `${process.pid}-${Date.now()}-${randomUUID()}.jsonl`)
        })()
      // Exclusive creation refuses existing files and symlinks, including explicit user paths.
      return { file: target, fd: openSync(target, "wx", 0o600) }
    } catch {
      warn()
    }
  })()
  if (!output) return
  const counters = {
    raw: { count: 0, at: 0 },
    parsed: { count: 0, at: 0 },
    event: { count: 0, at: 0 },
    batch: { count: 0, at: 0 },
    palette: { count: 0, at: 0 },
    frame: { count: 0, at: 0 },
    request: { count: 0, at: 0 },
    store: { count: 0, at: 0 },
    view: { count: 0, at: 0 },
  }
  const state = { bytes: 0, sequence: 0, disposed: false, focused: undefined as boolean | undefined }
  const projection = { generation: 0, stores: 0, storeOwner: 0, viewOwner: 0, question: false, permission: false }
  const active = new Set<number>()
  const selection = { session: undefined as string | undefined }
  const mark = (name: keyof typeof counters) => {
    if (state.disposed) return
    counters[name].count++
    counters[name].at = Date.now()
  }
  const raw = () => mark("raw")
  const parsed = () => {
    mark("parsed")
    return false
  }
  const frame = () => mark("frame")
  const focus = () => (state.focused = true)
  const blur = () => (state.focused = false)
  const offRequests = trackRequests(renderer, () => mark("request"))
  const dispose = () => {
    if (state.disposed) return
    state.disposed = true
    clearInterval(timer)
    offRequests()
    active.clear()
    selection.session = undefined
    renderer.stdin.off("data", raw)
    renderer.removeInputHandler(parsed)
    renderer.off("frame", frame)
    renderer.off("focus", focus)
    renderer.off("blur", blur)
    renderer.off("destroy", dispose)
    try {
      closeSync(output.fd)
    } catch {
      warn()
    }
  }
  const snapshot = () => {
    if (state.disposed) return
    try {
      const line = Buffer.from(
        JSON.stringify({
          format: 1,
          pid: process.pid,
          time: Date.now(),
          sequence: state.sequence++,
          version: input.version,
          bun: Bun.version,
          platform: process.platform,
          counters,
          focused: state.focused,
          projection: {
            ...projection,
            activeStores: active.size,
            selected: selection.session !== undefined,
            storeOwnerActive: active.has(projection.storeOwner),
            viewOwnerActive: active.has(projection.viewOwner),
          },
          keymap: input.keymap && {
            mode:
              ["base", "question", "modal", "autocomplete"].find(
                (mode) => mode === input.keymap?.getData("opencode.mode"),
              ) ?? "other",
            paletteBindings:
              input.keymap
                .getCommandBindings({ visibility: "active", commands: ["command.palette.show"] })
                .get("command.palette.show")?.length ?? 0,
          },
          renderer: {
            control: renderer.controlState,
            destroyed: renderer.isDestroyed,
            selection: renderer.getSelection() !== null,
            frameId: renderer.frameId,
            ...renderer.getSchedulerState(),
            liveRequests: renderer.liveRequestCount,
            useThread: renderer.useThread,
            screenMode: renderer.screenMode,
            externalOutputMode: renderer.externalOutputMode,
            width: renderer.terminalWidth,
            height: renderer.terminalHeight,
          },
        }) + "\n",
      )
      if (line.length > maxBytes) throw new Error("TUI diagnostic snapshot exceeds its limit")
      // Keep the latest window on the same private descriptor, without an asynchronous write backlog.
      if (state.bytes + line.length > maxBytes) {
        ftruncateSync(output.fd, 0)
        state.bytes = 0
      }
      let offset = 0
      while (offset < line.length) {
        const written = writeSync(output.fd, line, offset, line.length - offset, state.bytes + offset)
        if (written === 0) throw new Error("TUI diagnostic write made no progress")
        offset += written
      }
      state.bytes += line.length
    } catch {
      try {
        ftruncateSync(output.fd, state.bytes)
      } catch {}
      warn()
      dispose()
    }
  }
  const timer = setInterval(snapshot, intervalMs)
  timer.unref()
  renderer.stdin.prependListener("data", raw)
  renderer.prependInputHandler(parsed)
  renderer.on("frame", frame)
  renderer.on("focus", focus)
  renderer.on("blur", blur)
  renderer.once("destroy", dispose)
  snapshot()
  if (state.disposed) return
  return {
    file: output.file,
    mark,
    dispose,
    sync() {
      if (state.disposed) return
      const owner = ++projection.stores
      active.add(owner)
      return {
        select(session: string) {
          selection.session = session
          projection.viewOwner = owner
          projection.question = false
          projection.permission = false
          const generation = ++projection.generation
          return () => {
            if (generation !== projection.generation) return
            selection.session = undefined
            projection.viewOwner = 0
            projection.question = false
            projection.permission = false
          }
        },
        applied(session: string) {
          if (state.disposed || selection.session !== session) return
          projection.storeOwner = owner
          mark("store")
        },
        observed(session: string, question: boolean, permission: boolean) {
          if (state.disposed || selection.session !== session) return
          projection.viewOwner = owner
          projection.question = question
          projection.permission = permission
          mark("view")
        },
        dispose() {
          active.delete(owner)
        },
      }
    },
  }
}

function trackRequests(renderer: CliRenderer, mark: () => void) {
  const observer =
    requests.get(renderer) ??
    (() => {
      const listeners = new Set<() => void>()
      const original = renderer.requestRender
      const own = Object.hasOwn(renderer, "requestRender")
      const wrapped = function (this: CliRenderer, ...args: Parameters<CliRenderer["requestRender"]>) {
        listeners.forEach((listener) => listener())
        return original.apply(this, args)
      }
      renderer.requestRender = wrapped
      const observer = {
        listeners,
        dispose() {
          if (renderer.requestRender === wrapped) {
            if (own) renderer.requestRender = original
            if (!own) Reflect.deleteProperty(renderer, "requestRender")
          }
          requests.delete(renderer)
        },
      }
      requests.set(renderer, observer)
      return observer
    })()
  observer.listeners.add(mark)
  return () => {
    if (!observer.listeners.delete(mark)) return
    if (observer.listeners.size === 0) observer.dispose()
  }
}

function pruneDiagnostics(directory: string) {
  const completed = readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => {
      const match = /^([1-9]\d*)-\d{13}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/.exec(
        entry.name,
      )
      if (!match || !entry.isFile() || !processExited(Number(match[1]))) return []
      const file = path.join(directory, entry.name)
      try {
        const stat = lstatSync(file)
        return stat.isFile() ? [{ file, stat, pid: Number(match[1]) }] : []
      } catch (error) {
        if (isMissing(error)) return []
        throw error
      }
    })
    .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs || a.file.localeCompare(b.file))
  completed.forEach((entry, index) => {
    if (index < 32 && Date.now() - entry.stat.mtimeMs <= 7 * 24 * 60 * 60 * 1000) return
    try {
      const current = lstatSync(entry.file)
      if (
        !processExited(entry.pid) ||
        !current.isFile() ||
        current.ino !== entry.stat.ino ||
        current.dev !== entry.stat.dev ||
        current.mtimeMs !== entry.stat.mtimeMs
      )
        return
      unlinkSync(entry.file)
    } catch (error) {
      if (!isMissing(error)) throw error
    }
  })
}

function processExited(pid: number) {
  if (!Number.isSafeInteger(pid) || pid > 2147483647) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH"
  }
}

function isMissing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}
