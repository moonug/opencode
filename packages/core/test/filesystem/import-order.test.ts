import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../fixture/tmpdir"

test("search-first imports preserve the filesystem search dependency", async () => {
  await using tmp = await tmpdir()
  const child = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `
      const { FileSystemSearch } = await import(${JSON.stringify(new URL("../../src/filesystem/search.ts", import.meta.url).href)})
      const { FileSystem } = await import(${JSON.stringify(new URL("../../src/filesystem.ts", import.meta.url).href)})
      if (!FileSystem.node.dependencies.includes(FileSystemSearch.node)) {
        throw new Error("FileSystem lost its search dependency during module initialization")
      }
    `,
    ],
    {
      cwd: tmp.path,
      env: {
        PATH: process.env.PATH,
        HOME: tmp.path,
        XDG_CONFIG_HOME: path.join(tmp.path, "config"),
        XDG_DATA_HOME: path.join(tmp.path, "data"),
        XDG_STATE_HOME: path.join(tmp.path, "state"),
        XDG_CACHE_HOME: path.join(tmp.path, "cache"),
      },
      stdout: "ignore",
      stderr: "pipe",
      signal: AbortSignal.timeout(5000),
    },
  )
  const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
  expect(status, stderr).toBe(0)
})
