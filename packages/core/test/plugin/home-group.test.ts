import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Layer } from "effect"
import { AbsolutePath } from "@opencode/core/schema"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Skill } from "@opencode/core/skill"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { HomeGroupPlugin } from "@opencode/core/plugin/home-group"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { tmpdirScoped } from "../fixture/tmpdir"
import { host } from "./host"

const skillFile = (description: string) => `---\ndescription: ${description}\n---\n# ${description}\n`

const info = (id: string, filepath: string): Skill.Info => ({
  id: Skill.ID.make(id),
  name: Skill.Name.make(id),
  path: AbsolutePath.make(filepath),
  content: `# ${id}`,
})

const location = (directory: string) =>
  new Location.Info({
    directory: AbsolutePath.make(directory),
    project: {
      id: Project.ID.global,
      directory: AbsolutePath.make(directory),
      canonical: AbsolutePath.make(directory),
    },
  })

describe("HomeGroupPlugin", () => {
  test("filters skills and applies group instructions by session location", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const root = yield* tmpdirScoped()
          const home = path.join(root.path, "home")
          const homeRepo = path.join(home, "projects", "home")
          const workRepo = path.join(home, "projects", "home-work")
          const personalRepo = path.join(home, "projects", "home-personal")
          const workProject = path.join(home, "projects", "workproject")
          const personalProject = path.join(home, "projects", "personalproject")
          const registryDir = path.join(home, ".config", "opencode-profiles")
          const config = path.join(home, ".config", "opencode2")
          const data = path.join(home, ".local", "share", "opencode2", "data", "opencode")
          const dispatcher = path.join(home, ".local", "share", "opencode-profiles", "dispatcher", "files")
          const write = async (file: string, content: string) => {
            await fs.mkdir(path.dirname(file), { recursive: true })
            await fs.writeFile(file, content)
          }

          yield* Effect.promise(async () => {
            await write(
              path.join(registryDir, "profiles.json"),
              JSON.stringify({
                profiles: {
                  dispatcher: { kind: "dispatcher", groups: ["work", "personal"] },
                  work: { repo: "~/projects/home-work" },
                  personal: { repo: "~/projects/home-personal" },
                },
              }),
            )
            await write(
              path.join(homeRepo, "skills", "shared", "SKILL.md"),
              skillFile("shared from home"),
            )
            await write(path.join(homeRepo, "templates", "profile", "AGENTS.md"), "SHARED_TEMPLATE_AGENTS\n")
            await write(path.join(workRepo, "AGENTS.md"), "WORK_AGENTS\n")
            await write(
              path.join(workRepo, "catalog.json"),
              JSON.stringify({ projects: [{ name: "workproject", path: "~/projects/workproject" }] }),
            )
            await write(
              path.join(personalRepo, "catalog.json"),
              JSON.stringify({ projects: [{ name: "personalproject", path: "~/projects/personalproject" }] }),
            )
            await write(path.join(workRepo, "skills", "work-skill", "SKILL.md"), skillFile("work skill"))
            await write(path.join(personalRepo, "skills", "personal-skill", "SKILL.md"), skillFile("personal skill"))
            await write(
              path.join(workProject, ".opencode", "skills", "project-skill", "SKILL.md"),
              skillFile("project skill"),
            )
            await write(path.join(home, ".claude", "skills", "shared", "SKILL.md"), skillFile("legacy shared"))
            await write(path.join(config, "skills", "work-skill", "SKILL.md"), skillFile("legacy work"))
            await write(path.join(config, "skills", "personal-skill", "SKILL.md"), skillFile("legacy personal"))
            await write(path.join(config, "skills", "legacy-extra", "SKILL.md"), skillFile("legacy extra"))
            await fs.mkdir(workProject, { recursive: true })
            await fs.mkdir(personalProject, { recursive: true })
            await fs.mkdir(dispatcher, { recursive: true })
          })

          const initial = [
            info("project-skill", path.join(workProject, ".opencode", "skills", "project-skill", "SKILL.md")),
            info("shared", path.join(home, ".claude", "skills", "shared", "SKILL.md")),
            info("work-skill", path.join(config, "skills", "work-skill", "SKILL.md")),
            info("personal-skill", path.join(config, "skills", "personal-skill", "SKILL.md")),
            info("legacy-extra", path.join(config, "skills", "legacy-extra", "SKILL.md")),
          ]

          const run = (directory: string) =>
            Effect.gen(function* () {
              let skills = initial.map((skill) => ({ ...skill }))
              const add = (skill: Skill.Info) => {
                const index = skills.findIndex((item) => item.id === skill.id)
                if (index >= 0) skills[index] = { ...skill }
                else skills.push({ ...skill })
              }
              const transform = (callback: (editor: any) => void) =>
                Effect.sync(() => {
                  callback({
                    list: () => skills,
                    get: (id: string) => skills.find((item) => item.id === id),
                    add,
                    update: (id: string, update: (skill: any) => void) => {
                      const found = skills.find((item) => item.id === id)
                      if (found) update(found)
                    },
                    remove: (id: string) => {
                      skills = skills.filter((item) => item.id !== id)
                    },
                  })
                  return { dispose: Effect.void }
                })
              const instructions: InstructionDiscovery.File[] = []
              const discovery = {
                project: true,
                global: true,
                claude: true,
                transform: (callback: (editor: any) => void) =>
                  Effect.sync(() => {
                    callback({
                      list: () => instructions,
                      add: (file: InstructionDiscovery.File) => {
                        const index = instructions.findIndex((item) => item.path === file.path)
                        if (index >= 0) instructions[index] = file
                        else instructions.push(file)
                      },
                      update: () => {},
                      remove: () => {},
                      unavailable: () => {},
                    })
                    return { dispose: Effect.void }
                  }),
                reload: () => Effect.void,
                list: () => Effect.succeed(instructions),
                load: () => Effect.die("unused discovery.load"),
              } as unknown as InstructionDiscovery.Interface
              yield* HomeGroupPlugin.Plugin.effect(
                host({
                  location: location(directory),
                  skill: {
                    list: () => Effect.die("unused skill.list"),
                    transform: transform as any,
                    reload: () => Effect.void,
                  },
                }),
              ).pipe(
                Effect.provide(Layer.succeed(InstructionDiscovery.Service, discovery)),
                Effect.provide(Global.layerWith({ home, data, config })),
                Effect.provide(AppNodeBuilder.build(FSUtil.node)),
              )
              return { skills, instructions }
            })

          const work = yield* run(workProject)
          expect(work.skills.map((skill) => String(skill.id)).sort()).toEqual([
            "project-skill",
            "shared",
            "work-skill",
          ])
          expect(String(work.skills.find((skill) => String(skill.id) === "shared")?.path)).toBe(
            path.join(homeRepo, "skills", "shared", "SKILL.md"),
          )
          expect(String(work.skills.find((skill) => String(skill.id) === "work-skill")?.path)).toBe(
            path.join(workRepo, "skills", "work-skill", "SKILL.md"),
          )
          expect(work.instructions).toEqual([
            { path: path.join(workRepo, "AGENTS.md"), content: "WORK_AGENTS\n" },
          ])

          const personal = yield* run(personalProject)
          expect(personal.skills.map((skill) => String(skill.id)).sort()).toEqual([
            "personal-skill",
            "project-skill",
            "shared",
          ])
          expect(personal.instructions).toEqual([
            {
              path: path.join(homeRepo, "templates", "profile", "AGENTS.md"),
              content: "SHARED_TEMPLATE_AGENTS\n",
            },
          ])

          const dispatch = yield* run(dispatcher)
          expect(dispatch.skills.map((skill) => String(skill.id)).sort()).toEqual([
            "project-skill",
            "shared",
          ])
          expect(dispatch.instructions).toEqual([])
        }),
      ),
    ),
  )
})
