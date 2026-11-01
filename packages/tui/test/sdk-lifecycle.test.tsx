/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { testRender, useRenderer } from "@opentui/solid"
import type { GlobalEvent } from "@opencode-ai/sdk/v2"
import { createSignal, onCleanup, Show, type Setter } from "solid-js"
import path from "node:path"
import { SDKProvider, useSDK, type EventSource } from "../src/context/sdk"
import { startTuiDiagnostics } from "../src/diagnostics"
import { tmpdir } from "./fixture/fixture"
import { createFetch, directory } from "./fixture/tui-sdk"

async function wait(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 2000
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("SDK lifecycle condition timed out")
    await Bun.sleep(10)
  }
}

function source(delayed = false) {
  const handlers = new Set<(event: GlobalEvent) => void>()
  const ready = Promise.withResolvers<void>()
  const state = { subscribed: 0, unsubscribed: 0 }
  return {
    state,
    release: () => ready.resolve(),
    source: {
      async subscribe(handler) {
        handlers.add(handler)
        state.subscribed++
        if (delayed) await ready.promise
        return () => {
          state.unsubscribed++
          handlers.delete(handler)
        }
      },
    } satisfies EventSource,
    emit() {
      for (const handler of handlers) {
        handler({
          directory,
          payload: { id: "evt_lifecycle", type: "vcs.branch.updated", properties: { branch: "synthetic" } },
        })
      }
    },
  }
}

async function mount(events: EventSource, file?: string) {
  const seen: number[] = []
  let toggle!: Setter<number | false>
  function Probe(props: { id: number }) {
    const sdk = useSDK()
    onCleanup(sdk.event.on("event", () => seen.push(props.id)))
    return <box />
  }
  const app = await testRender(() => {
    const [mounted, setMounted] = createSignal<number | false>(1)
    toggle = setMounted
    const diagnostics = file ? startTuiDiagnostics(useRenderer(), { file, intervalMs: 10 }) : undefined
    if (file && !diagnostics) throw new Error("Lifecycle diagnostics did not start")
    return (
      <Show when={mounted()} keyed>
        {(id) => (
          <SDKProvider
            url="http://fixture.invalid"
            events={events}
            fetch={createFetch().fetch}
            diagnostics={diagnostics}
          >
            <Probe id={id} />
          </SDKProvider>
        )}
      </Show>
    )
  })
  return { app, seen, toggle }
}

test("external SDK subscription unsubscribes exactly once after resolved subscription disposal", async () => {
  const events = source()
  const fixture = await mount(events.source)
  try {
    await wait(() => events.state.subscribed === 1)
    await Bun.sleep(0)
    fixture.toggle(false)
    await Bun.sleep(0)
    expect(events.state.unsubscribed).toBe(1)
    fixture.toggle(false)
    expect(events.state.unsubscribed).toBe(1)
  } finally {
    fixture.app.renderer.destroy()
  }
})

test("external SDK subscription unsubscribes when disposal precedes subscription resolution", async () => {
  const events = source(true)
  const fixture = await mount(events.source)
  try {
    await wait(() => events.state.subscribed === 1)
    fixture.toggle(false)
    expect(events.state.unsubscribed).toBe(0)
    events.release()
    await Bun.sleep(0)
    expect(events.state.unsubscribed).toBe(1)
  } finally {
    events.release()
    fixture.app.renderer.destroy()
  }
})

test("SDK remount keeps only the current subscription and observer", async () => {
  const events = source()
  const fixture = await mount(events.source)
  try {
    await wait(() => events.state.subscribed === 1)
    events.emit()
    await wait(() => fixture.seen.length === 1)
    fixture.toggle(2)
    await wait(() => events.state.subscribed === 2)
    events.emit()
    await wait(() => fixture.seen.length === 2)
    expect(fixture.seen).toEqual([1, 2])
    expect(events.state.subscribed - events.state.unsubscribed).toBe(1)
  } finally {
    fixture.app.renderer.destroy()
  }
})

for (const delayed of [false, true]) {
  test(`disposed SDK owner stops event and batch accounting${delayed ? " before subscription resolves" : ""}`, async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "sdk-lifecycle.jsonl")
    const events = source(delayed)
    const fixture = await mount(events.source, file)
    const counters = async () => JSON.parse((await Bun.file(file).text()).trim().split("\n").at(-1)!).counters
    try {
      await wait(() => events.state.subscribed === 1)
      events.emit()
      await wait(() => fixture.seen.length === 1)
      await wait(async () => (await counters()).batch.count === 1)
      fixture.toggle(false)
      await Bun.sleep(60)
      events.emit()
      events.emit()
      await Bun.sleep(80)
      expect(fixture.seen).toEqual([1])
      const row = await counters()
      console.log(
        JSON.stringify({
          mechanism: "disposed-sdk",
          event: row.event.count,
          batch: row.batch.count,
          seen: fixture.seen.length,
        }),
      )
      // A disposed owner must not accept events or recreate a batching timer.
      expect(row.event.count).toBe(1)
      expect(row.batch.count).toBe(1)
      events.release()
      await Bun.sleep(0)
      expect(events.state.unsubscribed).toBe(1)
    } finally {
      events.release()
      fixture.app.renderer.destroy()
    }
  })
}
