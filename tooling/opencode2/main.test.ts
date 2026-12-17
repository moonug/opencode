import { expect, test } from "bun:test"
import { installedMigration, nextMigration } from "./main"
import { migrations } from "./migrations"

test("recorded chain resolves the next step from each known release", () => {
  expect(nextMigration("2.1.4+moonug.plugins.2-standalone.1")?.id).toBe("220")
  expect(nextMigration("2.2.0+moonug.plugins.1")?.id).toBe("221")
  expect(nextMigration("2.2.1+moonug.effect-stack.1")?.id).toBe("241")
  expect(nextMigration("2.4.1+moonug.effect-stack.1")?.id).toBe("242")
  expect(nextMigration("2.4.1+moonug.effect-stack.2")?.id).toBe("243")
  expect(nextMigration("2.4.1+moonug.effect-stack.3")?.id).toBe("251")
  expect(nextMigration("2.5.1+moonug.1")?.id).toBe("252")
})

test("unrecorded re-seals are reported instead of guessed", () => {
  expect(nextMigration("2.2.1+moonug.plugins.1")).toBeUndefined()
  expect(nextMigration("2.6.0+moonug.1")).toBeUndefined()
})

test("each step declares the earlier operations it depends on", () => {
  expect(migrations[1]!.from).toBe(migrations[0]!.version)
  for (const [index, migration] of migrations.entries()) expect(migration.earlier).toEqual(migrations.slice(0, index))
})

test("activation modes match each step", () => {
  const release = new Set(["242", "243", "252"])
  for (const step of migrations.filter((step) => release.has(step.id))) {
    expect(step.activation).toBe("release")
    expect(step.databaseMigrations).toEqual([])
  }
  for (const step of migrations.filter((step) => !release.has(step.id) && step.id !== "251"))
    expect(step.activation).toBeUndefined()
  expect(migrations.find((step) => step.id === "251")?.activation).toBe("rolling")
  expect(migrations.find((step) => step.id === "251")?.databaseMigrations.length).toBe(11)
})

test("installed lookup finds rollback targets", () => {
  expect(installedMigration("2.2.0+moonug.plugins.1")?.id).toBe("220")
  expect(installedMigration("2.4.1+moonug.effect-stack.1")?.id).toBe("241")
  expect(installedMigration("2.4.1+moonug.effect-stack.2")?.id).toBe("242")
  expect(installedMigration("2.4.1+moonug.effect-stack.3")?.id).toBe("243")
  expect(installedMigration("2.5.1+moonug.1")?.id).toBe("251")
  expect(installedMigration("2.5.1+moonug.2")?.id).toBe("252")
  expect(installedMigration("2.1.4+moonug.plugins.2-standalone.1")).toBeUndefined()
})
