export * as SessionExperimental from "./session-experimental.js"

import { Schema } from "effect"
import { Model } from "./model.js"
import { optional } from "./schema.js"

export interface AgentModelSelection extends Schema.Schema.Type<typeof AgentModelSelection> {}
export const AgentModelSelection = Schema.Struct({
  model: Model.Ref,
  pinned: Schema.Boolean.pipe(optional),
}).annotate({ identifier: "Session.AgentModelSelection" })

export const AgentModels = Schema.Record(Schema.String, AgentModelSelection).annotate({
  identifier: "Session.AgentModels",
})
export type AgentModels = Schema.Schema.Type<typeof AgentModels>

export interface Experimental extends Schema.Schema.Type<typeof Experimental> {}
export const Experimental = Schema.Struct({
  agentModels: AgentModels.pipe(optional),
}).annotate({ identifier: "Session.Experimental" })
