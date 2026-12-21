import { homedir } from "node:os"
import path from "node:path"

export const app = path.join(homedir(), ".local/share/opencode2")
export const config = path.join(homedir(), ".config/opencode2")
export const state = path.join(homedir(), ".local/state/opencode2")
export const live = path.join(app, "data/opencode/opencode.db")
export const ensemble = path.join(app, "data/opencode/ensemble.db")

export function releaseAt(version: string) {
  return path.join(app, "releases", version)
}
