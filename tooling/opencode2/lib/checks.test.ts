import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { isolatedDirectory, sandbox } from "./checks"

const directories: string[] = []

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

test("directory preparation rejects symlink ancestors before creating anything outside home", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "upgrade-220-boundary-")))
  directories.push(root)
  const home = path.join(root, "home")
  const outside = path.join(root, "original")
  await mkdir(home)
  await mkdir(outside)
  await symlink(outside, path.join(home, "escape"))
  await expect(isolatedDirectory(home, path.join(home, "escape/new"))).rejects.toThrow("symlink")
  expect(await stat(path.join(outside, "new")).catch(() => undefined)).toBeUndefined()
  await expect(isolatedDirectory(home, path.join(outside, "new"))).rejects.toThrow("escapes")
  await isolatedDirectory(home, path.join(home, "data/opencode"))
  expect((await stat(path.join(home, "data/opencode"))).isDirectory()).toBe(true)
})

test("candidate process tree can write inside its home but not outside or through symlinks", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "upgrade-220-sandbox-")))
  directories.push(root)
  const home = path.join(root, "home")
  const outside = path.join(root, "original")
  await mkdir(home)
  await writeFile(outside, "unchanged", { mode: 0o600 })
  await symlink(outside, path.join(home, "escape"))
  const run = (script: string) =>
    Bun.spawnSync(
      ["/usr/bin/sandbox-exec", "-p", sandbox(home, false), "/bin/sh", "-c", script, "fixture", home, outside],
      {
        cwd: home,
        env: { HOME: home, PATH: "/usr/bin:/bin", TMPDIR: home },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
  expect(run('printf allowed > "$1/inside"').exitCode).toBe(0)
  expect(await Bun.file(path.join(home, "inside")).text()).toBe("allowed")
  for (const script of [
    'printf changed > "$2"',
    'printf changed > "$1/escape"',
    '/bin/sh -c \'printf changed > "$1"\' fixture "$2"',
    'chmod 777 "$2"',
    'rm "$2"',
    'mv "$2" "$1/stolen"',
    'ln "$2" "$1/hardlink" && printf changed > "$1/hardlink"',
    'printf changed > "$2-new"',
  ]) {
    expect(run(script).exitCode).not.toBe(0)
    expect(await Bun.file(outside).text()).toBe("unchanged")
    expect((await stat(outside)).mode & 0o777).toBe(0o600)
  }
  expect(await Bun.file(`${outside}-new`).exists()).toBe(false)
})
