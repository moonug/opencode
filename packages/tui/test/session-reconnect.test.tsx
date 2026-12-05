import { expect, test } from "bun:test"
import path from "node:path"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { waitForHighlightedFrame } from "./fixture/frame"
import { directory, json, type FetchHandler } from "./fixture/tui-client"

const session = {
  id: "ses_reconnect",
  title: "Reconnect fixture",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}

function transcript(text: string) {
  return json({ data: [{ type: "user", id: "msg_reconnect", text, time: { created: 0 } }], cursor: {} })
}

function missing(sessionID: string) {
  return json({ _tag: "SessionNotFoundError", sessionID, message: "Session was removed" }, { status: 404 })
}

async function fixture(state: string, enabled: boolean, fetch: FetchHandler) {
  return createAppFixture({
    state,
    config: { animations: false, tabs: { enabled, scope: "global" } },
    args: { sessionID: session.id },
    fetch: async (url, request) => {
      const response = await fetch(url, request)
      if (response) return response
      if (url.pathname === "/api/session") return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`) return transcript("Preserved transcript")
      if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
    },
  })
}

for (const enabled of [true, false]) {
  test.each(["session", "children"])(
    `reconnect failure preserves the transcript and persisted tabs (tabs=${enabled}, %s)`,
    async (endpoint) => {
      await using state = await tmpdir()
      let failing = false
      let recovered = false
      let attempts = 0
      const requested = Promise.withResolvers<void>()
      await using setup = await fixture(state.path, enabled, (url) => {
        if (recovered && url.pathname === `/api/session/${session.id}/message`)
          return transcript("Recovered transcript")
        if (!failing) return
        if (
          endpoint === "session"
            ? url.pathname !== `/api/session/${session.id}`
            : url.pathname !== "/api/session" || url.searchParams.get("parentID") !== session.id
        )
          return
        if (++attempts === 3) requested.resolve()
        return json({ message: "Temporarily unavailable" }, { status: 503 })
      })
      await setup.ready
      await waitForHighlightedFrame(setup, (frame) => frame.includes("Preserved transcript"))
      await setup.waitForVisualIdle()
      failing = true
      setup.events.disconnect()
      await requested.promise
      await setup.waitForFrame((frame) => frame.includes("UnexpectedStatus: 503"))
      expect(setup.captureCharFrame()).toContain("Preserved transcript")
      if (enabled) {
        expect((await Bun.file(path.join(state.path, "test/tui/tabs.json")).json()).global.tabs).toContainEqual({
          sessionID: session.id,
          title: session.title,
        })
      }
      expect(attempts).toBe(3)
      failing = false
      recovered = true
      setup.events.disconnect()
      await waitForHighlightedFrame(setup, (frame) => frame.includes("Recovered transcript"), { maxPasses: 120 })
    },
  )

  test.each(["missing", "deleted"])(`a confirmed %s session leaves the transcript (tabs=${enabled})`, async (mode) => {
    await using state = await tmpdir()
    let removed = false
    let reads = 0
    await using setup = await fixture(state.path, enabled, (url) => {
      if (removed && url.pathname === `/api/session/${session.id}`) {
        reads++
        return missing(session.id)
      }
    })
    await setup.ready
    await waitForHighlightedFrame(setup, (frame) => frame.includes("Preserved transcript"))
    removed = true
    if (mode === "missing") setup.events.disconnect()
    if (mode === "deleted")
      setup.events.emit({
        id: "evt_deleted",
        created: 1,
        type: "session.deleted",
        durable: { aggregateID: session.id, seq: 1, version: 2 },
        data: { sessionID: session.id },
      })
    await setup.waitForFrame((frame) => frame.includes("Ask anything"), { maxPasses: 120 })
    expect(setup.captureCharFrame()).not.toContain("Preserved transcript")
    if (mode === "missing") expect(reads).toBe(1)
    if (enabled) {
      await setup.waitFor(async () => {
        const stored = await Bun.file(path.join(state.path, "test/tui/tabs.json")).json()
        return stored.global.tabs.length === 0
      })
    }
  })
}

test("reconnect retries a temporary failure without waiting for another connection", async () => {
  await using state = await tmpdir()
  let failures = 0
  let reconnect = false
  const retried = Promise.withResolvers<void>()
  await using setup = await fixture(state.path, true, (url) => {
    if (!reconnect) return
    if (url.pathname === `/api/session/${session.id}`) {
      if (failures++ === 0) return json({}, { status: 503 })
      retried.resolve()
    }
    if (url.pathname === `/api/session/${session.id}/message`) return transcript("Recovered transcript")
  })
  await setup.ready
  await waitForHighlightedFrame(setup, (frame) => frame.includes("Preserved transcript"))
  reconnect = true
  setup.events.disconnect()
  await retried.promise
  await waitForHighlightedFrame(setup, (frame) => frame.includes("Recovered transcript"))
  expect(failures).toBe(2)
  expect(setup.captureCharFrame()).not.toContain("UnexpectedStatus")
})

test("a not-found response for another session does not close the current session", async () => {
  await using state = await tmpdir()
  let failing = false
  let attempts = 0
  const exhausted = Promise.withResolvers<void>()
  await using setup = await fixture(state.path, true, (url) => {
    if (!failing || url.pathname !== `/api/session/${session.id}`) return
    if (++attempts === 3) exhausted.resolve()
    return missing("ses_child")
  })
  await setup.ready
  await waitForHighlightedFrame(setup, (frame) => frame.includes("Preserved transcript"))
  failing = true
  setup.events.disconnect()
  await exhausted.promise
  await setup.waitForFrame((frame) => frame.includes("Session was removed"))
  expect(setup.captureCharFrame()).toContain("Preserved transcript")
})

test.each(["reconnect", "navigate"])("a stale sync error is ignored after %s", async (mode) => {
  await using state = await tmpdir()
  let holding = false
  let streams = 0
  const requested = Promise.withResolvers<void>()
  const connected = Promise.withResolvers<void>()
  const refreshed = Promise.withResolvers<void>()
  const delayed = Promise.withResolvers<Response>()
  await using setup = await fixture(state.path, true, (url) => {
    if (url.pathname === "/api/event" && ++streams === 3) connected.resolve()
    if (holding && url.pathname === `/api/session/${session.id}`) {
      requested.resolve()
      return delayed.promise
    }
    if (!holding && streams >= 3 && url.pathname === `/api/session/${session.id}`) refreshed.resolve()
    if (url.pathname === "/api/session/ses_other")
      return json({ data: { ...session, id: "ses_other", title: "Other" } })
    if (url.pathname === "/api/session/ses_other/message") return transcript("Other transcript")
    if (url.pathname === "/api/session/ses_other/inbox") return json({ data: [] })
  })
  try {
    await setup.ready
    await waitForHighlightedFrame(setup, (frame) => frame.includes("Preserved transcript"))
    holding = true
    setup.events.disconnect()
    await requested.promise
    if (mode === "reconnect") {
      setup.events.disconnect()
      await connected.promise
    }
    if (mode === "navigate") {
      setup.events.emit({
        id: "evt_select_other",
        created: 1,
        type: "tui.session.select",
        location: { directory },
        data: { sessionID: "ses_other" },
      })
      await waitForHighlightedFrame(setup, (frame) => frame.includes("Other transcript"))
    }
    holding = false
    delayed.resolve(missing(session.id))
    if (mode === "reconnect") await refreshed.promise
    await setup.waitForVisualIdle({ quietFrames: 3 })
    await waitForHighlightedFrame(setup, (frame) =>
      frame.includes(mode === "navigate" ? "Other transcript" : "Preserved transcript"),
    )
    expect(setup.captureCharFrame()).not.toContain("Session was removed")
    expect(setup.captureCharFrame()).not.toContain("UnexpectedStatus")
    expect((await Bun.file(path.join(state.path, "test/tui/tabs.json")).json()).global.tabs).toContainEqual({
      sessionID: session.id,
      title: session.title,
    })
  } finally {
    delayed.resolve(json({ data: session }))
  }
})
