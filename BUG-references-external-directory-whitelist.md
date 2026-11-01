# Bug:  References don't enter the `external_directory` whitelist in the v2 AgentPlugin

## Symptom

References configured in `opencode.jsonc` with a `description` are advertised to agents
(via `<available_references>`), and the docs promise automatic access:

> OpenCode automatically allows reference directories through its external-directory
> permission boundary.

But every `read`/`grep`/`ls` into a reference directory still prompts the user for
`external_directory` approval. Reproduced with this config:

```jsonc
{
  "references": {
    "noc": { "path": "../../noc", "description": "all noc and nocdev projects" },
    "salt": { "path": "../../admins/salt-media/noc", "description": "salt related files" }
  }
}
```

Each read of `../../noc/...` and `../../admins/salt-media/noc/...` asks for permission.

## Expected behavior

Reference directories should be auto-allowed through the `external_directory` boundary,
matching the documented promise.

## Audit findings

The whitelist is built in two places — v1 and v2 — during the migration between the legacy
runtime and the V2 runtime. The two permission systems do not merge their rulesets.

### v1 — active for the current TUI and includes references

`packages/opencode/src/agent/agent.ts:102-116`

```ts
const referenceDirs = Object.keys(cfg.references ?? cfg.reference ?? {}).length
  ? yield* Effect.gen(function* () {
      yield* (yield* PluginV2.Service).wait(PluginV2.ID.make("core/config-reference"))
      return (yield* (yield* Reference.Service).list()).map((reference) => reference.path)
    }).pipe(Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(ctx.directory) }))))
  : []
const whitelistedDirs = [
  Truncate.GLOB,
  path.join(Global.Path.tmp, "*"),
  ...skillDirs.map((dir) => path.join(dir, "*")),
  ...referenceDirs.map((dir) => path.join(dir, "*")),   // <-- references allowed
]
```

### v2 — omits references

`packages/core/src/plugin/agent.ts:103-111`

```ts
const location = yield* Location.Service
const worktree = location.directory
const whitelistedDirs = [TRUNCATION_GLOB, path.join(Global.Path.tmp, "*")]   // <-- no references
const readonlyExternalDirectory: PermissionV2.Ruleset = [
  { action: "external_directory", resource: "*", effect: "ask" },
  ...whitelistedDirs.map((resource) => ({ action: "external_directory", resource, effect: "allow" })),
]
```

`AgentPlugin.Plugin` from this file is registered during boot
(`packages/core/src/plugin/internal.ts:111`). Its ruleset only has `TRUNCATION_GLOB` and
`tmp/*`; reference directories fall through to
`{ action: "external_directory", resource: "*", effect: "ask" }` when the V2 tool/session
runtime is used.

The current TUI/HTTP prompt path is different: `SessionPrompt.node` is wired by
`packages/opencode/src/server/routes/instance/httpapi/server.ts`, and its read/grep/glob tools
call `Permission.Service.ask` with `input.agent.permission` from the v1 `Agent.state`.
The existing v1 test for project references passes, and an exact regression test covering
object-form references in `opencode.jsonc` also passes. Therefore this document does not
reproduce a missing whitelist in the current TUI path; the original claim that v2 is the
runtime responsible for that report is not established.

Not a path-resolving issue: the config resolves to the correct absolute paths
(`packages/core/src/config/plugin/reference.ts:67-70`), and the target dirs are not symlinks.

## Fix

Bring v2 in line with v1 — resolve the reference dirs and merge them into the whitelist.
`packages/core/src/plugin/agent.ts` now reads `Reference.Service.list()` and adds each local or
materialized reference as `<absolute-path>/*`. No `PluginV2.Service.wait` is needed there:
`core/config-reference` is registered before `AgentPlugin` in `plugin/internal.ts`, and the
plugin context does not provide `PluginV2.Service`.

```ts
const location = yield* Location.Service
const reference = yield* Reference.Service
const referenceDirs = (yield* reference.list()).map((r) => r.path)
const whitelistedDirs = [
  TRUNCATION_GLOB,
  path.join(Global.Path.tmp, "*"),
  ...referenceDirs.map((dir) => path.join(dir, "*")),
]
```

The v1 path resolves references in the caller's Location context
(`Effect.provide(locations.get(...))`) and remains unchanged because its existing regression
coverage passes. A separate full runtime reproduction is still needed before attributing any
TUI prompt to a location mismatch or `--project`/CLI cwd difference.

## Tests

Added to `packages/core/test/agent.test.ts` (modeled on the existing
"does not ambiently opt built-in agents into bash" test at lines 102-130):

1. Provide a local source reference through `Reference.Service`.
2. Run `AgentPlugin.Plugin.effect`.
3. Assert the build agent's permissions include
   `{ action: "external_directory", resource: "<ref_dir>/*", effect: "allow" }`.

The v1 regression test also covers object-form references in `opencode.jsonc` and the runtime
`dirname/*` request pattern.

`cd packages/core && bun test test/agent.test.ts`
`cd packages/opencode && bun test test/agent/agent.test.ts`

## Open question

The v1 test now checks both a nested file path and the `dirname/*` pattern emitted by
`assertExternalDirectory`. A full read-path reproduction remains useful if the original TUI
symptom can be reproduced, but the current unit/integration coverage does not show a v1
whitelist failure.
