/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { InputRenderable } from "@opentui/core"
import type { ModelInfo } from "@opencode/client"
import { expect, test } from "bun:test"
import path from "node:path"
import { onMount } from "solid-js"
import { DialogModel } from "../../src/component/dialog-model"
import { ConfigProvider } from "../../src/config"
import { ArgsProvider } from "../../src/context/args"
import { ClientProvider } from "../../src/context/client"
import { DataProvider, useData } from "../../src/context/data"
import { LocalProvider } from "../../src/context/local"
import { Keymap } from "../../src/context/keymap"
import { LocationProvider, useLocation } from "../../src/context/location"
import { PermissionProvider } from "../../src/context/permission"
import { RouteProvider } from "../../src/context/route"
import { ThemeProvider } from "../../src/context/theme"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"
import { DialogProvider, useDialog } from "../../src/ui/dialog"
import { ToastProvider } from "../../src/ui/toast"
import { emptyThemeSource, tmpdir } from "../fixture/fixture"
import { createApi, createEventStream, createFetch, json } from "../fixture/tui-client"
import { TestTuiContexts } from "../fixture/tui-environment"

const models: ModelInfo[] = [
  {
    id: "paid-model",
    modelID: "paid-model",
    providerID: "demo",
    name: "Paid Model",
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    variants: [],
    time: { released: 0 },
    cost: [{ input: 1, output: 1, cache: { read: 0, write: 0 } }],
    status: "active",
    enabled: true,
    limit: { context: 100_000, output: 10_000 },
  },
  {
    id: "free-model",
    modelID: "free-model",
    providerID: "demo",
    name: "Free Model",
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    variants: [],
    time: { released: 0 },
    cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
    status: "active",
    enabled: true,
    limit: { context: 100_000, output: 10_000 },
  },
]

test("a resumed session uses its Location's connected provider and persists selection only to that session", async () => {
  await using fixture = await renderPicker({
    launchDirectory: "/tmp/rtphp8/junk/moonug",
    sessionDirectory: "/tmp/rtphp8",
    connectedDirectories: new Set(["/tmp/rtphp8"]),
  })

  expect(fixture.app.captureCharFrame()).toContain("Paid Model")
  expect(fixture.app.captureCharFrame()).toContain("Free Model")
  expect(fixture.integrationReads).toEqual({ "/tmp/rtphp8": 1 })

  await fixture.app.waitForFrame(
    (frame) =>
      frame.includes("connect integration") &&
      frame.includes("Paid Model") &&
      fixture.app.renderer.currentFocusedRenderable instanceof InputRenderable,
  )
  await fixture.app.mockInput.typeText("Paid Model")
  await fixture.app.renderOnce()
  fixture.app.mockInput.pressEnter()
  await fixture.app.waitFor(() => fixture.selections.length === 1)

  expect(fixture.selections).toEqual([
    {
      sessionID: fixture.sessionID,
      agentID: "build",
      model: { model: { providerID: "demo", id: "paid-model" } },
    },
  ])
  expect(fixture.prompts).toEqual([])
})

test("a connected launch Location does not grant connected-model access to another Location", async () => {
  await using fixture = await renderPicker({
    launchDirectory: "/tmp/launch",
    sessionDirectory: "/tmp/other",
    connectedDirectories: new Set(["/tmp/launch"]),
    preloadLaunch: true,
  })

  const frame = fixture.app.captureCharFrame()
  expect(frame).toContain("connect provider")
  expect(frame).toContain("Free Model")
  expect(frame).not.toContain("Paid Model")
  expect(fixture.integrationReads).toEqual({ "/tmp/launch": 1, "/tmp/other": 1 })
})

test("a connection in the same directory keeps the connected model picker", async () => {
  await using fixture = await renderPicker({
    launchDirectory: "/tmp/same",
    sessionDirectory: "/tmp/same",
    connectedDirectories: new Set(["/tmp/same"]),
  })

  expect(fixture.app.captureCharFrame()).toContain("connect integration")
  expect(fixture.app.captureCharFrame()).toContain("Paid Model")
})

test("the picker reacts when the active session Location changes", async () => {
  await using fixture = await renderPicker({
    launchDirectory: "/tmp/launch",
    sessionDirectory: "/tmp/connected",
    connectedDirectories: new Set(["/tmp/connected"]),
  })

  expect(fixture.app.captureCharFrame()).toContain("Paid Model")
  fixture.location.set({ directory: "/tmp/disconnected" })
  await fixture.data.location.sync({ directory: "/tmp/disconnected" })
  await fixture.app.waitForFrame((frame) => frame.includes("connect provider") && frame.includes("Free Model"))
  expect(fixture.app.captureCharFrame()).not.toContain("Paid Model")

  fixture.location.set({ directory: "/tmp/connected" })
  await fixture.data.location.sync({ directory: "/tmp/connected" })
  await fixture.app.waitForFrame((frame) => frame.includes("connect integration") && frame.includes("Paid Model"))
})

async function renderPicker(input: {
  launchDirectory: string
  sessionDirectory: string
  connectedDirectories: Set<string>
  preloadLaunch?: boolean
}) {
  const temporary = await tmpdir()
  await Bun.write(path.join(temporary.path, "model.json"), "{}\n")
  const events = createEventStream()
  const integrationReads: Record<string, number> = {}
  const selections: { sessionID: string; agentID: string; model: unknown }[] = []
  const prompts: string[] = []
  const sessionID = `ses_${crypto.randomUUID().replaceAll("-", "")}`
  const calls = createFetch(async (url, request) => {
    const directory = url.searchParams.get("location[directory]") ?? input.launchDirectory
    const location = { directory, project: { id: "project", directory, canonical: directory } }

    if (url.pathname === "/api/location") return json(location)
    if (url.pathname === "/api/integration") {
      integrationReads[directory] = (integrationReads[directory] ?? 0) + 1
      return json({
        location,
        data: [
          {
            id: "openai",
            name: "OpenAI",
            methods: [{ type: "key", label: "API key" }],
            connections: input.connectedDirectories.has(directory)
              ? [{ type: "credential", method: "key", id: "cred_test", label: "Test" }]
              : [],
          },
        ],
      })
    }
    if (url.pathname === "/api/model") return json({ location, data: models })
    if (url.pathname === "/api/provider")
      return json({
        location,
        // The demo provider is launch-config only: other Locations must not
        // count its catalog as their own connected provider.
        data: directory === input.launchDirectory ? [{ id: "demo", name: "Demo" }] : [],
      })
    if (url.pathname === "/api/agent")
      return json({
        location,
        data: [{ id: "build", name: "Build", mode: "primary", hidden: false, permissions: [] }],
      })
    if (url.pathname === `/api/session/${sessionID}`)
      return json({
        data: {
          id: sessionID,
          title: "RT PHP8",
          projectID: "project",
          location: { directory: input.sessionDirectory },
          agent: "build",
          model: { providerID: "demo", id: "free-model" },
          experimental: {
            agentModels: { build: { model: { providerID: "demo", id: "free-model" } } },
          },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 0, updated: 0 },
        },
      })
    if (url.pathname === `/api/experimental/session/${sessionID}/agent/build/model` && request.method === "POST") {
      selections.push({ sessionID, agentID: "build", model: await request.json() })
      return new Response(null, { status: 204 })
    }
    if (url.pathname === `/api/session/${sessionID}/prompt` && request.method === "POST") {
      prompts.push(sessionID)
      return json({ data: {} })
    }
    return undefined
  }, events)

  let data!: ReturnType<typeof useData>
  let location!: ReturnType<typeof useLocation>
  let dialog!: ReturnType<typeof useDialog>
  const setup = await testRender(
    () => (
      <TestTuiContexts cwd={input.launchDirectory} paths={{ home: temporary.path, state: temporary.path }}>
        <ArgsProvider>
          <ConfigProvider
            config={createTuiResolvedConfig({ animations: false, experimental: { "new-designs": true } })}
          >
            <Keymap.Provider>
              <ThemeProvider mode="dark" source={emptyThemeSource}>
                <ToastProvider>
                  <RouteProvider initialRoute={{ type: "session", sessionID }}>
                    <ClientProvider api={createApi(calls.fetch)}>
                      <DataProvider directory={input.launchDirectory}>
                        <LocationProvider>
                          <PermissionProvider>
                            <LocalProvider>
                              <DialogProvider>
                                {(() => {
                                  data = useData()
                                  location = useLocation()
                                  dialog = useDialog()
                                  onMount(() => {
                                    void (async () => {
                                      await data.location.syncInfo({ directory: input.launchDirectory })
                                      if (input.preloadLaunch)
                                        await data.location.sync({ directory: input.launchDirectory })
                                      location.set({ directory: input.sessionDirectory })
                                      await data.location.sync({ directory: input.sessionDirectory })
                                      dialog.replace(() => <DialogModel />)
                                    })()
                                  })
                                  return <box />
                                })()}
                              </DialogProvider>
                            </LocalProvider>
                          </PermissionProvider>
                        </LocationProvider>
                      </DataProvider>
                    </ClientProvider>
                  </RouteProvider>
                </ToastProvider>
              </ThemeProvider>
            </Keymap.Provider>
          </ConfigProvider>
        </ArgsProvider>
      </TestTuiContexts>
    ),
    { width: 100, height: 30, kittyKeyboard: true },
  )
  try {
    setup.renderer.start()
    await setup.waitForFrame((frame) => frame.includes("Paid Model") || frame.includes("connect provider"))
  } catch (error) {
    setup.renderer.destroy()
    await temporary[Symbol.asyncDispose]()
    throw error
  }
  return {
    app: setup,
    sessionID,
    data,
    location,
    integrationReads,
    selections,
    prompts,
    async [Symbol.asyncDispose]() {
      setup.renderer.destroy()
      await temporary[Symbol.asyncDispose]()
    },
  }
}
