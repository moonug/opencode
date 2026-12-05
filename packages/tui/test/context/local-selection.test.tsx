import { expect, test } from "bun:test"
import path from "node:path"
import { createModelPreferenceRepository } from "../../src/model-preference"
import { writeJsonAtomic } from "../../src/util/persistence"
import { tmpdir } from "../fixture/fixture"
import { agent, model, renderLocal, session, waitForModel } from "../fixture/local"
import { directory, json } from "../fixture/tui-client"

type AgentModelSelection = { model: { providerID: string; id: string; variant?: string }; pinned?: boolean }
type NativeSession = ReturnType<typeof session> & { experimental: { agentModels: Record<string, AgentModelSelection> } }

function selectedSession(id: string, agentModels: Record<string, AgentModelSelection>): NativeSession {
  return {
    ...session(id, { providerID: "provider", id: "wrong" }),
    experimental: { agentModels },
  }
}

test("cycles all recent models in a stable order in both directions", async () => {
  await using setup = await renderLocal({
    models: [model("first"), model("second"), model("third")],
    preferences: { recent: ["first", "second", "third"].map((modelID) => ({ providerID: "provider", modelID })) },
  })
  expect(setup.local.model.current()?.modelID).toBe("first")
  for (const id of ["second", "third", "first"]) {
    setup.local.model.cycle(1)
    expect(setup.local.model.current()?.modelID).toBe(id)
  }
  for (const id of ["third", "second", "first"]) {
    setup.local.model.cycle(-1)
    expect(setup.local.model.current()?.modelID).toBe(id)
  }
})

test("uses the last configured model and variant ahead of recents", async () => {
  await using setup = await renderLocal({
    models: [model("first"), model("second", ["low", "high"]), model("third")],
    preferences: { recent: [{ providerID: "provider", modelID: "third" }] },
    fetch: (url) => {
      if (url.pathname === "/api/config")
        return json([
          { type: "document", info: { model: "provider/first" } },
          { type: "document", info: { model: { providerID: "provider", model: "second", variant: "high" } } },
          { type: "document", info: {} },
        ])
    },
  })
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "second", variant: "high" })
})

test("switching agents restores their model and variant within the session", async () => {
  await using setup = await renderLocal({
    models: [model("first", ["low", "high"]), model("second", ["low", "high"]), model("third", ["low", "high"])],
    agents: [
      agent("build", { providerID: "provider", id: "first", variant: "high" }),
      agent("plan", { providerID: "provider", id: "second", variant: "low" }),
    ],
    sessions: [session("ses_first", { providerID: "provider", id: "first", variant: "low" })],
  })
  await setup.data.session.sync("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "first", variant: "low" })
  setup.local.agent.move(1)
  expect(setup.local.agent.current()?.id).toBe("plan")
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "second", variant: "low" })
  setup.local.model.set({ providerID: "provider", modelID: "third" })
  setup.local.model.variant.set("high")
  setup.local.agent.move(-1)
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "first", variant: "low" })
  setup.local.agent.set("plan")
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "third", variant: "high" })
})

test("agent and model drafts are isolated across sessions and survive navigation", async () => {
  await using setup = await renderLocal({
    models: [model("first", ["low", "high"]), model("second", ["low", "high"])],
    agents: [agent("build"), agent("plan", { providerID: "provider", id: "second" })],
    sessions: [
      session("ses_first", { providerID: "provider", id: "first", variant: "low" }),
      session("ses_second", { providerID: "provider", id: "second", variant: "high" }, "plan"),
    ],
  })
  await Promise.all([setup.data.session.sync("ses_first"), setup.data.session.sync("ses_second")])
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  setup.local.agent.set("plan")
  setup.local.model.variant.set("low")
  setup.route.navigate({ type: "session", sessionID: "ses_second" })
  expect(setup.local.agent.current()?.id).toBe("plan")
  expect(setup.local.model.variant.current()).toBe("high")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  expect(setup.local.agent.current()?.id).toBe("plan")
  expect(setup.local.model.variant.current()).toBe("low")
  setup.local.agent.set("build")
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "first", variant: "low" })
})

test("retains an unavailable saved session model instead of selecting a fallback", async () => {
  const selected = { providerID: "provider", id: "missing", variant: "high" }
  await using setup = await renderLocal({
    models: [model("first", ["low", "high"]), model("second")],
    agents: [agent("build", { providerID: "provider", id: "first", variant: "low" })],
    sessions: [session("ses_first", selected)],
  })
  await setup.data.session.sync("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "missing", variant: "high" })
  expect(setup.local.model.available()).toBe(false)
  expect(setup.data.session.get("ses_first")?.model).toEqual(selected)
})

test("new-session fallback skips unavailable CLI models and never automatically selects recents", async () => {
  await using setup = await renderLocal({
    models: [model("first"), model("second")],
    args: { model: "provider/missing-cli" },
    preferences: {
      recent: [
        { providerID: "provider", modelID: "missing-recent" },
        { providerID: "provider", modelID: "second" },
      ],
    },
  })
  expect(setup.local.model.current()?.modelID).toBe("first")
  expect(setup.local.model.available()).toBe(true)
})

test.each([undefined, "plan"])(
  "startup CLI model survives hydration and later choices (agent=%s)",
  async (cliAgent) => {
    const catalog = Promise.withResolvers<Response>()
    const first = { providerID: "provider", modelID: "first" }
    const second = { providerID: "provider", modelID: "second" }
    await using setup = await renderLocal({
      waitForReady: false,
      args: { model: "provider/second", agent: cliAgent },
      agents: [
        agent("build", { providerID: "provider", id: "third" }),
        agent("plan", { providerID: "provider", id: "third" }),
      ],
      sessions: [session("ses_first", { providerID: "provider", id: "third" }, cliAgent ?? "build")],
      preferences: { agents: { [cliAgent ?? "build"]: first }, favorite: [first] },
      onMount(local) {
        expect(local.model.ready).toBe(false)
        expect(local.model.catalogReady).toBe(false)
        local.model.set(second, { recent: true })
      },
      fetch: (url) => {
        if (url.pathname === "/api/model") return catalog.promise
        if (url.pathname === "/api/config") return json([{ type: "document", info: { model: "provider/first" } }])
      },
    })
    try {
      await waitForModel(() => setup.local.model.ready)
      expect(setup.local.model.favorite()).toEqual([first])
      expect(setup.local.model.catalogReady).toBe(false)
    } finally {
      catalog.resolve(json({ location: { directory }, data: [model("first"), model("second"), model("third")] }))
    }
    await setup.data.location.sync()
    setup.local.agent.set(cliAgent ?? "build")
    expect(setup.local.model.current()).toEqual(second)
    setup.local.agent.set(cliAgent ? "build" : "plan")
    expect(setup.local.model.current()?.modelID).toBe("third")
    setup.local.agent.set(cliAgent ?? "build")
    expect(setup.local.model.current()).toEqual(second)
    await setup.data.session.sync("ses_first")
    setup.route.navigate({ type: "session", sessionID: "ses_first" })
    expect(setup.local.model.current()?.modelID).toBe("third")
    setup.local.model.set(first)
    setup.route.navigate({ type: "home" })
    expect(setup.local.model.current()).toEqual(second)
    setup.local.model.set(first, { recent: true })
    expect(setup.local.model.current()).toEqual(first)
    await waitForModel(async () => {
      const saved = await createModelPreferenceRepository(path.join(setup.state, "model.json")).load()
      return saved.recent[0]?.modelID === "first"
    })
    await writeJsonAtomic(path.join(setup.state, "model.json"), {
      agents: { [cliAgent ?? "build"]: second },
      favorite: [second],
    })
    await waitForModel(() => setup.local.model.favorite()[0]?.modelID === "second")
    expect(setup.local.model.current()).toEqual(first)
  },
)

test("home models and per-model variants survive restart without leaking to an unset agent", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "model.json")
  const first = { providerID: "provider", modelID: "first" }
  const second = { providerID: "provider", modelID: "second" }
  const input = {
    state: tmp.path,
    models: [model("first", ["low", "high"]), model("second", ["low", "high"])],
    agents: [agent("build"), agent("plan", { providerID: "provider", id: "second", variant: "high" }), agent("unset")],
  }
  {
    await using setup = await renderLocal(input)
    setup.local.model.set({ ...second }, { recent: true })
    setup.local.model.variant.set("high")
    setup.local.agent.set("plan")
    setup.local.model.set({ ...second })
    setup.local.model.variant.set(undefined)
    expect(setup.local.model.selection()).toEqual({ ...second, variant: undefined })
    setup.local.agent.set("build")
    expect(setup.local.model.selection()).toEqual({ ...second, variant: "high" })
    setup.local.model.set({ ...first })
    setup.local.model.variant.set("low")
    setup.local.model.set({ ...second })
    expect(setup.local.model.selection()).toEqual({ ...second, variant: "high" })
    setup.local.agent.set("unset")
    expect(setup.local.model.selection()).toEqual({ ...first, variant: undefined })
    await waitForModel(async () => {
      const saved = await createModelPreferenceRepository(file).load()
      return saved.agents?.build?.modelID === "second" && saved.variant["build/provider/first"] === "low"
    })
  }
  await using restarted = await renderLocal(input)
  expect(restarted.local.model.selection()).toEqual({ ...second, variant: "high" })
  restarted.local.agent.set("plan")
  expect(restarted.local.model.selection()).toEqual({ ...second, variant: undefined })
  restarted.local.agent.set("unset")
  expect(restarted.local.model.selection()).toEqual({ ...first, variant: undefined })
  expect(await Bun.file(file).json()).toEqual({
    agents: { build: second, plan: second },
    recent: [second],
    favorite: [],
    variant: {
      "build/provider/second": "high",
      "plan/provider/second": "default",
      "build/provider/first": "low",
    },
  })
})

test("session model and variant picks leave home choices intact", async () => {
  await using tmp = await tmpdir()
  const first = { providerID: "provider", modelID: "first" }
  const second = { providerID: "provider", modelID: "second" }
  const durable = { providerID: "provider", id: "second", variant: "low" }
  const input = {
    state: tmp.path,
    models: [model("first", ["low", "high"]), model("second", ["low", "high"])],
    agents: [agent("build"), agent("plan")],
    sessions: [session("ses_first", durable), session("ses_second", durable)],
  }
  {
    await using setup = await renderLocal({
      ...input,
      preferences: { agents: { build: first, plan: second }, variant: { "build/provider/first": "low" } },
    })
    await Promise.all([setup.data.session.sync("ses_first"), setup.data.session.sync("ses_second")])
    setup.route.navigate({ type: "session", sessionID: "ses_first" })
    expect(setup.local.model.selection()).toEqual({ ...second, variant: "low" })
    setup.local.model.variant.set("high")
    expect(setup.local.model.selection()).toEqual({ ...second, variant: "high" })
    setup.local.model.set({ ...first })
    setup.local.model.variant.set(undefined)
    setup.local.model.set({ ...second }, { recent: true })
    expect(setup.local.model.selection()).toEqual({ ...second, variant: undefined })
    setup.route.navigate({ type: "session", sessionID: "ses_second" })
    expect(setup.local.model.selection()).toEqual({ ...second, variant: "low" })
    setup.route.navigate({ type: "home" })
    expect(setup.local.model.selection()).toEqual({ ...first, variant: "low" })
    setup.local.agent.set("plan")
    expect(setup.local.model.selection()).toEqual({ ...second, variant: undefined })
    expect(setup.data.session.get("ses_first")?.model).toEqual(durable)
    expect(setup.data.session.get("ses_second")?.model).toEqual(durable)
    await waitForModel(async () => {
      const saved = await createModelPreferenceRepository(path.join(tmp.path, "model.json")).load()
      return saved.recent[0]?.modelID === "second" && saved.variant["build/provider/first"] === "low"
    })
  }
  await using restarted = await renderLocal(input)
  expect(restarted.local.model.selection()).toEqual({ ...first, variant: "low" })
  expect(await Bun.file(path.join(tmp.path, "model.json")).json()).toEqual({
    agents: { build: first, plan: second },
    recent: [second],
    favorite: [],
    variant: { "build/provider/first": "low" },
  })
  await restarted.data.session.sync("ses_first")
  restarted.route.navigate({ type: "session", sessionID: "ses_first" })
  expect(restarted.local.model.selection()).toEqual({ ...second, variant: "low" })
})

test("native per-agent picks persist independently across sessions and restart", async () => {
  await using tmp = await tmpdir()
  const first = { providerID: "provider", modelID: "first" }
  const second = { providerID: "provider", modelID: "second" }
  const stored = new Map<string, NativeSession>([
    ["ses_first", selectedSession("ses_first", {
      build: { model: { providerID: "provider", id: "second", variant: "high" }, pinned: true },
      plan: { model: { providerID: "provider", id: "first", variant: "low" } },
    })],
    ["ses_second", selectedSession("ses_second", {
      build: { model: { providerID: "provider", id: "first", variant: "low" } },
      plan: { model: { providerID: "provider", id: "second", variant: "high" } },
    })],
  ])
  const writes: Array<{ sessionID: string; agentID: string; model: AgentModelSelection["model"] }> = []
  const fetch = async (url: URL, request: Request) => {
    const selected = url.pathname.match(/^\/api\/experimental\/session\/([^/]+)\/agent\/([^/]+)\/model$/)
    if (selected) {
      const sessionID = selected[1]!
      const agentID = selected[2]!
      const body = await request.json() as { model: AgentModelSelection["model"] }
      writes.push({ sessionID, agentID, model: body.model })
      const current = stored.get(sessionID)!
      stored.set(sessionID, {
        ...current,
        experimental: {
          agentModels: { ...current.experimental.agentModels, [agentID]: { model: body.model } },
        },
      })
      return new Response(null, { status: 204 })
    }
    const sessionID = url.pathname.match(/^\/api\/session\/([^/]+)$/)?.[1]
    const value = sessionID && stored.get(sessionID)
    if (value) return json({ data: value })
  }
  const input = {
    state: tmp.path,
    models: [model("first", ["low", "high"]), model("second", ["low", "high"])],
    agents: [agent("build"), agent("plan")],
    sessions: [...stored.values()],
    preferences: {
      agents: { build: first, plan: second },
      variant: { "build/provider/first": "low", "plan/provider/second": "high" },
    },
    fetch,
  }
  {
    await using setup = await renderLocal(input)
    await Promise.all([setup.data.session.sync("ses_first"), setup.data.session.sync("ses_second")])
    setup.route.navigate({ type: "session", sessionID: "ses_first" })
    expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "second", variant: "high" })
    setup.local.agent.set("plan")
    expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "first", variant: "low" })
    setup.local.model.variant.set("high")
    setup.local.model.set(second)
    await setup.local.model.waitForSessionSelectionWrites("ses_first")
    expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "second", variant: "high" })
    expect(setup.data.session.get("ses_first")?.model).toEqual({ providerID: "provider", id: "wrong" })
    setup.route.navigate({ type: "session", sessionID: "ses_second" })
    expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "first", variant: "low" })
    setup.route.navigate({ type: "home" })
    setup.local.agent.set("build")
    expect(setup.local.model.selection()).toEqual({ ...first, variant: "low" })
    expect(await Bun.file(path.join(tmp.path, "model.json")).json()).toEqual(input.preferences)
  }
  expect(writes).toEqual([
    { sessionID: "ses_first", agentID: "plan", model: { providerID: "provider", id: "first", variant: "high" } },
    { sessionID: "ses_first", agentID: "plan", model: { providerID: "provider", id: "second", variant: "high" } },
  ])
  await using restarted = await renderLocal({ ...input, sessions: [...stored.values()], fetch })
  await restarted.data.session.sync("ses_first")
  restarted.route.navigate({ type: "session", sessionID: "ses_first" })
  restarted.local.agent.set("plan")
  expect(restarted.local.model.selection()).toEqual({ providerID: "provider", modelID: "second", variant: "high" })
  await restarted.data.session.sync("ses_second")
  restarted.route.navigate({ type: "session", sessionID: "ses_second" })
  expect(restarted.local.model.selection()).toEqual({ providerID: "provider", modelID: "first", variant: "low" })
})

test("pending Session selection writes fail the prompt admission gate", async () => {
  await using setup = await renderLocal({
    models: [model("first"), model("second")],
    agents: [agent("build")],
    sessions: [selectedSession("ses_write_failure", {
      build: { model: { providerID: "provider", id: "second" } },
    })],
    fetch: (url) => url.pathname.includes("/api/experimental/session/")
      ? Promise.reject(new Error("selection store unavailable"))
      : undefined,
  })
  await setup.data.session.sync("ses_write_failure")
  setup.route.navigate({ type: "session", sessionID: "ses_write_failure" })
  setup.local.model.set({ providerID: "provider", modelID: "first" })
  await expect(setup.local.model.waitForSessionSelectionWrites("ses_write_failure")).rejects.toThrow("selection store unavailable")
  expect(setup.local.model.selection()?.modelID).toBe("first")
})

test("home choices are global by agent ID across project locations", async () => {
  const selected = { providerID: "provider", modelID: "second" }
  await using setup = await renderLocal({
    models: [model("first"), model("second", ["high"])],
    agents: [agent("build"), agent("plan")],
    preferences: { agents: { build: selected }, variant: { "build/provider/second": "high" } },
  })
  const other = { directory: path.join(setup.state, "other-project") }
  await setup.data.location.sync(other)
  setup.location.set(other)
  expect(setup.location.current?.directory).toBe(other.directory)
  expect(setup.local.model.selection()).toEqual({ ...selected, variant: "high" })
  setup.local.agent.set("plan")
  expect(setup.local.model.current()?.modelID).toBe("first")
  setup.local.model.set({ ...selected })
  setup.local.model.variant.set(undefined)
  setup.location.set({ directory })
  expect(setup.local.model.selection()).toEqual({ ...selected, variant: undefined })
  setup.local.agent.set("build")
  expect(setup.local.model.selection()).toEqual({ ...selected, variant: "high" })
  await waitForModel(async () => {
    const saved = await createModelPreferenceRepository(path.join(setup.state, "model.json")).load()
    return saved.agents?.plan?.modelID === "second" && saved.variant["plan/provider/second"] === "default"
  })
})

test.each([undefined, "provider/missing-cli"])(
  "a validated home override survives provider flaps (CLI=%s)",
  async (cliModel) => {
    const catalog = { models: [model("first"), model("second", ["high"])] }
    const selected = { providerID: "provider", modelID: "second", variant: "high" }
    await using setup = await renderLocal({
      args: { model: cliModel },
      preferences: {
        agents: { build: { providerID: "provider", modelID: "second" } },
        variant: { "build/provider/second": "high" },
      },
      fetch: (url) => {
        if (url.pathname === "/api/model") return json({ location: { directory }, data: catalog.models })
      },
    })
    expect(setup.local.model.selection()).toEqual(selected)
    for (const models of [[model("first")], [], [model("first"), model("second", ["high"])]]) {
      catalog.models = models
      setup.events.emit({
        id: `evt_${crypto.randomUUID()}`,
        created: 1,
        type: "model.updated",
        location: { directory },
        data: {},
      })
      await waitForModel(() => setup.data.location.model.list()?.length === models.length)
      expect(setup.local.model.selection()).toEqual(selected)
      expect(setup.local.model.available()).toBe(models.some((item) => item.id === "second"))
    }
  },
)

test("an unvalidated missing persisted model falls back without overwriting the saved choice", async () => {
  await using setup = await renderLocal({
    models: [model("first"), model("second")],
    preferences: {
      agents: { build: { providerID: "provider", modelID: "missing" } },
      recent: [{ providerID: "provider", modelID: "second" }],
    },
  })
  expect(setup.local.model.current()?.modelID).toBe("first")
  expect(setup.local.model.available()).toBe(true)
  expect((await Bun.file(path.join(setup.state, "model.json")).json()).agents.build.modelID).toBe("missing")
})

test("old per-model variants remain a read fallback until each agent chooses its own variant", async () => {
  const selected = { providerID: "provider", modelID: "second" }
  await using setup = await renderLocal({
    models: [model("first"), model("second", ["low", "high"])],
    agents: [
      agent("build", { providerID: "provider", id: "second", variant: "low" }),
      agent("plan", { providerID: "provider", id: "second", variant: "low" }),
    ],
    preferences: { variant: { "provider/second": "high" } },
  })
  expect(setup.local.model.selection()).toEqual({ ...selected, variant: "high" })
  setup.local.model.variant.set(undefined)
  expect(setup.local.model.selection()).toEqual({ ...selected, variant: undefined })
  setup.local.agent.set("plan")
  expect(setup.local.model.selection()).toEqual({ ...selected, variant: "high" })
  setup.local.model.variant.set("low")
  setup.local.agent.set("build")
  expect(setup.local.model.selection()).toEqual({ ...selected, variant: undefined })
  await waitForModel(async () => {
    const saved = await createModelPreferenceRepository(path.join(setup.state, "model.json")).load()
    return saved.variant["plan/provider/second"] === "low"
  })
  expect((await Bun.file(path.join(setup.state, "model.json")).json()).variant).toEqual({
    "provider/second": "high",
    "build/provider/second": "default",
    "plan/provider/second": "low",
  })
})

test.each([false, true])(
  "watcher removes stale agent overrides when the map is replaced (omitted=%s)",
  async (omitted) => {
    const first = { providerID: "provider", modelID: "first" }
    const second = { providerID: "provider", modelID: "second" }
    await using setup = await renderLocal({
      models: [model("first"), model("second", ["high"])],
      preferences: { agents: { build: second }, variant: { "build/provider/second": "high" } },
    })
    expect(setup.local.model.selection()).toEqual({ ...second, variant: "high" })
    await writeJsonAtomic(path.join(setup.state, "model.json"), {
      ...(omitted ? {} : { agents: {} }),
      recent: [second],
      favorite: [first],
      variant: { "build/provider/second": "high" },
    })
    await waitForModel(
      () => setup.local.model.current()?.modelID === "first" && setup.local.model.favorite().length === 1,
    )
    expect(setup.local.model.selection()).toEqual({ ...first, variant: undefined })
    const repository = createModelPreferenceRepository(path.join(setup.state, "model.json"))
    await repository.saveAgent("build", second)
    await waitForModel(() => setup.local.model.current()?.modelID === "second")
    expect(setup.local.model.selection()).toEqual({ ...second, variant: "high" })
  },
)

test("a manual agent switch supersedes the CLI agent after its commit", async () => {
  await using setup = await renderLocal({
    args: { agent: "build" },
    agents: [agent("build"), agent("plan")],
    sessions: [session("ses_first", { providerID: "provider", id: "first" })],
    fetch: selectionMessage,
  })
  await setup.data.session.sync("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  setup.local.agent.set("plan")
  await publishSelection(setup, "plan", "first")
  expect(setup.local.agent.current()?.id).toBe("plan")
  setup.route.navigate({ type: "home" })
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  expect(setup.local.agent.current()?.id).toBe("plan")
})

test("a session switched to a hidden agent reports it as current without listing it", async () => {
  await using setup = await renderLocal({
    agents: [agent("build"), agent("plan"), { ...agent("helper"), hidden: true }],
    sessions: [session("ses_first", { providerID: "provider", id: "first" }, "helper")],
  })
  await setup.data.session.sync("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  expect(setup.local.agent.current()?.id).toBe("helper")
  expect(setup.local.agent.list().map((item) => item.id)).toEqual(["build", "plan"])
  setup.local.agent.move(1)
  expect(setup.local.agent.current()?.id).toBe("build")
})

test("a late inactive-agent acknowledgment preserves its choice after the active agent commits", async () => {
  await using setup = await renderLocal({
    models: [model("first"), model("second"), model("third")],
    agents: [agent("build"), agent("plan", { providerID: "provider", id: "second" })],
    sessions: [session("ses_first", { providerID: "provider", id: "first" })],
    fetch: selectionMessage,
  })
  await setup.data.session.sync("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  setup.local.agent.set("plan")
  setup.local.model.set({ providerID: "provider", modelID: "third" })
  setup.local.model.trackSessionCommit("ses_first", { providerID: "provider", id: "third" }, "plan")
  setup.local.agent.set("build")
  await publishSelection(setup, "plan", "third")
  setup.local.model.trackSessionCommit("ses_first", { providerID: "provider", id: "first" }, "build")
  await publishSelection(setup, "build", "first")
  setup.local.agent.set("plan")
  expect(setup.local.model.current()?.modelID).toBe("third")
})

test("same-model agent switches clear drafts without a model acknowledgment", async () => {
  await using setup = await renderLocal({
    models: [model("first"), model("second")],
    agents: [agent("build"), agent("plan")],
    sessions: [session("ses_first", { providerID: "provider", id: "first" })],
    fetch: selectionMessage,
  })
  await setup.data.session.sync("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  setup.local.agent.set("plan")
  setup.local.model.trackSessionCommit("ses_first", { providerID: "provider", id: "first" }, "plan")
  await publishSelection(setup, "plan", "first", false)
  await publishSelection(setup, "plan", "second")
  expect(setup.local.model.current()?.modelID).toBe("second")
})

async function publishSelection(
  setup: Awaited<ReturnType<typeof renderLocal>>,
  agent: string,
  modelID: string,
  changed = true,
) {
  setup.events.emit({
    id: `evt_${crypto.randomUUID()}`,
    type: "session.agent.selected",
    created: 1,
    durable: { aggregateID: "ses_first", seq: 1, version: 1 },
    data: { sessionID: "ses_first", agent },
  })
  if (changed)
    setup.events.emit({
      id: `evt_${crypto.randomUUID()}_${modelID}`,
      type: "session.model.selected",
      created: 2,
      durable: { aggregateID: "ses_first", seq: 2, version: 1 },
      data: { sessionID: "ses_first", model: { providerID: "provider", id: modelID } },
    })
  await waitForModel(() => {
    const session = setup.data.session.get("ses_first")
    return session?.agent === agent && session.model?.id === modelID
  })
}

function selectionMessage(url: URL) {
  if (!url.pathname.includes("/message/")) return
  const id = url.pathname.split("/").at(-1)!
  return json({
    data: {
      id,
      type: "model-switched",
      model: { providerID: "provider", id: id.split("_").at(-1) },
      time: { created: 2 },
    },
  })
}
