import { expect } from "bun:test"
import { Session } from "@opencode/schema/session"
import { Agent } from "@opencode/core/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Effect, Layer, Schema } from "effect"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const SessionResponse = Schema.Struct({ data: Schema.toEncoded(Session.Info) })

it.live("selects and resets a per-agent model over the experimental HTTP endpoint", () =>
  Effect.gen(function* () {
    const agent = Agent.Info.default(Agent.ID.make("build"))
    const handler = yield* ServerFetch.make(
      {
        app: { version: "test" },
        database: { path: ":memory:" },
        fs: { filewatcher: false },
        models: { fetch: false },
      },
      {
        overrides: [
          Agent.node.replace(
            Layer.mock(Agent.Service, { get: (id) => Effect.succeed(id === agent.id ? agent : undefined) }),
          ),
        ],
      },
    )
    const request = (path: string, method: string, body?: unknown) =>
      Effect.promise(async () =>
        handler(
          new Request(`http://opencode.local${path}`, {
            method,
            headers: { "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
        ),
      )
    const created = yield* request("/api/session", "POST", {
      agent: Agent.ID.make("build"),
      model: Model.Ref.make({ id: Model.ID.make("active"), providerID: Provider.ID.make("test") }),
    })
    expect(created.status).toBe(200)
    const session = Schema.decodeUnknownSync(SessionResponse)(yield* Effect.promise(() => created.json())).data
    const selection = Model.Ref.make({
      id: Model.ID.make("selected"),
      providerID: Provider.ID.make("test"),
      variant: Model.VariantID.make("high"),
    })
    const path = `/api/experimental/session/${session.id}/agent/build/model`

    const saved = yield* request(path, "POST", { model: selection, pinned: true })
    expect({
      status: saved.status,
      body: saved.status === 204 ? undefined : yield* Effect.promise(() => saved.json()),
    }).toEqual({ status: 204, body: undefined })
    const selected = yield* request(`/api/session/${session.id}`, "GET")
    expect(Schema.decodeUnknownSync(SessionResponse)(yield* Effect.promise(() => selected.json())).data).toMatchObject({
      agent: "build",
      model: { id: "active", providerID: "test" },
      experimental: { agentModels: { build: { model: selection, pinned: true } } },
    })

    const reset = yield* request(path, "POST", { model: null })
    expect(reset.status).toBe(204)
    const current = yield* request(`/api/session/${session.id}`, "GET")
    expect(
      Schema.decodeUnknownSync(SessionResponse)(yield* Effect.promise(() => current.json())).data.experimental,
    ).toEqual({ agentModels: {} })
  }).pipe(Effect.scoped),
)
