import { expect, test } from "bun:test"
import path from "node:path"
import { createModelPreferenceRepository, cycleModelSpeed, decodeModelPreference } from "../src/model-preference"
import { tmpdir } from "./fixture/fixture"

test("repairs known model preferences and preserves unrelated fields", () => {
  expect(
    decodeModelPreference({
      unrelated: { keep: true },
      recent: [{ providerID: "openai", modelID: "gpt-5", ignored: true }, null],
      favorite: "malformed",
      variant: { "openai/gpt-5": "high", default: "default", invalid: 42 },
      speed: { "openai/gpt-5": "fast", invalid: 42 },
    }),
  ).toEqual({
    unrelated: { keep: true },
    recent: [{ providerID: "openai", modelID: "gpt-5" }],
    favorite: [],
    variant: { "openai/gpt-5": "high", default: "default" },
    speed: { "openai/gpt-5": "fast" },
  })
})

test("atomically serializes model preference updates", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "model.json")
  await Bun.write(file, JSON.stringify({ unrelated: "keep", favorite: [], variant: {} }))
  const repository = createModelPreferenceRepository(file)
  const openai = { providerID: "openai", modelID: "org/gpt-5" }
  const anthropic = { providerID: "anthropic", modelID: "claude/sonnet" }

  await Promise.all([
    repository.addRecent(openai),
    repository.saveVariant(openai, "high"),
    repository.saveVariant(anthropic, "low"),
    repository.saveSpeed(openai, "fast"),
  ])
  expect(await Bun.file(file).json()).toEqual({
    unrelated: "keep",
    recent: [openai],
    favorite: [],
    variant: { "openai/org/gpt-5": "high", "anthropic/claude/sonnet": "low" },
    speed: { "openai/org/gpt-5": "fast" },
  })

  // The standard speed is the absence of an entry.
  await repository.saveSpeed(openai, undefined)
  expect((await Bun.file(file).json()).speed).toEqual({})

  await repository.saveVariant(openai, "default")
  expect(await repository.resolveVariant(openai)).toBeUndefined()
  expect((await Bun.file(file).json()).variant).toEqual({
    "openai/org/gpt-5": "default",
    "anthropic/claude/sonnet": "low",
  })
})

test("cycles speeds from slowest to fastest through the standard speed", () => {
  const speeds = [
    { id: "flex", faster: false },
    { id: "fast", faster: true },
    { id: "ultrafast", faster: true },
  ]
  expect(cycleModelSpeed("flex", speeds)).toBeUndefined()
  expect(cycleModelSpeed(undefined, speeds)).toBe("fast")
  expect(cycleModelSpeed("fast", speeds)).toBe("ultrafast")
  expect(cycleModelSpeed("ultrafast", speeds)).toBe("flex")
  // A speed the model no longer has restarts from the slowest.
  expect(cycleModelSpeed("gone", speeds)).toBe("flex")
})

test("repairs agent preferences without discarding unknown V1 fields", () => {
  const build = { providerID: "provider", modelID: "org/model", future: { keep: true } }
  expect(
    decodeModelPreference({
      agents: {
        build,
        plan: null,
        empty: { providerID: "", modelID: "model" },
        missing: { providerID: "provider" },
      },
      variant: { "build/provider/org/model": "default", "provider/org/model": "high" },
      future: ["keep"],
    }),
  ).toEqual({
    agents: { build },
    recent: [],
    favorite: [],
    variant: { "build/provider/org/model": "default", "provider/org/model": "high" },
    speed: {},
    future: ["keep"],
  })
})

test.each([false, true])("concurrent repositories preserve old preferences and agent choices (V1=%s)", async (v1) => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "model.json")
  const first = { providerID: "provider", modelID: "org/first" }
  const second = { providerID: "provider", modelID: "second" }
  await Bun.write(
    file,
    JSON.stringify({
      ...(v1 ? { agents: { build: { ...first, future: "keep" } } } : {}),
      recent: [first],
      favorite: [first],
      variant: { "provider/org/first": "high" },
      future: { keep: true },
    }),
  )
  const left = createModelPreferenceRepository(file)
  const right = createModelPreferenceRepository(file)
  expect(await left.resolveVariant(first, "build")).toBe("high")
  await Promise.all([
    left.saveAgent("build", second),
    right.saveAgent("plan", first),
    left.saveVariant(first, "low", "build"),
    right.saveVariant(first, undefined, "plan"),
    left.saveVariant(second, "high", "build"),
    right.addRecent(second),
    right.setFavorite(second, true),
  ])

  const restarted = createModelPreferenceRepository(file)
  expect(await restarted.load()).toEqual({
    agents: { build: { ...second, ...(v1 ? { future: "keep" } : {}) }, plan: first },
    recent: [second, first],
    favorite: [second, first],
    variant: {
      "provider/org/first": "high",
      "build/provider/org/first": "low",
      "plan/provider/org/first": "default",
      "build/provider/second": "high",
    },
    speed: {},
  })
  expect((await Bun.file(file).json()).future).toEqual({ keep: true })
  expect(await restarted.resolveVariant(first, "build")).toBe("low")
  expect(await restarted.resolveVariant(first, "plan")).toBeUndefined()
  expect(await restarted.resolveVariant(second, "build")).toBe("high")
  expect(await restarted.resolveVariant(second, "plan")).toBeUndefined()
  expect(await restarted.resolveVariant(first)).toBe("high")
  expect(await restarted.resolveVariant(first, "unset")).toBe("high")
  await restarted.saveVariant(first, "low")
  expect(await restarted.resolveVariant(first)).toBe("low")
  expect(await restarted.resolveVariant(first, "plan")).toBeUndefined()
})
