import { describe, expect } from "bun:test"
import { Effect, Schema } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Database } from "@opencode/core/database/database"
import { Bus } from "@opencode/core/bus"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionStore } from "@opencode/core/session/store"
import { SessionTransfer } from "@opencode/core/session/transfer"
import { Project } from "@opencode/core/project"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { AbsolutePath } from "@opencode/core/schema"
import { Agent } from "@opencode/core/agent"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { globalProjectNode } from "./lib/project"
import { promptLocationNode } from "./fixture/prompt-location"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionInbox.node,
      SessionStore.node,
      Session.node,
      SessionTransfer.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      Project.node.replace(globalProjectNode),
      LocationServiceMap.node.replace(promptLocationNode),
      SessionExecution.node.replace(SessionExecution.noopLayer),
    ],
  ),
)

const location = Location.Ref.make({ directory: AbsolutePath.make("/project") })
const ref = (id: string, variant?: string) =>
  Model.Ref.make({
    id: Model.ID.make(id),
    providerID: Provider.ID.make("test"),
    variant: variant ? Model.VariantID.make(variant) : undefined,
  })

describe("Session agent models", () => {
  it.effect("projects independent selections, variants, and resets without changing the active model or transcript", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const store = yield* SessionStore.Service
      const bus = yield* Bus.Service
      const activeModel = ref("active", "medium")
      const planModel = ref("plan", "high")
      const buildModel = ref("build", "fast")
      const otherModel = ref("other", "low")
      const first = yield* sessions.create({ location, agent: Agent.defaultID, model: activeModel })
      const second = yield* sessions.create({ location, agent: Agent.defaultID, model: activeModel })

      yield* bus.publish(SessionEvent.AgentModelSelected, {
        sessionID: first.id,
        agent: Agent.ID.make("plan"),
        model: planModel,
        pinned: true,
      })
      yield* bus.publish(SessionEvent.AgentModelSelected, {
        sessionID: first.id,
        agent: Agent.defaultID,
        model: buildModel,
      })
      yield* bus.publish(SessionEvent.AgentModelSelected, {
        sessionID: second.id,
        agent: Agent.ID.make("plan"),
        model: otherModel,
      })

      const persisted = yield* store.get(first.id)
      expect(persisted).toMatchObject({
        agent: Agent.defaultID,
        model: activeModel,
        experimental: {
          agentModels: {
            plan: { model: planModel, pinned: true },
            build: { model: buildModel },
          },
        },
      })
      expect(yield* sessions.messages({ sessionID: first.id })).toEqual([])
      expect((yield* sessions.get(second.id)).experimental?.agentModels).toEqual({ plan: { model: otherModel } })

      yield* bus.publish(SessionEvent.AgentModelSelected, {
        sessionID: first.id,
        agent: Agent.ID.make("plan"),
        model: null,
      })

      expect((yield* store.get(first.id))?.experimental?.agentModels).toEqual({ build: { model: buildModel } })
      expect((yield* sessions.get(second.id)).experimental?.agentModels).toEqual({ plan: { model: otherModel } })
    }),
  )

  it.effect("preserves selections through child creation, fork, transfer, and legacy transfer decoding", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const transfer = yield* SessionTransfer.Service
      const bus = yield* Bus.Service
      const { db } = yield* Database.Service
      const selections = {
        plan: { model: ref("plan", "high"), pinned: true },
        build: { model: ref("build", "fast") },
      }
      const parent = yield* sessions.create({ location, experimental: { agentModels: selections } })
      expect((yield* sessions.create({ parentID: parent.id })).experimental?.agentModels).toEqual(selections)

      const prompt = yield* sessions.prompt({ sessionID: parent.id, text: "Fork boundary", resume: false })
      yield* SessionInbox.promote(db, bus, parent.id, "steer")
      const forked = yield* sessions.fork({ sessionID: parent.id, before: prompt.id })
      expect(forked.experimental?.agentModels).toEqual(selections)

      const exported = yield* transfer.export({ sessionID: forked.id })
      const imported = yield* transfer.import({
        data: { ...exported, info: { ...exported.info, id: Session.ID.create() } },
        location,
      })
      expect(imported.experimental?.agentModels).toEqual(selections)

      const legacyInfo = { ...exported.info }
      delete legacyInfo.experimental
      const legacy = Schema.decodeUnknownSync(SessionTransfer.Data)(
        Schema.encodeSync(SessionTransfer.Data)({
          ...exported,
          info: { ...legacyInfo, id: Session.ID.create() },
        }),
      )
      expect(
        (yield* transfer.import({ data: legacy, location })).experimental?.agentModels,
      ).toBeUndefined()
    }),
  )
})
