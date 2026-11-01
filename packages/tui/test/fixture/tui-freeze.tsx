/** @jsxImportSource @opentui/solid */
import { createCliRenderer } from "@opentui/core"
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { render } from "@opentui/solid"
import type { GlobalEvent } from "@opencode-ai/sdk/v2"
import { createSignal, onCleanup } from "solid-js"
import { CommandPaletteDialog } from "../../src/component/command-palette"
import { TuiConfigProvider } from "../../src/config"
import { ClipboardProvider } from "../../src/context/clipboard"
import { KVProvider } from "../../src/context/kv"
import { SDKProvider, useSDK } from "../../src/context/sdk"
import { ThemeProvider } from "../../src/context/theme"
import { startTuiDiagnostics } from "../../src/diagnostics"
import { openEditor } from "../../src/editor"
import { OpencodeKeymapProvider, registerOpencodeKeymap } from "../../src/keymap"
import { DialogProvider, useDialog } from "../../src/ui/dialog"
import { ToastProvider } from "../../src/ui/toast"
import { TestTuiContexts } from "./tui-environment"
import { createTuiResolvedConfig } from "./tui-runtime"

if (process.argv[3] === "session") {
  const { runSessionProbe } = await import("./tui-freeze-session")
  await runSessionProbe()
  process.exit(0)
}

// Only synthetic SDK events are used. No server, provider, plugin host or deployment commands are started.
const renderer = await createCliRenderer({
  useThread: process.argv[2] === "threaded",
  exitOnCtrlC: true,
  openConsoleOnError: false,
  useMouse: true,
  targetFps: 60,
})
const diagnostics = startTuiDiagnostics(renderer, {
  log: process.cwd(),
  intervalMs: 100,
  version: "tui-freeze-fixture",
})
const config = createTuiResolvedConfig()
const keymap = createDefaultOpenTuiKeymap(renderer)
const offKeymap = registerOpencodeKeymap(keymap, renderer, config)
const handlers = new Set<(event: GlobalEvent) => void>()
let sequence = 0
const timer = setInterval(() => {
  const event: GlobalEvent = {
    directory: process.cwd(),
    payload: { id: String(++sequence), type: "session.idle", properties: { sessionID: "fixture" } },
  }
  for (const handler of handlers) handler(event)
}, 20)

function Probe() {
  const sdk = useSDK()
  const dialog = useDialog()
  const [received, setReceived] = createSignal("0")
  const off = sdk.event.on("event", (event) => setReceived(event.payload.id))
  const offCommands = keymap.registerLayer({
    commands: [
      {
        name: "command.palette.show",
        title: "Show command palette",
        hidden: true,
        run() {
          diagnostics?.mark("palette")
          dialog.replace(() => <CommandPaletteDialog />)
        },
      },
      {
        name: "fixture.editor",
        title: "Open fixture editor",
        run() {
          void openEditor({ value: "synthetic fixture", renderer })
        },
      },
      {
        name: "fixture.clearSelection",
        title: "Clear fixture selection",
        run() {
          renderer.clearSelection()
        },
      },
      {
        name: "fixture.freeze",
        title: "Inject an unresolved frame (negative control only)",
        run() {
          renderer.setFrameCallback(() => new Promise<void>(() => {}))
          renderer.requestRender()
        },
      },
    ],
    bindings: [
      ...config.keybinds.gather("fixture", ["command.palette.show"]),
      { key: "ctrl+e", cmd: "fixture.editor" },
      { key: "ctrl+l", cmd: "fixture.clearSelection" },
      { key: "ctrl+f", cmd: "fixture.freeze" },
    ],
  })
  onCleanup(() => {
    offCommands()
    off()
  })
  return (
    <box flexDirection="column">
      <text>{`BACKEND ${received()}`}</text>
      <text>Selectable synthetic tool output, not a production session.</text>
      <text>{`${"Synthetic output across a long wrapped line. ".repeat(30)} ${received()}`}</text>
    </box>
  )
}

await render(
  () => (
    <TestTuiContexts paths={{ home: process.cwd(), state: process.cwd(), worktree: process.cwd() }}>
      <TuiConfigProvider config={config}>
        <ClipboardProvider value={{}}>
          <OpencodeKeymapProvider keymap={keymap}>
            <KVProvider>
              <ThemeProvider mode="dark" source={{ discover: async () => ({}) }}>
                <ToastProvider>
                  <SDKProvider
                    url="http://127.0.0.1:1"
                    fetch={Object.assign(
                      async () => {
                        throw new Error("Network access is forbidden in this fixture")
                      },
                      { preconnect() {} },
                    )}
                    diagnostics={diagnostics}
                    events={{
                      subscribe: async (handler) => {
                        handlers.add(handler)
                        return () => {
                          handlers.delete(handler)
                        }
                      },
                    }}
                  >
                    <DialogProvider>
                      <Probe />
                    </DialogProvider>
                  </SDKProvider>
                </ToastProvider>
              </ThemeProvider>
            </KVProvider>
          </OpencodeKeymapProvider>
        </ClipboardProvider>
      </TuiConfigProvider>
    </TestTuiContexts>
  ),
  renderer,
)

function stop() {
  clearInterval(timer)
  diagnostics?.dispose()
  offKeymap()
  renderer.destroy()
  process.exit(0)
}

process.once("SIGTERM", stop)
process.once("SIGHUP", stop)
