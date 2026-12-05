import assert from "node:assert/strict"
import { lstat, open, readdir, readlink, rename } from "node:fs/promises"
import path from "node:path"

export async function exists(file: string) {
  return lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
}

export async function hashFile(file: string) {
  const hash = new Bun.CryptoHasher("sha256")
  for await (const chunk of Bun.file(file).stream()) hash.update(chunk)
  return hash.digest("hex")
}

export async function safePath(file: string) {
  assert(path.isAbsolute(file) && path.normalize(file) === file, "Noncanonical operation path")
  for (const part of file
    .split(path.sep)
    .slice(1)
    .reduce<string[]>((parts, part) => [...parts, path.join(parts.at(-1) ?? path.sep, part)], [])) {
    const info = await exists(part)
    assert(!info?.isSymbolicLink(), "Operation path contains a symlink")
    assert(!info || info.isDirectory() || (info.isFile() && info.nlink === 1), "Operation path is not private")
  }
}

export async function journal(file: string, value: object) {
  const temporary = `${file}.${crypto.randomUUID()}`
  const handle = await open(temporary, "wx", 0o600)
  try {
    await handle.writeFile(JSON.stringify(value, null, 2) + "\n")
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(temporary, file)
  const directory = await open(path.dirname(file), "r")
  try {
    await directory.sync()
  } finally {
    await directory.close()
  }
}

export async function tree(root: string) {
  const result: Record<string, string> = {}
  async function visit(relative: string): Promise<void> {
    const file = path.join(root, relative)
    const info = await lstat(file)
    if (info.isSymbolicLink()) {
      result[relative] = `link:${await readlink(file)}`
      return
    }
    if (info.isDirectory()) {
      for (const name of (await readdir(file)).sort()) await visit(path.join(relative, name))
      return
    }
    assert(info.isFile(), "Unexpected profile file")
    result[relative] = `${info.mode & 0o777}:${await hashFile(file)}`
  }
  await visit("")
  return result
}
