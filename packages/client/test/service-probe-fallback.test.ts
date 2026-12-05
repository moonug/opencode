import { expect, test } from "bun:test"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { serviceFixture } from "./fixture/service-fixture"

test.each([
  { directory: "dedicated", xdg: "xdg" },
  { directory: undefined, xdg: "xdg" },
  { directory: "", xdg: "xdg" },
  { directory: undefined, xdg: undefined },
  { directory: "", xdg: undefined },
  { directory: undefined, xdg: "" },
  { directory: "", xdg: "" },
])("service fallback shares the state leaf with directory $directory and XDG $xdg", async ({ directory, xdg }) => {
  await using fixture = await serviceFixture()
  const state = directory
    ? path.join(fixture.directory, directory)
    : xdg
      ? path.join(fixture.directory, xdg, "opencode")
      : path.join(fixture.directory, ".local", "state", "opencode")
  const result = Bun.spawnSync({
    cmd: [
      process.execPath,
      "-e",
      `const { fallback } = await import(${JSON.stringify(pathToFileURL(path.join(import.meta.dir, "../src/service-probe.ts")).href)});
       const { roots } = await import(${JSON.stringify(pathToFileURL(path.join(import.meta.dir, "../../util/src/global-roots.ts")).href)});
       console.log(JSON.stringify({ file: fallback(), state: roots("opencode").state }));`,
    ],
    env: {
      ...process.env,
      HOME: fixture.directory,
      USERPROFILE: fixture.directory,
      OPENCODE_DATA_DIR: undefined,
      OPENCODE_CACHE_DIR: undefined,
      OPENCODE_STATE_DIR: directory ? path.join(fixture.directory, directory) : directory,
      OPENCODE_CONFIG_DIR: path.join(fixture.directory, "config"),
      XDG_DATA_HOME: path.join(fixture.directory, "data"),
      XDG_CACHE_HOME: path.join(fixture.directory, "cache"),
      XDG_CONFIG_HOME: path.join(fixture.directory, "xdg-config"),
      XDG_STATE_HOME: xdg ? path.join(fixture.directory, xdg) : xdg,
    },
    stdout: "pipe",
    stderr: "pipe",
  })

  expect(result.stderr.toString()).toBe("")
  expect(result.exitCode).toBe(0)
  expect(JSON.parse(result.stdout.toString())).toEqual({ file: path.join(state, "service.json"), state })
})
