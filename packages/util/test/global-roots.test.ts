import { describe, expect, test } from "bun:test"
import os from "os"
import path from "path"
import { pathToFileURL } from "url"

const module = pathToFileURL(path.join(import.meta.dir, "../src/global-roots.ts")).href
const home = path.join(os.tmpdir(), "opencode-roots-home")

describe("global roots", () => {
  test.each([undefined, ""])("uses XDG overrides with dedicated directories %j", (directory) => {
    const root = path.join(os.tmpdir(), "opencode-xdg-overrides")
    const env = {
      XDG_DATA_HOME: path.join(root, "data"),
      XDG_CACHE_HOME: path.join(root, "cache"),
      XDG_CONFIG_HOME: path.join(root, "config"),
      XDG_STATE_HOME: path.join(root, "state"),
    }

    expect(
      run({
        ...env,
        OPENCODE_DATA_DIR: directory,
        OPENCODE_CACHE_DIR: directory,
        OPENCODE_STATE_DIR: directory,
      }),
    ).toEqual({
      data: path.join(env.XDG_DATA_HOME, "opencode"),
      cache: path.join(env.XDG_CACHE_HOME, "opencode"),
      config: path.join(env.XDG_CONFIG_HOME, "opencode"),
      state: path.join(env.XDG_STATE_HOME, "opencode"),
      tmp: path.join(os.tmpdir(), "opencode"),
    })
  })

  test.each([
    { xdg: undefined, directory: undefined },
    { xdg: "", directory: undefined },
    { xdg: undefined, directory: "" },
    { xdg: "", directory: "" },
  ])("uses home defaults with XDG $xdg and dedicated directories $directory", ({ xdg, directory }) => {
    expect(
      run({
        XDG_DATA_HOME: xdg,
        XDG_CACHE_HOME: xdg,
        XDG_CONFIG_HOME: xdg,
        XDG_STATE_HOME: xdg,
        OPENCODE_DATA_DIR: directory,
        OPENCODE_CACHE_DIR: directory,
        OPENCODE_STATE_DIR: directory,
      }),
    ).toEqual({
      data: path.join(home, ".local", "share", "opencode"),
      cache: path.join(home, ".cache", "opencode"),
      config: path.join(home, ".config", "opencode"),
      state: path.join(home, ".local", "state", "opencode"),
      tmp: path.join(os.tmpdir(), "opencode"),
    })
  })

  test("dedicated directories are final paths and leave config root resolution unchanged", () => {
    const root = path.join(os.tmpdir(), "opencode-dedicated-roots")
    const env = {
      OPENCODE_DATA_DIR: path.join(root, "v2", "data"),
      OPENCODE_CACHE_DIR: path.join(root, "v2", "cache"),
      OPENCODE_STATE_DIR: path.join(root, "v2", "state"),
      OPENCODE_CONFIG_DIR: path.join(root, "v2", "config"),
      XDG_DATA_HOME: path.join(root, "v1", "data"),
      XDG_CACHE_HOME: path.join(root, "v1", "cache"),
      XDG_STATE_HOME: path.join(root, "v1", "state"),
      XDG_CONFIG_HOME: path.join(root, "v1", "config"),
    }

    expect(run(env)).toEqual({
      data: env.OPENCODE_DATA_DIR,
      cache: env.OPENCODE_CACHE_DIR,
      state: env.OPENCODE_STATE_DIR,
      config: path.join(env.XDG_CONFIG_HOME, "opencode"),
      tmp: path.join(os.tmpdir(), "opencode"),
    })
  })
})

function run(env: Record<string, string | undefined>) {
  const result = Bun.spawnSync({
    cmd: [
      process.execPath,
      "-e",
      `const { roots } = await import(${JSON.stringify(module)}); console.log(JSON.stringify(roots("opencode")))`,
    ],
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      OPENCODE_DATA_DIR: undefined,
      OPENCODE_STATE_DIR: undefined,
      OPENCODE_CACHE_DIR: undefined,
      OPENCODE_CONFIG_DIR: undefined,
      XDG_DATA_HOME: undefined,
      XDG_STATE_HOME: undefined,
      XDG_CACHE_HOME: undefined,
      XDG_CONFIG_HOME: undefined,
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  })

  expect(result.exitCode, result.stderr.toString()).toBe(0)
  return JSON.parse(result.stdout.toString())
}
