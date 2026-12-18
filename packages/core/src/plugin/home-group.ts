export * as HomeGroupPlugin from "./home-group.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { readFile } from "node:fs/promises"
import path from "path"
import { SkillFile } from "../config/plugin/skill-file.js"
import { SkillScan } from "../config/plugin/skill-scan.js"
import { InstructionDiscovery } from "../instruction-discovery.js"
import type { Info as SkillInfo } from "../skill.js"
import { HomeGroups } from "./home-groups.js"

const attempt = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => cause }).pipe(Effect.orElseSucceed(() => undefined))

const contains = (root: string, candidate: string) => candidate === root || candidate.startsWith(root + path.sep)

const scans = Effect.fnUntraced(function* (root: string) {
  const files = yield* SkillScan.scan(root)
  const skills = yield* Effect.forEach(
    files,
    (file) =>
      attempt(() => readFile(file, "utf8")).pipe(
        Effect.map((content) => {
          if (content === undefined) return undefined
          const parsed = SkillFile.parse(root, file, content)
          return parsed._tag === "Parsed" ? parsed.skill : undefined
        }),
      ),
    { concurrency: "unbounded" },
  )
  return skills.filter((skill): skill is SkillInfo => skill !== undefined)
})

const projectConfigRoots = (home: string, directories: readonly string[]) => {
  const homeReal = HomeGroups.realPathSafe(home)
  const roots: string[] = []
  for (const directory of directories) {
    const resolved = HomeGroups.realPathSafe(directory)
    if (resolved === homeReal || resolved === path.parse(resolved).root) continue
    roots.push(path.join(resolved, ".opencode"), path.join(resolved, ".claude"), path.join(resolved, ".agents"))
  }
  return roots
}

export const Plugin = define({
  id: "opencode.home-group",
  effect: Effect.fn("HomeGroupPlugin")(function* (ctx) {
    const global = yield* Global.Service
    const registry = yield* Effect.sync(() =>
      HomeGroups.loadHomeRegistry({ home: global.home, data: global.data, config: global.config }),
    )
    const workspace = HomeGroups.resolveWorkspace(registry, ctx.location.directory)

    const shared = yield* scans(registry.sharedSkills)
    const byGroup = new Map<string, SkillInfo[]>()
    for (const [group, record] of registry.groups) {
      byGroup.set(group, yield* scans(path.join(record.repo, "skills")))
    }
    const currentGroup = workspace.kind === "group" ? workspace.group : undefined
    const currentSkills = (currentGroup && byGroup.get(currentGroup)) || []
    const sharedIds = new Set(shared.map((skill) => skill.id))
    const currentIds = new Set(currentSkills.map((skill) => skill.id))
    const otherIds = new Set<string>()
    for (const [group, skills] of byGroup) {
      if (group === currentGroup) continue
      for (const skill of skills) otherIds.add(skill.id)
    }

    const legacyGlobal = HomeGroups.realPathSafe(path.join(global.config, "skills"))
    const compatRoots = [
      HomeGroups.realPathSafe(path.join(global.home, ".claude", "skills")),
      HomeGroups.realPathSafe(path.join(global.home, ".agents", "skills")),
    ]
    const groupRoots = Array.from(registry.groups.values(), (record) =>
      HomeGroups.realPathSafe(path.join(record.repo, "skills")),
    )
    const protectedRoots = projectConfigRoots(global.home, [
      ctx.location.directory,
      ctx.location.project.directory,
    ])
    const under = (roots: readonly string[], literal: string, real: string) =>
      roots.some((root) => contains(root, literal) || contains(root, real))

    yield* ctx.skill.transform((editor) => {
      for (const skill of editor.list()) {
        const literal = path.resolve(skill.path)
        const real = HomeGroups.realPathSafe(skill.path)
        const projectSkill = under(protectedRoots, literal, real)
        const legacyPath = under(compatRoots, literal, real) || under(groupRoots, literal, real)
        const globalPath = contains(legacyGlobal, literal) || contains(legacyGlobal, real)
        const otherOwned = otherIds.has(skill.id) && !sharedIds.has(skill.id) && !currentIds.has(skill.id)
        if (projectSkill && !legacyPath && !globalPath && !otherOwned) continue
        if (legacyPath || globalPath || otherOwned) editor.remove(skill.id)
      }
      const existing = new Set(editor.list().map((skill) => skill.id))
      for (const skill of [...shared, ...currentSkills]) {
        if (existing.has(skill.id)) continue
        editor.add(skill)
      }
    })

    if (workspace.kind === "group" && workspace.repo) {
      const repoAgents = path.join(workspace.repo, "AGENTS.md")
      let agentsPath = repoAgents
      let content = yield* attempt(() => readFile(repoAgents, "utf8"))
      if (!content) {
        agentsPath = path.join(registry.homeRepo, "templates", "profile", "AGENTS.md")
        content = yield* attempt(() => readFile(agentsPath, "utf8"))
      }
      if (content) {
        const discovery = yield* InstructionDiscovery.Service
        yield* discovery.transform((editor) => {
          editor.add(new InstructionDiscovery.File({ path: agentsPath, content }))
        })
      }
    }
  }),
})
