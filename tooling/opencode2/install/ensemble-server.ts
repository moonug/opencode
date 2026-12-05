import assert from "node:assert/strict"
import { realpath } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import type { Plugin } from "@opencode/plugin/promise/plugin"
import { setupEnsemble, type V2SetupContext } from "./src/v2-setup"

export default {
  id: "ensemble",
  async setup(context) {
    const configured = process.env.OPENCODE_CONFIG_DIR
    const data = process.env.OPENCODE_DATA_DIR
    assert(configured && path.isAbsolute(configured), "An isolated config directory is required")
    assert(data && path.isAbsolute(data), "An isolated data directory is required")
    const directory = await realpath(configured)
    const main = await realpath(path.join(homedir(), ".config/opencode")).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return path.join(homedir(), ".config/opencode")
      throw error
    })
    assert(directory !== main, "Refusing the primary Ensemble database")
    const handle = await setupEnsemble(context as unknown as V2SetupContext, {
      dbPath: path.join(await realpath(data), "ensemble.db"),
      dashboardPort: 0,
    })
    return () => handle.dispose()
  },
} satisfies Plugin
