import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect } from "effect"
import { HomeGroups } from "@opencode/core/plugin/home-groups"
import { tmpdirScoped } from "../fixture/tmpdir"

describe("HomeGroups", () => {
  test("resolves the most specific group root, symlinks and git worktrees", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const root = yield* tmpdirScoped()
          const home = path.join(root.path, "home")
      const data = path.join(home, ".local", "share", "opencode2", "data", "opencode")
      const config = path.join(home, ".config", "opencode2")
      const homeRepo = path.join(home, "projects", "home")
      const registryDir = path.join(home, ".config", "opencode-profiles")
      const workRepo = path.join(home, "projects", "home-work")
      const personalRepo = path.join(home, "projects", "home-personal")
      const arcadiaRepo = path.join(home, "projects", "home-arcadia")
      const workProject = path.join(home, "projects", "yanet")
      const personalProject = path.join(home, "projects", "agterm")
      const sharedProject = path.join(home, "projects", "shared")
      const workLink = path.join(home, "projects", "yanet-link")
      const arcadiaWorktree = path.join(home, "arcadia-wt", "feature")
      const gitWorktree = path.join(root.path, "wt", "feature")
      const worktreeGitDir = path.join(workProject, ".git", "worktrees", "feature")

      yield* Effect.promise(async () => {
        for (const directory of [
          data,
          config,
          registryDir,
          homeRepo,
          workRepo,
          personalRepo,
          arcadiaRepo,
          workProject,
          personalProject,
          sharedProject,
          arcadiaWorktree,
          path.join(gitWorktree, "sub"),
          worktreeGitDir,
        ]) {
          await fs.mkdir(directory, { recursive: true })
        }
        await fs.symlink(workProject, workLink)
        await fs.writeFile(
          path.join(registryDir, "profiles.json"),
          JSON.stringify({
            profiles: {
              dispatcher: { kind: "dispatcher", groups: ["work", "personal", "arcadia"] },
              work: { kind: "group", repo: "~/projects/home-work" },
              personal: { kind: "group", repo: "~/projects/home-personal" },
              arcadia: { kind: "group", repo: "~/projects/home-arcadia" },
            },
          }),
        )
        await fs.writeFile(
          path.join(workRepo, "catalog.json"),
          JSON.stringify({
            projects: [
              { name: "yanet", path: "~/projects/yanet" },
              { name: "yanet-link", path: "~/projects/yanet-link" },
              { name: "shared", path: "~/projects/shared" },
            ],
          }),
        )
        await fs.writeFile(
          path.join(personalRepo, "catalog.json"),
          JSON.stringify({
            projects: [
              { name: "agterm", path: "~/projects/agterm" },
              { name: "shared", path: "~/projects/shared" },
            ],
          }),
        )
        await fs.writeFile(path.join(gitWorktree, ".git"), `gitdir: ${worktreeGitDir}\n`)
        await fs.writeFile(path.join(worktreeGitDir, "commondir"), "../..\n")
      })

      const registry = HomeGroups.loadHomeRegistry({
        home,
        data,
        config,
        homeRepo,
        configDir: registryDir,
      })

      expect(HomeGroups.resolveGroup(registry, workProject)).toBe("work")
      expect(HomeGroups.resolveGroup(registry, workLink)).toBe("work")
      expect(HomeGroups.resolveGroup(registry, path.join(workRepo, "memory"))).toBe("work")
      expect(HomeGroups.resolveGroup(registry, personalProject)).toBe("personal")
      expect(HomeGroups.resolveGroup(registry, arcadiaWorktree)).toBe("arcadia")
      expect(HomeGroups.resolveGroup(registry, gitWorktree)).toBe("work")
      expect(HomeGroups.resolveGroup(registry, path.join(gitWorktree, "sub"))).toBe("work")
      expect(HomeGroups.resolveGroup(registry, sharedProject)).toBeUndefined()
      expect(HomeGroups.resolveGroup(registry, home)).toBeUndefined()

      const work = HomeGroups.resolveWorkspace(registry, workProject)
      expect(work.key).toBe("state/group/work")
      expect(work.kind).toBe("group")
      expect(work.directory).toBe(workRepo)
      expect(work.policyDir).toBe(path.join(workRepo, "personal"))
      expect(work.skillRoots).toEqual([path.join(homeRepo, "skills"), path.join(workRepo, "skills")])

      const dispatcher = HomeGroups.resolveWorkspace(
        registry,
        path.join(home, ".local", "share", "opencode-profiles", "dispatcher", "files"),
      )
      expect(dispatcher.key).toBe("state/local/dispatcher")
      expect(dispatcher.kind).toBe("dispatcher")
      expect(dispatcher.directory).toBe(
        path.join(home, ".local", "share", "opencode-profiles", "dispatcher", "files"),
      )

      const local = HomeGroups.resolveWorkspace(registry, home)
      expect(local.key).toBe("state/global")
      expect(local.kind).toBe("local")
      expect(local.directory).toBe(path.join(data, "files"))
      expect(local.skills).toBe(path.join(config, "skills"))
        }),
      ),
    ),
  )
})
