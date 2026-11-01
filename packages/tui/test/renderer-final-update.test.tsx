/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { createSignal } from "solid-js"

for (const resize of [false, true]) {
  test(
    resize
      ? "resize displays a final frame-microtask mutation"
      : "final frame-microtask mutation schedules its own frame",
    async () => {
      const [text, setText] = createSignal("BEFORE")
      const app = await testRender(() => <text>{text()}</text>, { width: 40, height: 5, useThread: false })
      const state = { mutations: 0, frame: 0, window: app.renderer.getSchedulerState() }
      try {
        await app.waitForFrame((frame) => frame.includes("BEFORE"))
        await app.renderer.idle()
        app.renderer.once("frame", () => {
          queueMicrotask(() => {
            state.mutations++
            state.frame = app.renderer.frameId
            state.window = app.renderer.getSchedulerState()
            setText("FINAL MICROTASK UPDATE")
          })
        })
        setText("TRIGGER")
        // Extra renders or UI mutations would mask a lost final request.
        await app.renderer.idle()
        expect(app.renderer.getSchedulerState()).toEqual({
          isRunning: false,
          isRendering: false,
          hasScheduledRender: false,
        })
        await Bun.sleep(100)
        expect(state.mutations).toBe(1)
        expect(text()).toBe("FINAL MICROTASK UPDATE")
        const before = app.captureCharFrame()
        if (resize) {
          app.resize(41, 5)
          await app.renderer.idle()
        }
        console.log(
          JSON.stringify({
            mechanism: "frame-microtask",
            resize,
            window: state.window,
            mutationFrame: state.frame,
            finalFrame: app.renderer.frameId,
            before: before.trim(),
            after: app.captureCharFrame().trim(),
            scheduler: app.renderer.getSchedulerState(),
          }),
        )
        expect(app.captureCharFrame()).toContain("FINAL MICROTASK UPDATE")
        expect(app.renderer.frameId).toBeGreaterThan(state.frame)
      } finally {
        app.renderer.destroy()
      }
    },
  )
}

test("burst requests coalesce while a synchronous frame mutation gets one follow-up", async () => {
  const [text, setText] = createSignal("BEFORE")
  const app = await testRender(() => <text>{text()}</text>, { width: 40, height: 5, useThread: false })
  try {
    await app.waitForFrame((frame) => frame.includes("BEFORE"))
    await app.renderer.idle()
    const before = app.renderer.frameId
    app.renderer.once("frame", () => setText("FINAL SYNC UPDATE"))
    for (const value of [1, 2, 3, 4, 5]) setText(`BURST ${value}`)
    await app.renderer.idle()
    expect(app.captureCharFrame()).toContain("FINAL SYNC UPDATE")
    expect(app.renderer.frameId - before).toBe(2)
    await Bun.sleep(100)
    expect(app.renderer.frameId - before).toBe(2)
  } finally {
    app.renderer.destroy()
  }
})

test("idle waits for successive frame-microtask updates without losing the newest activation", async () => {
  const [text, setText] = createSignal("BEFORE")
  const app = await testRender(() => <text>{text()}</text>, { width: 40, height: 5, useThread: false })
  const state = { mutations: 0 }
  try {
    await app.waitForFrame((frame) => frame.includes("BEFORE"))
    await app.renderer.idle()
    const before = app.renderer.frameId
    app.renderer.on("frame", () => {
      if (state.mutations === 3) return
      queueMicrotask(() => setText(`FINAL ${++state.mutations}`))
    })
    setText("TRIGGER")
    await app.renderer.idle()
    expect(state.mutations).toBe(3)
    expect(app.captureCharFrame()).toContain("FINAL 3")
    expect(app.renderer.frameId - before).toBe(4)
    expect(app.renderer.getSchedulerState()).toEqual({
      isRunning: false,
      isRendering: false,
      hasScheduledRender: false,
    })
  } finally {
    app.renderer.destroy()
  }
})
