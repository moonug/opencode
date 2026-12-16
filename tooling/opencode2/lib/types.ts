import type { Database } from "bun:sqlite"

export type Fingerprint = Record<string, { rows: number; sha256: string }>

export type Settings = {
  plugins: Array<string | { package: string }>
  policies?: Array<{ action?: string; resource: string; effect?: string }>
  experimental?: Record<string, unknown>
}

export type Report = {
  directory: string
  candidate: string
  oldRelease: string
  before: Fingerprint
  after: Fingerprint
  ensemble: Fingerprint
  config: Record<string, string>
  configJSON: string
  state: Record<string, string>
  version: string
  phase: "rehearsed"
  rollbackDrill: true
  maintenanceArchivesRestored: number
  migrations: number
  created: string
}

/** What a step's readme generator needs; the full pair Report is assignable to it. */
export type ReadmeReport = {
  directory: string
  after: Record<string, { rows: number }>
  migrations: number
}

export type Check = {
  verify(target: string): Promise<void>
  inspect(input: { release: string; home: string; database: string; config: string }): Promise<void>
  /** Schema the candidate creates on a fresh database; required for release activation. */
  schema?(): Promise<string>
}

/** One recorded upgrade step. Versions, build checkout and database migrations are pinned per step. */
export type Migration = {
  /** Layer name: names the operation record, verification marker and backup directory. */
  id: string
  /** Release version required on disk before this step. */
  from: string
  /** Target release version. */
  version: string
  /** Required HEAD of the build checkout. */
  upstream: string
  /** Resolves the build checkout prepared by prepare.ts. */
  host: () => string
  pluginPaths: string[]
  expectedPlugins: string[]
  databaseMigrations: Array<{ id: string; sql: string | string[] }>
  /** Earlier steps whose operation records must be terminal before this one starts. */
  earlier: Migration[]
  /**
   * Whether the original database/release pair must be checked before activation (false for the
   * first step). Independent from activation: the first step is pair-activated without an earlier release.
   */
  requiresPair: boolean
  /**
   * "pair" (default) backs up and swaps the database with the release, so opencode2 must be stopped.
   * "release" swaps only the current symlink and requires an unchanged schema.
   * "rolling" migrates the live database in place and swaps the symlink; baseline processes may keep running.
   */
  activation?: "pair" | "release" | "rolling"
  /** Whether out-of-release plugin paths may stay configured. */
  allowForeignPlugins?: boolean
  patches?: (source: { patches?: string[] }) => string[]
  assertBaseline?: (database: Database) => void
  assertBefore: (fingerprint: Fingerprint) => void
  assertAfter?: (before: Fingerprint, after: Fingerprint) => void
  assertPlugins: (settings: Settings, migration: Migration) => void
  assertProviders?: (settings: unknown) => Promise<void>
  verifyMigration: (beforeFile: string, afterFile: string) => number
  installation?: (report: Report) => object
  readme: (readme: string, report: ReadmeReport) => string
  afterSwitch?: (release: string) => Promise<void>
  check: () => Promise<Check>
}
