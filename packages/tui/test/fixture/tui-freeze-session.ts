import type { GlobalEvent, Part } from "@opencode-ai/sdk/v2"
import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { Global } from "@opencode-ai/core/global"
import { Effect } from "effect"
import { TextareaRenderable } from "@opentui/core"
import { run } from "../../src/app"
import { openEditor } from "../../src/editor"
import { createTuiResolvedConfig } from "./tui-runtime"
import { createEventSource, createFetch, directory, json } from "./tui-sdk"

export async function runSessionProbe() {
  const events = createEventSource()
  const hydration = Promise.withResolvers<Response>()
  const state = {
    api: undefined as TuiPluginApi | undefined,
    hydrating: false,
    released: false,
    running: false,
    foreign: false,
    compaction: { run: 0, id: "", text: "", offset: 0, deltas: 0, seed: 0, done: false },
    delivery: { stopAfterPartial: false, blocked: false, dropped: 0 },
    submitted: { count: 0, text: "", messageID: "" },
    finite: {} as Record<string, number>,
    focused: undefined as boolean | undefined,
    sequence: 0,
    question: 0,
    handled: 0,
    writing: false,
    off: () => {},
    offSlots: () => {},
  }
  const sessions = ["a", "b", "c"].map((name) => ({
    id: `ses_fixture_${name}`,
    projectID: "proj_test",
    slug: `fixture-${name}`,
    title: `SESSION-${name.toUpperCase()}`,
    directory,
    version: "0.0.0-test",
    ...(name === "c" ? { parentID: "ses_fixture_a" } : {}),
    time: { created: 1, updated: name === "a" ? 3 : 2 },
  }))
  const message = (sessionID: string) => ({
    id: `msg_${sessionID}`,
    sessionID,
    role: "assistant" as const,
    agent: "build",
    modelID: "fixture",
    providerID: "fixture",
    mode: "build",
    parentID: "msg_user",
    path: { cwd: directory, root: directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, completed: 2 },
  })
  const part = (sessionID: string, text: string): Part => ({
    id: `prt_${sessionID}`,
    messageID: message(sessionID).id,
    sessionID,
    type: "text",
    text,
  })
  const emit = (payload: GlobalEvent["payload"]) => {
    // Deliberate selected-Session transport loss validates the detector, not the incident's cause.
    if (
      state.delivery.blocked &&
      "properties" in payload &&
      "sessionID" in payload.properties &&
      payload.properties.sessionID === sessions[0].id
    ) {
      state.delivery.dropped++
      return
    }
    events.emit({ directory, project: "proj_test", payload })
  }
  const update = (sessionID: string, text: string) => {
    emit({
      id: `evt_message_${++state.sequence}`,
      type: "message.updated",
      properties: { sessionID, info: message(sessionID) },
    })
    emit({
      id: `evt_part_${++state.sequence}`,
      type: "message.part.updated",
      properties: { sessionID, time: Date.now(), part: part(sessionID, text) },
    })
  }
  const turn = (sessionID: string, id: string, created: number, text: string) => {
    const info = { ...message(sessionID), id, time: { created } }
    emit({ id: `evt_${++state.sequence}`, type: "message.updated", properties: { sessionID, info } })
    emit({
      id: `evt_${++state.sequence}`,
      type: "message.part.updated",
      properties: { sessionID, time: Date.now(), part: { ...part(sessionID, text), id: `prt_${id}`, messageID: id } },
    })
    emit({
      id: `evt_${++state.sequence}`,
      type: "message.updated",
      properties: { sessionID, info: { ...info, time: { created, completed: created + 1 } } },
    })
  }
  const finite = (sessionID: string, count: number) => {
    state.running = false
    if (!state.finite[sessionID]) {
      state.api?.state.session
        .messages(sessionID)
        .slice()
        .forEach((info) => {
          emit({
            id: `evt_${++state.sequence}`,
            type: "message.removed",
            properties: { sessionID, messageID: info.id },
          })
        })
    }
    Array.from({ length: count - (state.finite[sessionID] ?? 0) }, (_, index) => {
      const number = (state.finite[sessionID] ?? 0) + index + 1
      turn(
        sessionID,
        `msg_finite_${sessionID}_${String(number).padStart(3, "0")}`,
        1000 + number,
        `FINITE ${count} TURN ${number}`,
      )
    })
    state.finite[sessionID] = count
  }
  const compact = (seed: number, stopAfterPartial = false) => {
    state.foreign = false
    state.delivery = { stopAfterPartial, blocked: false, dropped: 0 }
    state.finite[sessions[0].id] = 0
    finite(sessions[0].id, seed)
    const run = state.compaction.run + 1
    state.compaction = {
      run,
      id: `msg_compaction_${run}`,
      text:
        `# Synthetic compaction ${run}\n\n` +
        "## Retained context\n\nSynthetic decisions, verification, and remaining work. **No private history or provider work.**\n\n".repeat(
          600,
        ) +
        `\nCOMPACTION END ${run}`,
      offset: 0,
      deltas: 0,
      seed,
      done: false,
    }
    emit({
      id: `evt_${++state.sequence}`,
      type: "message.updated",
      properties: {
        sessionID: sessions[0].id,
        info: {
          ...message(sessions[0].id),
          id: state.compaction.id,
          agent: "compaction",
          mode: "compaction",
          summary: true,
          time: { created: 10000 + run * 1000 },
        },
      },
    })
    emit({
      id: `evt_${++state.sequence}`,
      type: "message.part.updated",
      properties: {
        sessionID: sessions[0].id,
        time: Date.now(),
        part: { ...part(sessions[0].id, ""), id: `prt_${state.compaction.id}`, messageID: state.compaction.id },
      },
    })
  }
  const model = {
    id: "fixture",
    name: "Fixture",
    providerID: "fixture",
    release_date: "2026-01-01",
    status: "active",
    capabilities: { temperature: true, reasoning: true, attachment: false, toolcall: true },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 100000, output: 1000 },
    options: {},
    headers: {},
  }
  const providers = [
    { id: "fixture", name: "Fixture", source: "config", env: [], options: {}, models: { fixture: model } },
  ]
  const calls = createFetch(async (url, input, init) => {
    if (url.pathname === "/session") return json(sessions)
    if (url.pathname === "/agent") return json([{ name: "build", mode: "primary", hidden: false, permission: [] }])
    if (url.pathname === "/config/providers") return json({ providers, default: { fixture: "fixture" } })
    if (url.pathname === "/provider")
      return json({ all: providers, default: { fixture: "fixture" }, connected: ["fixture"] })
    const session = sessions.find((session) => url.pathname.startsWith(`/session/${session.id}`))
    if (!session) return
    if (url.pathname === `/session/${session.id}`) return json(session)
    if (url.pathname.endsWith("/message")) {
      const request = input instanceof Request ? input : new Request(input, init)
      if (request.method === "POST") {
        const body = (await request.json()) as { parts: { type: string; text?: string }[] }
        state.submitted = {
          count: state.submitted.count + 1,
          text: body.parts
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("\n"),
          messageID: `msg_submitted_${state.compaction.run}`,
        }
        const info = {
          id: state.submitted.messageID,
          sessionID: session.id,
          role: "user" as const,
          agent: "build",
          model: { providerID: "fixture", modelID: "fixture" },
          time: { created: 10010 + state.compaction.run * 1000 },
        }
        emit({ id: `evt_${++state.sequence}`, type: "message.updated", properties: { sessionID: session.id, info } })
        emit({
          id: `evt_${++state.sequence}`,
          type: "message.part.updated",
          properties: {
            sessionID: session.id,
            time: Date.now(),
            part: { ...part(session.id, state.submitted.text), id: `prt_${info.id}`, messageID: info.id },
          },
        })
        turn(session.id, `msg_submit_reply_${state.compaction.run}`, info.time.created + 1, "SYNTHETIC SUBMIT ACCEPTED")
        return json({ info, parts: [] })
      }
      if (session.id === sessions[0].id && !state.released) {
        state.hydrating = true
        return hydration.promise
      }
      return json([{ info: message(session.id), parts: [part(session.id, "SECOND SESSION")] }])
    }
    if (url.pathname.endsWith("/todo") || url.pathname.endsWith("/diff")) return json([])
  }, events)
  const timer = setInterval(async () => {
    const api = state.api
    if (!api || state.writing) return
    state.writing = true
    try {
      const control = await Bun.file("session-control.json")
        .json()
        .catch(() => undefined)
      if (control && control.id > state.handled) {
        state.handled = control.id
        api.keymap.dispatchCommand(control.command)
      }
      const selected = api.state.selection().sessionID
      if (state.running && selected) {
        update(selected, `LIVE ${++state.sequence} ${selected} selectable fixture output`)
        if (selected === sessions[1].id) update(sessions[0].id, "BACKGROUND SESSION A")
      }
      if (state.foreign) {
        turn(sessions[2].id, `msg_finite_${sessions[2].id}_101`, 1101, `FOREIGN ${state.sequence}`)
      }
      if (state.compaction.id && !state.compaction.done) {
        const compaction = state.compaction
        if (state.delivery.stopAfterPartial && compaction.offset >= compaction.text.length / 2) {
          state.delivery.blocked = true
          state.foreign = true
        }
        const delta = compaction.text.slice(compaction.offset, compaction.offset + 256)
        compaction.offset += delta.length
        compaction.deltas++
        emit({
          id: `evt_${++state.sequence}`,
          type: "message.part.delta",
          properties: {
            sessionID: sessions[0].id,
            messageID: compaction.id,
            partID: `prt_${compaction.id}`,
            field: "text",
            delta,
          },
        })
        if (compaction.offset === compaction.text.length) {
          emit({
            id: `evt_${++state.sequence}`,
            type: "message.part.updated",
            properties: {
              sessionID: sessions[0].id,
              time: Date.now(),
              part: {
                ...part(sessions[0].id, compaction.text),
                id: `prt_${compaction.id}`,
                messageID: compaction.id,
              },
            },
          })
          emit({
            id: `evt_${++state.sequence}`,
            type: "message.updated",
            properties: {
              sessionID: sessions[0].id,
              info: {
                ...message(sessions[0].id),
                id: compaction.id,
                agent: "compaction",
                mode: "compaction",
                summary: true,
                finish: "stop",
                time: { created: 10000 + compaction.run * 1000, completed: 10001 + compaction.run * 1000 },
              },
            },
          })
          turn(
            sessions[0].id,
            `msg_followup_${compaction.run}`,
            10002 + compaction.run * 1000,
            `AFTER COMPACTION ${compaction.run}`,
          )
          compaction.done = true
        }
      }
      await Bun.write(
        "session-state.json",
        JSON.stringify({
          pid: process.pid,
          hydrating: state.hydrating,
          released: state.released,
          hydrated: api.state.session.messages(sessions[0].id).some((message) => message.id === "msg_hydrated"),
          focused: state.focused,
          selection: api.renderer.getSelection() !== null,
          useThread: api.renderer.useThread,
          mode: api.mode.current(),
          selected,
          sequence: state.sequence,
          question: state.question,
          handled: state.handled,
          running: state.running,
          foreign: state.foreign,
          delivery: state.delivery,
          compaction: {
            run: state.compaction.run,
            seed: state.compaction.seed,
            expectedLength: state.compaction.text.length,
            producedLength: state.compaction.offset,
            deltas: state.compaction.deltas,
            done: state.compaction.done,
            storedLength: api.state.part(state.compaction.id).find((part) => part.type === "text")?.text.length ?? 0,
            exact: api.state
              .part(state.compaction.id)
              .some((part) => part.type === "text" && part.text === state.compaction.text),
          },
          submitted: {
            ...state.submitted,
            exact: api.state
              .part(state.submitted.messageID)
              .some((part) => part.type === "text" && part.text === state.submitted.text),
          },
          questions: selected ? api.state.session.question(selected).map((question) => question.id) : [],
          messages: sessions.map((session) => {
            const messages = api.state.session.messages(session.id)
            const last = messages.at(-1)
            return {
              id: session.id,
              count: messages.length,
              first: messages[0]?.id,
              last: last?.id,
              completed: last?.role === "assistant" && last.time.completed !== undefined,
              oldestParts: api.state.part(`msg_finite_${session.id}_001`).length,
            }
          }),
          promptRegistered: api.keymap.getCommands().some((command) => command.name === "prompt.submit"),
          promptFocused: api.renderer.currentFocusedEditor instanceof TextareaRenderable,
          draft: api.renderer.currentFocusedEditor?.plainText,
          paletteBindings:
            api.keymap
              .getCommandBindings({ visibility: "active", commands: ["command.palette.show"] })
              .get("command.palette.show")?.length ?? 0,
        }),
      )
    } finally {
      state.writing = false
    }
  }, 50)
  const stop = () => state.api?.renderer.destroy()
  const focus = () => {
    state.focused = true
  }
  const blur = () => {
    state.focused = false
  }
  process.once("SIGTERM", stop)
  try {
    await Effect.runPromise(
      run({
        url: "http://fixture.invalid",
        directory,
        args: { sessionID: sessions[0].id },
        config: createTuiResolvedConfig({ plugin_enabled: {}, attention: { enabled: false } }),
        fetch: calls.fetch,
        events: events.source,
        pluginHost: {
          async start(input) {
            const api = input.api
            state.api = api
            state.offSlots = input.runtime.setupSlots(api).dispose
            api.renderer.useThread = process.argv[2] === "threaded"
            api.renderer.on("focus", focus)
            api.renderer.on("blur", blur)
            state.off = api.keymap.registerLayer({
              commands: [
                ...[0, 100].map((seed) => ({ name: `fixture.compaction.${seed}`, run: () => compact(seed) })),
                { name: "fixture.compaction.blocked", run: () => compact(100, true) },
                ...[99, 100, 101].flatMap((count) => [
                  { name: `fixture.finite.${count}`, run: () => finite(sessions[0].id, count) },
                  { name: `fixture.child.${count}`, run: () => finite(sessions[2].id, count) },
                ]),
                {
                  name: "fixture.final",
                  run: () => turn(sessions[0].id, "msg_final_parent", 2000, "FINAL SELECTED TEXT"),
                },
                {
                  name: "fixture.foreign",
                  run: () => {
                    state.foreign = true
                  },
                },
                {
                  name: "fixture.silent",
                  run: () => {
                    state.foreign = false
                  },
                },
                { name: "fixture.live", run: () => update(sessions[0].id, "LIVE hydration") },
                {
                  name: "fixture.release",
                  run() {
                    state.released = true
                    hydration.resolve(
                      json([
                        {
                          info: {
                            id: "msg_hydrated",
                            sessionID: sessions[0].id,
                            role: "user",
                            agent: "build",
                            model: { providerID: "fixture", modelID: "fixture" },
                            time: { created: 0 },
                          },
                          parts: [],
                        },
                        { info: message(sessions[0].id), parts: [part(sessions[0].id, "STALE hydration")] },
                      ]),
                    )
                  },
                },
                {
                  name: "fixture.start",
                  run: () => {
                    state.running = true
                  },
                },
                {
                  name: "fixture.question",
                  run() {
                    const sessionID = api.state.selection().sessionID
                    if (!sessionID) throw new Error("No selected fixture Session")
                    emit({
                      id: `evt_question_${++state.sequence}`,
                      type: "question.asked",
                      properties: {
                        id: `que_fixture_${++state.question}`,
                        sessionID,
                        questions: [
                          {
                            header: "Fixture question",
                            question: `VISIBLE QUESTION ${state.question}`,
                            options: [{ label: "Continue", description: "Synthetic choice" }],
                          },
                        ],
                      },
                    })
                  },
                },
                {
                  name: "fixture.settle",
                  run() {
                    const sessionID = api.state.selection().sessionID
                    if (!sessionID) throw new Error("No selected fixture Session")
                    emit({
                      id: `evt_settle_${++state.sequence}`,
                      type: "question.replied",
                      properties: { sessionID, requestID: `que_fixture_${state.question}`, answers: [["Continue"]] },
                    })
                  },
                },
                {
                  name: "fixture.switch",
                  run() {
                    const next = api.state.selection().sessionID === sessions[0].id ? sessions[1] : sessions[0]
                    api.route.navigate("session", { sessionID: next.id })
                  },
                },
                { name: "fixture.selection", run: () => api.renderer.clearSelection() },
                {
                  name: "fixture.editor",
                  run: () => {
                    void openEditor({ value: "synthetic fixture", renderer: api.renderer })
                  },
                },
              ],
            })
          },
          async dispose() {
            state.off()
            state.offSlots()
            state.api?.renderer.off("focus", focus)
            state.api?.renderer.off("blur", blur)
          },
        },
      }).pipe(Effect.provide(AppNodeBuilder.build(Global.node))),
    )
  } finally {
    clearInterval(timer)
    process.off("SIGTERM", stop)
  }
}
