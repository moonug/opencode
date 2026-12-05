import { expect, test } from "bun:test"
import { createPluginContext, type Registry, type usePluginHost } from "../src/plugin/api"
import { agent, model, renderLocal, session } from "./fixture/local"

// Eagerly read host services need a shape; model access goes through the real LocalProvider.
function pluginModel(local: ReturnType<typeof usePluginHost>["local"]) {
  const host = {
    app: {},
    client: {},
    keymap: {},
    shortcuts: {},
    keymapState: {},
    sessionTabs: {},
    local,
  } as unknown as ReturnType<typeof usePluginHost>
  const registry: Registry = { has: () => false, set() {}, remove() {}, active: () => true }
  return createPluginContext({ host, id: "test", options: undefined, owned: [], registry }).ui.model
}

test("plugins read and select variants of the selected model", async () => {
  await using setup = await renderLocal({ models: [model("first", ["low", "high"])] })
  const selected = pluginModel(setup.local)

  expect(selected.current()).toEqual({ providerID: "provider", modelID: "first", variant: undefined })
  expect(selected.variant.list()).toEqual(["low", "high"])

  expect(selected.variant.set("high")).toBe(true)
  expect(selected.current()?.variant).toBe("high")
  expect(setup.local.model.variant.current()).toBe("high")

  expect(selected.variant.set(undefined)).toBe(true)
  expect(selected.current()?.variant).toBeUndefined()
})

test("plugins cannot select unavailable variants or variants without a model", async () => {
  await using setup = await renderLocal({ models: [model("first", ["low", "high"])] })
  const selected = pluginModel(setup.local)
  expect(selected.variant.set("max")).toBe(false)
  expect(selected.current()?.variant).toBeUndefined()

  await using empty = await renderLocal({ models: [] })
  const none = pluginModel(empty.local)
  expect(none.current()).toBeUndefined()
  expect(none.variant.list()).toEqual([])
  expect(none.variant.set(undefined)).toBe(false)
})

test("model snapshot uses native per-agent selections and reflects optimistic picks", async () => {
  await using setup = await renderLocal({
    models: [model("first", ["low", "high"]), model("second", ["low", "high"])],
    agents: [agent("build"), agent("plan")],
    sessions: [{
      ...session("ses_models", { providerID: "provider", id: "wrong" }),
      experimental: {
        agentModels: {
          build: { model: { providerID: "provider", id: "second", variant: "high" }, pinned: true },
          plan: { model: { providerID: "provider", id: "first", variant: "low" } },
        },
      },
    }],
    fetch: (url) => url.pathname === "/api/experimental/session/ses_models/agent/build/model"
      ? new Response(null, { status: 204 })
      : undefined,
  })
  const selected = pluginModel(setup.local)
  await setup.data.session.sync("ses_models")
  setup.route.navigate({ type: "session", sessionID: "ses_models" })

  expect(selected.snapshot()).toEqual({
    sessionID: "ses_models",
    agentID: "build",
    agentModels: {
      build: { providerID: "provider", modelID: "second", variant: "high", pinned: true },
      plan: { providerID: "provider", modelID: "first", variant: "low" },
    },
  })

  setup.local.model.set({ providerID: "provider", modelID: "first" })
  expect(selected.snapshot().agentModels.build).toEqual({ providerID: "provider", modelID: "first", variant: undefined })
  expect(selected.snapshot().agentModels.build?.pinned).toBeUndefined()
})
