import type { SessionApi } from "@opencode-ai/client/effect/api"
import type { Message, SystemPart } from "@opencode-ai/ai"
import type { Agent } from "@opencode-ai/schema/agent"
import type { Model } from "@opencode-ai/schema/model"
import type { Session } from "@opencode-ai/schema/session"
import type { SessionMessage } from "@opencode-ai/schema/session-message"
import type { Effect, JsonSchema } from "effect"
import type { Hooks } from "./registration.js"

export type SessionRequestKind = "primary" | "compaction" | "title" | "generate"

export interface SessionContext {
  readonly sessionID: Session.ID
  readonly agent: Agent.ID
  readonly model: Model.Ref
  system: Array<SystemPart>
  messages: Array<Message>
  tools: Record<string, { description: string; input: JsonSchema.JsonSchema }>
}

export interface SessionModelRequest {
  readonly sessionID: Session.ID
  readonly agent: Agent.ID
  readonly model: Model.Ref
  readonly kind: SessionRequestKind
  system: Array<SystemPart>
  messages: Array<Message>
  headers: Record<string, string>
}

export interface SessionTextComplete {
  readonly sessionID: Session.ID
  readonly agent: Agent.ID
  readonly model: Model.Ref
  readonly kind: SessionRequestKind
  text: string
}

export interface SessionHooks {
  readonly context: SessionContext
  readonly "model.request": SessionModelRequest
  readonly "text.complete": SessionTextComplete
}

export interface SessionMessagesInput {
  readonly sessionID: Session.ID
}

export type SessionDomain = Pick<
  SessionApi<unknown>,
  "create" | "get" | "prompt" | "generate" | "command" | "synthetic" | "interrupt" | "instructions"
> & {
  readonly messages: (input: SessionMessagesInput) => Effect.Effect<ReadonlyArray<SessionMessage.Info>, unknown>
  readonly switchAgent: (input: { readonly sessionID: Session.ID; readonly agent: Agent.ID }) => Effect.Effect<void, unknown>
  readonly switchModel: (input: { readonly sessionID: Session.ID; readonly model: Model.Ref }) => Effect.Effect<void, unknown>
  readonly hook: Hooks<SessionHooks>
}
