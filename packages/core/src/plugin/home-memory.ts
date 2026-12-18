export * as HomeMemoryPlugin from "./home-memory.js"

import { define, type Context } from "@opencode/plugin/effect/plugin"
import { AbsolutePath } from "@opencode/schema/schema"
import { SessionID } from "@opencode/schema/session-id"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Cause, Clock, DateTime, Effect, Option, Schema, Semaphore } from "effect"
import { readFile, realpath, stat } from "node:fs/promises"
import { Config } from "../config.js"
import path from "path"
import { Environment } from "../environment/index.js"
import { Flag } from "../flag.js"
import { Reference } from "../reference.js"
import { HomeGroups } from "./home-groups.js"

const STATE = "state/global"
const DAY = 24 * 60 * 60 * 1000
const MESSAGE_LIMIT = 4_000
const MESSAGE_HEAD_LIMIT = 1_500
const MESSAGE_TAIL_LIMIT = 2_500
const SESSION_LIMIT = 40_000
const TOTAL_LIMIT = 200_000
export const MAINTENANCE_METADATA_KEY = "homeMemoryMaintenance"

const State = Schema.Struct({
  session: Schema.optional(SessionID),
  pending: Schema.optional(SessionID),
  last: Schema.Finite,
})
const decodeState = Schema.decodeUnknownOption(State)

// Serializes maintenance across concurrently active locations sharing one personal workspace. Plugin setup
// must not take this lock: a tick holding it prompts the home location, whose activation would wait on it.
const locks = new Map<string, Semaphore.Semaphore>()
const lockFor = (directory: string) => {
  const current = locks.get(directory)
  if (current) return current
  const created = Semaphore.makeUnsafe(1)
  locks.set(directory, created)
  return created
}

const description = (directory: string, skills: string) =>
  [
    "Your personal workspace for helping this user across all projects and sessions. It persists between conversations and nothing in it is loaded automatically, so look here before asking the user something they may have told you before, and before redoing work.",
    `- ${path.join(directory, "memory")}: what you know about the user and want to remember: preferences, people, accounts, decisions, corrections they gave you. Notes that only apply to one project go in a folder per project, ${path.join(directory, "memory", "projects", "<name>")}, named after the project. Rules every contributor should follow belong in the project's own AGENTS.md instead.`,
    `- ${path.join(directory, "docs")}: documents you write or manage for the user.`,
    `- ${path.join(directory, "scripts")}: reusable scripts you build for recurring tasks.`,
    `- ${skills}: skills you write for the user's recurring workflows, one per ${path.join(skills, "<name>", "SKILL.md")} in the standard SKILL.md format. They load automatically as available skills across sessions.`,
    "Read, write, reorganize and delete anything in it whenever it helps. Keep files small and well named so grep finds them. Don't use it for throwaway scratch work.",
  ].join("\n")

type AllowedSkill = { readonly name: string; readonly path: string }

const attempt = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => cause }).pipe(Effect.orElseSucceed(() => undefined))

const parseSkillList = (text: string | undefined) => {
  if (!text) return []
  const body = text.replace(/\r?\n$/, "")
  if (!body) return []
  const names = body.split(/\r?\n/)
  if (!names.every((name) => /^[a-z0-9][a-z0-9-]*$/.test(name))) return []
  return [...new Set(names)]
}

const allowedSkills = (personal: string, roots: readonly string[]) =>
  Effect.gen(function* () {
    const names = parseSkillList(yield* attempt(() => readFile(path.join(personal, "sleep-skills.txt"), "utf8")))
    if (names.length === 0) return []
    const resolvedRoots: string[] = []
    for (const root of roots) {
      const resolved = yield* attempt(() => realpath(root))
      if (resolved) resolvedRoots.push(resolved)
    }
    if (resolvedRoots.length === 0) return []
    const resolved = yield* Effect.forEach(
      names,
      (name) =>
        Effect.gen(function* () {
          for (const root of resolvedRoots) {
            const file = path.join(root, name, "SKILL.md")
            const real = yield* attempt(() => realpath(file))
            if (!real || !FSUtil.contains(root, real)) continue
            const info = yield* attempt(() => stat(real))
            if (!info?.isFile()) continue
            return { name, path: real }
          }
          return undefined
        }),
      { concurrency: "unbounded" },
    )
    return resolved.filter((item): item is AllowedSkill => item !== undefined)
  })

const workspaceContext = (profile?: string, stateKey?: string, policyDir?: string) =>
  Effect.gen(function* () {
    const id = profile?.trim()
    if (id && !/^[a-z0-9][a-z0-9-]*$/.test(id)) {
      return yield* Effect.fail(new Error(`invalid home memory profile: ${id}`))
    }
    const directory = policyDir?.trim()
    if (id && !directory) return yield* Effect.fail(new Error("home memory profile has no policy directory"))
    if (directory) {
      const info = yield* Effect.tryPromise({
        try: () => stat(directory),
        catch: (cause) => new Error(`home memory policy directory is not accessible: ${directory}`, { cause }),
      })
      if (!info.isDirectory()) {
        return yield* Effect.fail(new Error(`home memory policy path is not a directory: ${directory}`))
      }
    }
    return { stateKey: stateKey?.trim() || (id ? `state/profile/${id}` : STATE), policyDir: directory }
  })

const loadMaintenanceInput = (
  home: AbsolutePath,
  skills: string,
  policyDir?: string,
  skillRoots?: readonly string[],
) =>
  Effect.gen(function* () {
    const personal = policyDir || path.join(home, "projects", "arcadia", "junk", "moonug", "personal")
    const raw = yield* attempt(() => readFile(path.join(personal, "sleep.md"), "utf8"))
    const policy = raw?.trim()
    if (!policy) return { policy: undefined, allowed: [] as AllowedSkill[] }
    const allowed = yield* allowedSkills(personal, skillRoots ?? [skills])
    return { policy, allowed }
  })

const policyPrompt = (
  directory: string,
  skills: string,
  policy: string,
  allowed: readonly AllowedSkill[],
  transcripts: string,
) => `${policy}

Workspace: ${directory}
Skills directory: ${skills}
Allowed personal skills:
${
  allowed.length === 0
    ? "- none"
    : allowed.map((skill) => `- ${skill.name}: ${skill.path}`).join("\n")
}

<conversations>
${transcripts}
</conversations>`

const fallbackPrompt = (directory: string, skills: string, transcripts: string) =>
  `Daily maintenance of your personal workspace. Nobody is watching; don't ask questions.

Your personal workspace is ${directory}, with memory/ (including memory/projects/<name>/ for notes that only apply to one project), docs/ and scripts/ folders. The local skills directory is ${skills}; do not edit it in this fallback mode. Below are the conversations the user had since the last run (user and assistant text only, long messages cut).

1. Pick up facts and explicit corrections worth remembering that are not saved yet: preferences, decisions and corrections, and facts about the people and things in their life. Put details that only apply to one project in memory/projects/<name>/, a folder named after the project; each conversation's directory tells you which project it came from. Skip one-off details and anything already saved.
2. Update what changed and delete what is clearly stale or wrong. Do not add uncertain guesses, task logs, temporary statuses or repeated summaries.
3. Write only memory notes; do not create or edit skills, proposals, AGENTS.md, conventions or unrelated files. Do not run workflow commands, send messages, commit or push.

Finish with a short Russian summary of what you added, changed and removed, or 'Без изменений'.

<conversations>
${transcripts}
</conversations>`

export const Plugin = define({
  id: "opencode.home-memory",
  effect: Effect.fn("HomeMemoryPlugin")(function* (ctx) {
    if (!(yield* Flag.enabled("home_memory"))) return
    const environment = yield* Effect.serviceOption(Environment.Service)
    if (Option.isSome(environment) && !environment.value.local) return
    const global = yield* Global.Service
    const fs = yield* FSUtil.Service
    const config = yield* Config.Service
    const registry = yield* Effect.sync(() =>
      HomeGroups.loadHomeRegistry({ home: global.home, data: global.data, config: global.config }),
    )
    const workspace = HomeGroups.resolveWorkspace(registry, ctx.location.directory)
    const directory = workspace.directory
    const skills = workspace.skills
    yield* Effect.forEach(
      [
        path.join(directory, "memory"),
        path.join(directory, "memory", "projects"),
        path.join(directory, "docs"),
        path.join(directory, "scripts"),
        skills,
      ],
      (target) => fs.ensureDir(target),
      { discard: true },
    ).pipe(Effect.catchCause((cause) => Effect.logWarning("failed to prepare files workspace folders", { cause })))

    yield* ctx.reference.transform((editor) => {
      editor.add(
        "files",
        Reference.LocalSource.make({
          type: "local",
          path: AbsolutePath.make(directory),
          description: description(directory, skills),
        }),
      )
    })

    // Locations unload when idle, so this runs at most daily while any local location is active.
    const tick = runMaintenance({
      storage: ctx.storage,
      session: ctx.session,
      directory,
      skills,
      skillRoots: workspace.skillRoots,
      home: AbsolutePath.make(global.home),
      stateKey: workspace.key,
      sessionLocation: directory,
      policyDir: workspace.policyDir,
      matches: (sessionDirectory) => HomeGroups.resolveWorkspace(registry, sessionDirectory).key === workspace.key,
      lock: lockFor(workspace.key),
      config,
    }).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        (cause) => Effect.logWarning("memory maintenance failed", { cause }),
      ),
    )

    yield* tick.pipe(Effect.andThen(Effect.sleep("1 hour")), Effect.forever, Effect.forkScoped)
  }),
})

function transcript(
  id: string,
  title: string,
  directory: string,
  updated: string,
  messages: readonly SessionMessage.Info[],
) {
  const lines = messages.flatMap((message) => {
    if (message.type === "user") return [`user: ${cut(message.text)}`]
    if (message.type !== "assistant") return []
    const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
    return text.length === 0 ? [] : [`assistant: ${cut(text)}`]
  })
  if (!lines.some((line) => line.startsWith("user: "))) return ""
  const body = lines.join("\n")
  return `<conversation id="${id}" title="${title.replaceAll('"', "'")}" directory="${directory.replaceAll('"', "'")}" updated="${updated}">\n${body.length > SESSION_LIMIT ? body.slice(-SESSION_LIMIT) : body}\n</conversation>`
}

export type MaintenanceStorage = Pick<Context["storage"], "get" | "set">
export type MaintenanceSession = Pick<
  Context["session"],
  "list" | "context" | "get" | "create" | "update" | "switchModel" | "prompt"
>

export function runMaintenance(deps: {
  readonly storage: MaintenanceStorage
  readonly session: MaintenanceSession
  readonly directory: string
  readonly skills: string
  readonly skillRoots?: readonly string[]
  readonly home: AbsolutePath
  readonly stateKey?: string
  readonly profile?: string
  readonly policyDir?: string
  readonly sessionLocation?: string
  readonly matches?: (directory: string) => boolean
  readonly lock?: Semaphore.Semaphore
  readonly config?: Config.Interface
}) {
  const prepareMaintenanceSession = Effect.fnUntraced(function* (pending: SessionID | undefined) {
    if (pending) {
      const found = yield* deps.session.get({ sessionID: pending }).pipe(Effect.option)
      if (Option.isSome(found)) {
        if (!found.value.time.archived) yield* deps.session.update({ sessionID: pending, archived: true })
        return found.value.id
      }
    }
    const created = yield* deps.session.create({
      title: "Memory maintenance",
      location: { directory: AbsolutePath.make(deps.sessionLocation ?? deps.directory) },
      metadata: { [MAINTENANCE_METADATA_KEY]: true },
    })
    yield* deps.session.update({ sessionID: created.id, archived: true })
    return created.id
  })

  const collect = Effect.fnUntraced(function* (since: number, exclude: SessionID | undefined) {
    const recent: Array<{
      readonly id: SessionID
      readonly title?: string
      readonly location: { readonly directory: string }
      readonly time: { readonly updated: ReturnType<typeof DateTime.makeUnsafe> }
      readonly metadata?: Readonly<Record<string, unknown>>
    }> = []
    let cursor: Session.ListCursor | undefined
    let done = false
    for (let pageIndex = 0; pageIndex < 200 && !done; pageIndex++) {
      const page = yield* deps.session.list({
        parentID: null,
        order: "desc",
        limit: 100,
        ...(cursor === undefined ? {} : { cursor }),
      })
      for (const session of page.data) {
        if (DateTime.toEpochMillis(session.time.updated) <= since) {
          done = true
          break
        }
        if (session.id === exclude || isMaintenanceSession(session.metadata)) continue
        if (deps.matches && !deps.matches(session.location.directory)) continue
        recent.push(session)
      }
      const next = page.cursor?.next
      if (!next || page.data.length === 0) break
      cursor = next
    }
    const sections = yield* Effect.forEach(recent, (session) =>
      deps.session.context({ sessionID: session.id }).pipe(
        Effect.map((messages) =>
          transcript(
            session.id,
            session.title ?? session.id,
            session.location.directory,
            DateTime.formatIso(session.time.updated),
            messages,
          ),
        ),
        Effect.orElseSucceed(() => ""),
      ),
    )
    return sections
      .filter((section) => section.length > 0)
      .reduce((all, section) => (all.length + section.length > TOTAL_LIMIT ? all : `${all}${section}\n\n`), "")
      .trim()
  })

  const body = Effect.gen(function* () {
    const context = yield* workspaceContext(deps.profile, deps.stateKey, deps.policyDir)
    const key = context.stateKey
    const now = yield* Clock.currentTimeMillis
    const state = decodeState(yield* deps.storage.get(key)).pipe(Option.getOrUndefined)
    // The first run only marks where to start, since there's nothing to maintain yet.
    if (!state) return yield* deps.storage.set(key, { last: now })
    if (now - state.last < DAY) return
    const transcripts = yield* collect(state.last, state.session)
    if (transcripts.length === 0) return yield* deps.storage.set(key, { ...state, last: now })
    const input = yield* loadMaintenanceInput(deps.home, deps.skills, context.policyDir, deps.skillRoots)
    const session = yield* prepareMaintenanceSession(state.pending)
    // Remember an unprompted session without advancing `last` so repeated prompt failures don't orphan sessions.
    if (state.pending !== session) {
      yield* deps.storage.set(key, { ...state, pending: session })
    }
    if (deps.config) {
      const selected = Config.latest(yield* deps.config.entries(), "home_memory")
      if (selected)
        yield* deps.session
          .switchModel({
            sessionID: session,
            model: {
              providerID: selected.providerID,
              id: selected.model,
              ...(selected.variant ? { variant: selected.variant } : {}),
            },
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("home_memory model is not usable; using the default model", { cause }),
            ),
          )
    }
    const skillLabel = deps.skillRoots && deps.skillRoots.length > 0 ? deps.skillRoots.join(", ") : deps.skills
    const text = input.policy
      ? policyPrompt(deps.directory, skillLabel, input.policy, input.allowed, transcripts)
      : fallbackPrompt(deps.directory, deps.skills, transcripts)
    yield* deps.session.prompt({
      sessionID: session,
      text,
      delivery: "queue",
    })
    // Commit the watermark and clear pending only after the prompt is accepted.
    yield* deps.storage.set(key, { session, last: now })
  })

  return deps.lock ? deps.lock.withPermit(body) : body
}

export function isMaintenanceSession(metadata: Readonly<Record<string, unknown>> | undefined): boolean {
  return metadata?.[MAINTENANCE_METADATA_KEY] === true
}

export function cut(text: string) {
  if (text.length <= MESSAGE_LIMIT) return text
  return `${text.slice(0, MESSAGE_HEAD_LIMIT)}\n[cut]\n${text.slice(-MESSAGE_TAIL_LIMIT)}`
}
