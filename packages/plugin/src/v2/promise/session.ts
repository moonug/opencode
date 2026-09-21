import type { SessionApi } from "@opencode-ai/client/promise/api"
import type { Message, SystemPart } from "@opencode-ai/ai"
import type { Agent } from "@opencode-ai/schema/agent"
import type { Model } from "@opencode-ai/schema/model"
import type { Session } from "@opencode-ai/schema/session"
import type { SessionMessage } from "@opencode-ai/schema/session-message"
import type { JsonSchema } from "effect"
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
  readonly sessionID: string
}

export interface SessionModelInput {
  readonly id: string
  readonly providerID: string
  readonly variant?: string
}

export type SessionDomain = Pick<
  SessionApi,
  "create" | "get" | "prompt" | "generate" | "command" | "synthetic" | "interrupt" | "instructions"
> & {
  readonly messages: (input: SessionMessagesInput) => Promise<ReadonlyArray<SessionMessage.Info>>
  readonly switchAgent: (input: { readonly sessionID: string; readonly agent: string }) => Promise<void>
  readonly switchModel: (input: { readonly sessionID: string; readonly model: SessionModelInput }) => Promise<void>
  readonly hook: Hooks<SessionHooks>
}
