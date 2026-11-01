/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import type { GlobalEvent, PermissionRequest } from "@opencode-ai/sdk/v2"
import { tmpdir } from "../../../fixture/fixture"
import { directory, json, mount, wait } from "./sync-fixture"

const request: PermissionRequest = {
  id: "per_pending",
  sessionID: "ses_child",
  permission: "read",
  patterns: ["manual-fallback-fixture"],
  always: [],
  metadata: {},
}

function event(payload: GlobalEvent["payload"]): GlobalEvent {
  return { directory, project: "proj_test", payload }
}

test("bootstrap restores a pre-existing child permission without an asked event", async () => {
  await using tmp = await tmpdir()
  await Bun.write(`${tmp.path}/kv.json`, "{}")
  const { app, sync } = await mount((url) => {
    if (url.pathname === "/permission") return json([request])
    if (url.pathname === "/session")
      return json([
        { id: "ses_parent", directory, title: "parent", time: { created: 1, updated: 1 } },
        { id: "ses_child", parentID: "ses_parent", directory, title: "child", time: { created: 1, updated: 1 } },
      ])
  }, tmp.path)
  try {
    expect(sync.session.get("ses_child")?.parentID).toBe("ses_parent")
    expect(sync.data.permission.ses_child).toEqual([request])
  } finally {
    app.renderer.destroy()
  }
})

test("live asks and replies win over a delayed permission snapshot", async () => {
  await using tmp = await tmpdir()
  await Bun.write(`${tmp.path}/kv.json`, "{}")
  const response = Promise.withResolvers<Response>()
  let requested = false
  const replies: string[] = []
  const { app, sync, emit } = await mount(
    (url) => {
      if (url.pathname.endsWith("/reply")) {
        replies.push(url.pathname)
        return json(true)
      }
      if (url.pathname === "/permission") {
        requested = true
        return response.promise
      }
    },
    tmp.path,
    false,
  )
  const live = { ...request, id: "per_live" }
  const updated = { ...request, id: "per_updated", metadata: { title: "new" } }
  try {
    await wait(() => requested)
    emit(
      event({
        id: "evt_reply",
        type: "permission.replied",
        properties: {
          sessionID: request.sessionID,
          requestID: request.id,
          reply: "once",
        },
      }),
    )
    emit(event({ id: "evt_update", type: "permission.asked", properties: updated }))
    emit(event({ id: "evt_live", type: "permission.asked", properties: live }))
    await wait(() => sync.data.permission.ses_child?.length === 2)
    response.resolve(json([request, { ...updated, metadata: { title: "old" } }, live]))
    await wait(() => sync.status === "complete")
    expect(sync.data.permission.ses_child).toEqual([live, updated])
    expect(replies).toEqual([])
  } finally {
    response.resolve(json([]))
    app.renderer.destroy()
  }
})

test.each([false, true])(
  "empty or failed permission hydration preserves live requests (failure=%s)",
  async (failure) => {
    await using tmp = await tmpdir()
    await Bun.write(`${tmp.path}/kv.json`, "{}")
    const response = Promise.withResolvers<Response>()
    let requested = false
    const replies: string[] = []
    const { app, sync, emit, toast } = await mount(
      (url) => {
        if (url.pathname.endsWith("/reply")) {
          replies.push(url.pathname)
          return json(true)
        }
        if (url.pathname === "/permission") {
          requested = true
          return response.promise
        }
      },
      tmp.path,
      false,
    )
    try {
      await wait(() => requested)
      emit(event({ id: "evt_live", type: "permission.asked", properties: request }))
      await wait(() => sync.data.permission.ses_child?.length === 1)
      response.resolve(failure ? json({ error: "fixture unavailable" }, { status: 503 }) : json([]))
      await wait(() => sync.status === "complete")
      expect(sync.data.permission.ses_child).toEqual([request])
      expect(replies).toEqual([])
      if (failure) expect(toast.currentToast?.title).toBe("Pending permissions could not be restored")
      if (!failure) expect(toast.currentToast).toBeNull()
    } finally {
      response.resolve(json([]))
      app.renderer.destroy()
    }
  },
)

test.each([false, true])("disposed hydration does not update state or notify (failure=%s)", async (failure) => {
  await using tmp = await tmpdir()
  await Bun.write(`${tmp.path}/kv.json`, "{}")
  const response = Promise.withResolvers<Response>()
  let requested = false
  const { app, sync, toast } = await mount(
    (url) => {
      if (url.pathname === "/permission") {
        requested = true
        return response.promise
      }
    },
    tmp.path,
    false,
  )
  await wait(() => requested)
  app.renderer.destroy()
  response.resolve(failure ? json({}, { status: 503 }) : json([request]))
  await Bun.sleep(50)
  expect(sync.data.permission.ses_child).toBeUndefined()
  expect(toast.currentToast).toBeNull()
})

test("superseded bootstrap cannot restore an older permission snapshot", async () => {
  await using tmp = await tmpdir()
  await Bun.write(`${tmp.path}/kv.json`, "{}")
  const first = Promise.withResolvers<Response>()
  let calls = 0
  const current = { ...request, id: "per_current" }
  const { app, sync, emit } = await mount(
    (url) => {
      if (url.pathname === "/permission") return ++calls === 1 ? first.promise : json([current])
    },
    tmp.path,
    false,
  )
  try {
    await wait(() => calls === 1)
    emit(event({ id: "evt_disposed", type: "server.instance.disposed", properties: { directory } }))
    await wait(() => sync.data.permission.ses_child?.[0]?.id === current.id)
    first.resolve(json([request]))
    await wait(() => sync.status === "complete")
    await Bun.sleep(30)
    expect(sync.data.permission.ses_child).toEqual([current])
  } finally {
    first.resolve(json([]))
    app.renderer.destroy()
  }
})
