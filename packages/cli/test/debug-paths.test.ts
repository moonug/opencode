import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { isolatedEnv } from "./fixture/environment"

describe("debug paths command", () => {
  test("is included in troubleshooting help", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-debug-help-"))
    try {
      const [debug, paths] = await Promise.all([
        cli(["debug", "--help"], root),
        cli(["debug", "paths", "--help"], root),
      ])

      expect(debug.stderr).toBe("")
      expect(debug.exitCode).toBe(0)
      expect(debug.stdout).toContain("paths")
      expect(debug.stdout).toContain("Show global paths (data, config, cache, state)")
      expect(paths.stderr).toBe("")
      expect(paths.exitCode).toBe(0)
      expect(paths.stdout).toContain("opencode debug paths [flags]")
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  test.each([false, true])(
    "prints global paths without starting a server, dedicated overrides: %s",
    async (dedicated) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-debug-paths-"))
      const data = path.join(root, dedicated ? "v2-data" : "data/opencode")
      const cache = path.join(root, dedicated ? "v2-cache" : "cache/opencode")
      const state = path.join(root, dedicated ? "v2-state" : "state/opencode")
      const config = path.join(root, dedicated ? "v2-config" : "config/opencode")

      try {
        const result = await cli(["debug", "paths"], root, {
          XDG_DATA_HOME: path.join(root, "data"),
          XDG_CONFIG_HOME: path.join(root, "config"),
          XDG_CACHE_HOME: path.join(root, "cache"),
          XDG_STATE_HOME: path.join(root, "state"),
          OPENCODE_DATA_DIR: dedicated ? data : undefined,
          OPENCODE_CACHE_DIR: dedicated ? cache : undefined,
          OPENCODE_STATE_DIR: dedicated ? state : undefined,
          OPENCODE_CONFIG_DIR: dedicated ? config : undefined,
        })
        const paths = Object.fromEntries(
          result.stdout
            .trim()
            .split("\n")
            .map((line) => line.trim().split(/\s+/, 2)),
        )

        expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({ exitCode: 0, stderr: "" })
        expect(paths).toMatchObject({
          home: root,
          data,
          config,
          cache,
          state,
          bin: path.join(cache, "bin"),
          log: path.join(data, "log"),
          repos: path.join(data, "repos"),
        })
        expect(paths.tmp).toBeTruthy()
        expect(await Bun.file(path.join(state, "service-local.json")).exists()).toBe(false)
        if (dedicated) {
          for (const directory of ["data", "config", "cache", "state"]) {
            await expect(fs.access(path.join(root, directory))).rejects.toMatchObject({ code: "ENOENT" })
          }
        }
      } finally {
        await fs.rm(root, { recursive: true, force: true })
      }
    },
  )
})

async function cli(args: string[], root: string, env: Record<string, string | undefined> = {}) {
  const child = Bun.spawn([process.execPath, "run", path.join(import.meta.dir, "../src/index.ts"), ...args], {
    cwd: path.join(import.meta.dir, ".."),
    env: isolatedEnv(root, { USERPROFILE: root, ...env }),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, exitCode }
}
