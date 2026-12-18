export * as HomeGroups from "./home-groups.js"

import fs from "node:fs"
import path from "node:path"

export interface ResolveOptions {
  readonly home: string
  readonly data: string
  readonly config: string
  readonly homeRepo?: string
  readonly configDir?: string
}

export interface GroupRecord {
  readonly name: string
  readonly repo: string
}

export interface HomeRegistry {
  readonly home: string
  readonly data: string
  readonly config: string
  readonly homeRepo: string
  readonly configDir: string
  readonly sharedSkills: string
  readonly groups: ReadonlyMap<string, GroupRecord>
  readonly roots: ReadonlyArray<{ readonly path: string; readonly groups: ReadonlyArray<string> }>
  readonly dispatcherWorkspace: string
  readonly dispatcherPolicy: string
}

export type WorkspaceKind = "group" | "dispatcher" | "local"

export interface Workspace {
  readonly key: string
  readonly kind: WorkspaceKind
  readonly group?: string
  readonly repo?: string
  readonly directory: string
  readonly skills: string
  readonly skillRoots: ReadonlyArray<string>
  readonly policyDir?: string
}

const expand = (value: string, home: string) =>
  path.resolve(value === "~" ? home : value.startsWith("~/") ? path.join(home, value.slice(2)) : value)

export function realPathSafe(value: string): string {
  const absolute = path.resolve(value)
  try {
    return fs.realpathSync.native(absolute)
  } catch {}
  const tail: string[] = []
  let current = absolute
  while (true) {
    const parent = path.dirname(current)
    if (parent === current) return path.join(current, ...tail.reverse())
    try {
      const resolved = fs.realpathSync.native(current)
      return path.join(resolved, ...tail.reverse())
    } catch {}
    tail.push(path.basename(current))
    current = parent
  }
}

const isDirectory = (value: string) => {
  try {
    return fs.statSync(value).isDirectory()
  } catch {
    return false
  }
}

const contains = (root: string, candidate: string) =>
  candidate === root || candidate.startsWith(root + path.sep)

export function loadHomeRegistry(options: ResolveOptions): HomeRegistry {
  const home = path.resolve(options.home)
  const homeRepo = path.resolve(options.homeRepo ?? process.env.OCP_HOME ?? path.join(home, "projects", "home"))
  const configDir = path.resolve(
    options.configDir ?? process.env.OCP_CONFIG_DIR ?? path.join(home, ".config", "opencode-profiles"),
  )
  const sharedSkills = path.join(homeRepo, "skills")
  const groups = new Map<string, GroupRecord>()
  const rootGroups = new Map<string, Set<string>>()
  const homeReal = realPathSafe(home)

  const addRoot = (value: string, group: string) => {
    const expanded = expand(value, home)
    if (!isDirectory(expanded)) return
    const resolved = realPathSafe(expanded)
    if (resolved === homeReal || resolved === path.parse(resolved).root) return
    const groupsAtRoot = rootGroups.get(resolved) ?? new Set<string>()
    groupsAtRoot.add(group)
    rootGroups.set(resolved, groupsAtRoot)
  }

  let dispatcherName = "dispatcher"
  try {
    const registry = JSON.parse(fs.readFileSync(path.join(configDir, "profiles.json"), "utf8")) as {
      profiles?: Record<string, { kind?: unknown; group?: unknown; repo?: unknown }>
    }
    const profiles = registry && typeof registry === "object" && registry.profiles ? registry.profiles : {}
    for (const [name, entry] of Object.entries(profiles)) {
      if (!entry || typeof entry !== "object") continue
      if (entry.kind === "dispatcher") {
        dispatcherName = name
        continue
      }
      const group = typeof entry.group === "string" && entry.group.trim() ? entry.group.trim() : name
      const repo = expand(
        typeof entry.repo === "string" && entry.repo.trim()
          ? entry.repo
          : path.join(home, "projects", `home-${group}`),
        home,
      )
      if (!isDirectory(repo)) continue
      groups.set(group, { name: group, repo })
      addRoot(repo, group)
      try {
        const catalog = JSON.parse(fs.readFileSync(path.join(repo, "catalog.json"), "utf8")) as {
          projects?: Array<{ path?: unknown }>
        }
        for (const project of catalog?.projects ?? []) {
          if (typeof project?.path === "string") addRoot(project.path, group)
        }
      } catch {}
    }
  } catch {}

  if (groups.has("arcadia")) {
    for (const fallback of ["~/a.yandex-team.ru", "~/projects/arcadia", "~/arcadia-wt"]) {
      addRoot(fallback, "arcadia")
    }
  }

  const dispatcherWorkspace = path.join(home, ".local", "share", "opencode-profiles", dispatcherName, "files")
  const dispatcherPolicy = path.join(home, ".local", "share", "opencode-profiles", dispatcherName, "policy")
  return {
    home,
    data: path.resolve(options.data),
    config: path.resolve(options.config),
    homeRepo,
    configDir,
    sharedSkills,
    groups,
    roots: Array.from(rootGroups, ([root, names]) => ({ path: root, groups: Array.from(names).sort() })),
    dispatcherWorkspace,
    dispatcherPolicy,
  }
}

export function worktreeMainRoot(directory: string): string | undefined {
  let current = realPathSafe(directory)
  while (true) {
    const dotgit = path.join(current, ".git")
    try {
      const info = fs.statSync(dotgit)
      if (info.isFile()) {
        const match = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotgit, "utf8").trim())
        if (!match) return undefined
        const gitDir = path.resolve(current, match[1].trim())
        let common = gitDir
        try {
          common = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim())
        } catch {
          const marker = path.join(".git", "worktrees") + path.sep
          const index = gitDir.indexOf(marker)
          if (index < 0) return undefined
          common = path.join(gitDir.slice(0, index), ".git")
        }
        return path.dirname(common)
      }
      if (info.isDirectory()) return current
    } catch {}
    const parent = path.dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

export function resolveGroup(registry: HomeRegistry, directory: string): string | undefined {
  const match = (candidate: string) => {
    let matched = false
    let owner: string | undefined
    let best = -1
    for (const root of registry.roots) {
      if (!contains(root.path, candidate)) continue
      if (root.path.length < best) continue
      if (root.path.length > best) {
        matched = true
        best = root.path.length
        owner = root.groups.length === 1 ? root.groups[0] : undefined
        continue
      }
      matched = true
      if (root.groups.length !== 1 || owner !== root.groups[0]) owner = undefined
    }
    return { matched, owner }
  }
  const candidate = realPathSafe(directory)
  const direct = match(candidate)
  if (direct.matched) return direct.owner
  const main = worktreeMainRoot(candidate)
  if (!main) return undefined
  return match(realPathSafe(main)).owner
}

export function resolveWorkspace(registry: HomeRegistry, directory: string): Workspace {
  const group = resolveGroup(registry, directory)
  const record = group ? registry.groups.get(group) : undefined
  if (group && record) {
    return {
      key: `state/group/${group}`,
      kind: "group",
      group,
      repo: record.repo,
      directory: record.repo,
      skills: path.join(record.repo, "skills"),
      skillRoots: [registry.sharedSkills, path.join(record.repo, "skills")],
      policyDir: path.join(record.repo, "personal"),
    }
  }
  const candidate = realPathSafe(directory)
  const dispatcher = realPathSafe(registry.dispatcherWorkspace)
  if (contains(dispatcher, candidate)) {
    return {
      key: "state/local/dispatcher",
      kind: "dispatcher",
      directory: registry.dispatcherWorkspace,
      skills: registry.sharedSkills,
      skillRoots: [registry.sharedSkills],
      policyDir: registry.dispatcherPolicy,
    }
  }
  const localSkills = path.join(registry.config, "skills")
  return {
    key: "state/global",
    kind: "local",
    directory: path.join(registry.data, "files"),
    skills: localSkills,
    skillRoots: [localSkills],
  }
}
