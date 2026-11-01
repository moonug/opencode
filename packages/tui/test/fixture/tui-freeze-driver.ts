import { mkdtemp, mkdir, readdir } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const mode = process.argv[2]
if (mode !== "threaded" && mode !== "unthreaded") throw new Error("Use threaded or unthreaded")
const directory = await mkdtemp(path.join(os.tmpdir(), "opencode-freeze-probe-"))
const diagnosticDirectory = path.join(directory, "tui-diagnostics")
const socket = `opencode-freeze-${process.pid}`
const target = "fixture:0.0"
const child = { pid: undefined as number | undefined }
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith("AGTERM_") && !key.startsWith("OPENCODE_") && key !== "VISUAL",
    ),
  ),
  HOME: directory,
  XDG_CONFIG_HOME: path.join(directory, "config"),
  XDG_DATA_HOME: path.join(directory, "data"),
  XDG_STATE_HOME: path.join(directory, "state"),
  XDG_CACHE_HOME: path.join(directory, "cache"),
  EDITOR: "/usr/bin/true",
  OPENCODE_EXPERIMENTAL_DISABLE_COPY_ON_SELECT: "1",
  TERM: "xterm-256color",
}
await mkdir(path.join(directory, "state"))
await Bun.write(path.join(directory, "kv.json"), "{}")

function tmux(...args: string[]) {
  const result = Bun.spawnSync(["tmux", "-L", socket, ...args], { env, stdout: "pipe", stderr: "pipe" })
  if (result.exitCode !== 0) throw new Error(`tmux ${args[0]}: ${result.stderr.toString()}`)
  return result.stdout.toString()
}

function capture() {
  return tmux("capture-pane", "-p", "-t", target)
}

async function waitFor(check: () => boolean | Promise<boolean>, label: string, timeout = 5000) {
  const deadline = Date.now() + timeout
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`TUI assertion failed: ${label}`)
    await Bun.sleep(50)
  }
}

async function progress(label = "BACKEND") {
  const pattern = new RegExp(`${label} (\\d+)`)
  const before = capture().match(pattern)?.[1]
  await waitFor(() => {
    const next = capture().match(pattern)?.[1]
    return next !== undefined && next !== before
  }, "backend update must appear on screen")
}

async function snapshot() {
  const files = await readdir(diagnosticDirectory)
  if (files.length !== 1) throw new Error(`Expected one automatic diagnostic log, found ${files.length}`)
  const text = await Bun.file(path.join(diagnosticDirectory, files[0])).text()
  return JSON.parse(text.trim().split("\n").at(-1) ?? "{}")
}

async function palette(label = "BACKEND") {
  tmux("send-keys", "-t", target, "C-p")
  await waitFor(() => capture().includes("Commands"), "Ctrl+P must display the command palette")
  tmux("send-keys", "-t", target, "Escape")
  await waitFor(() => !capture().includes("Commands"), "Escape must close the command palette")
  await progress(label)
}

async function preserveEvidence() {
  await Bun.write(path.join(directory, "screen.txt"), capture())
  if (process.platform !== "darwin") return
  const row = await snapshot()
  const sample = Bun.spawn(["sample", String(row.pid), "1", "-file", path.join(directory, "sample.txt")], {
    stdout: "ignore",
    stderr: "ignore",
  })
  await sample.exited
}

if (process.argv[3] !== "session") {
  try {
    tmux(
      "-f",
      "/dev/null",
      "new-session",
      "-d",
      "-s",
      "fixture",
      "-x",
      "110",
      "-y",
      "40",
      "-c",
      directory,
      process.execPath,
      "--preload",
      fileURLToPath(import.meta.resolve("@opentui/solid/preload")),
      fileURLToPath(new URL("./tui-freeze.tsx", import.meta.url)),
      mode,
    )
    child.pid = Number(tmux("display-message", "-p", "-t", target, "#{pane_pid}").trim())
    await waitFor(() => capture().includes("BACKEND"), "fixture startup")
    const deadline = Date.now() + 30000
    while (Date.now() < deadline) await progress()
    await palette()

    tmux("resize-window", "-t", "fixture:0", "-x", "91", "-y", "25")
    await progress()
    await palette()

    tmux("send-keys", "-t", target, "-l", "\x1b[O")
    await waitFor(async () => (await snapshot()).focused === false, "blur must reach the renderer")
    await progress()
    tmux("send-keys", "-t", target, "-l", "\x1b[I")
    await waitFor(async () => (await snapshot()).focused === true, "focus must reach the renderer")
    await palette()

    tmux("new-window", "-d", "-t", "fixture:1", "-n", "hidden-check", "/bin/sleep", "30")
    tmux("select-window", "-t", "fixture:1")
    await progress()
    tmux("select-window", "-t", "fixture:0")
    await palette()

    tmux("send-keys", "-t", target, "-l", "\x1b[<0;3;2M\x1b[<32;20;2M\x1b[<0;20;2m")
    await waitFor(async () => (await snapshot()).renderer.selection === true, "selection must reach the renderer")
    await progress()
    tmux("send-keys", "-t", target, "C-l")
    await waitFor(async () => (await snapshot()).renderer.selection === false, "fixture selection must clear")
    await palette()

    tmux("send-keys", "-t", target, "C-e")
    await progress()
    await palette()

    // Deliberately hold one frame callback forever. This validates the detector, not the original incident.
    tmux("send-keys", "-t", target, "C-f")
    await waitFor(async () => (await snapshot()).renderer.isRendering === true, "negative control must hold a frame")
    const before = await snapshot()
    const screen = capture()
    tmux("send-keys", "-t", target, "C-p")
    await waitFor(
      async () => (await snapshot()).counters.palette.count > before.counters.palette.count,
      "negative control must still dispatch Ctrl+P",
    )
    await waitFor(
      async () => (await snapshot()).counters.event.count > before.counters.event.count + 10,
      "negative control must keep receiving backend events",
    )
    if (capture() !== screen || capture().includes("Commands"))
      throw new Error("Negative control did not freeze the screen")
    const after = await snapshot()
    if (after.counters.frame.count !== before.counters.frame.count) throw new Error("Negative control rendered a frame")
    await preserveEvidence()
    console.log(JSON.stringify({ mode, result: "passed", negativeControl: "detected", directory }))
  } catch (error) {
    await preserveEvidence().catch(() => {})
    console.error(`Fixture artifacts retained at ${directory}`)
    throw error
  } finally {
    if (child.pid) {
      try {
        process.kill(child.pid, "SIGTERM")
      } catch {}
    }
    Bun.spawnSync(["tmux", "-L", socket, "kill-server"], { env, stdout: "ignore", stderr: "ignore" })
  }
}

async function sessionState() {
  return Bun.file(path.join(directory, "session-state.json"))
    .json()
    .catch(() => undefined)
}

async function sessionSnapshot() {
  const logs = path.join(directory, "data", "opencode", "log", "tui-diagnostics")
  const files = await readdir(logs)
  if (files.length !== 1) throw new Error(`Expected one Session diagnostic log, found ${files.length}`)
  const text = await Bun.file(path.join(logs, files[0])).text()
  if (text.includes("ses_fixture_") || text.includes("LIVE "))
    throw new Error("Session content leaked into diagnostics")
  return JSON.parse(text.trim().split("\n").at(-1) ?? "{}")
}

let controlID = 0
async function control(command: string) {
  const id = ++controlID
  await Bun.write(path.join(directory, "session-control.json"), JSON.stringify({ id, command }))
  await waitFor(async () => (await sessionState())?.handled === id, `fixture command ${command}`)
}

async function prompt() {
  await waitFor(async () => {
    const state = await sessionState()
    return state?.promptRegistered && state.promptFocused
  }, "normal Prompt must be registered and focused")
  tmux("send-keys", "-t", target, "-l", "SYNTHETIC DRAFT")
  await waitFor(async () => (await sessionState())?.draft === "SYNTHETIC DRAFT", "Prompt must accept an unsent draft")
  await waitFor(() => capture().includes("SYNTHETIC DRAFT"), "draft must be visible in Prompt")
  await control("prompt.clear")
  await waitFor(async () => (await sessionState())?.draft === "", "Prompt must clear without submission")
}

async function compactionVisible(run: number, question?: number) {
  const state = await sessionState()
  if (state?.compaction.run !== run || !state.compaction.done || !state.compaction.exact) return false
  if (question !== undefined) {
    return (
      state.questions.includes(`que_fixture_${question}`) &&
      state.mode === "question" &&
      capture().includes(`VISIBLE QUESTION ${question}`)
    )
  }
  return capture().includes(`COMPACTION END ${run}`) && capture().includes(`AFTER COMPACTION ${run}`)
}

try {
  tmux(
    "-f",
    "/dev/null",
    "new-session",
    "-d",
    "-s",
    "fixture",
    "-x",
    "110",
    "-y",
    "40",
    "-c",
    directory,
    process.execPath,
    "--preload",
    fileURLToPath(import.meta.resolve("@opentui/solid/preload")),
    fileURLToPath(new URL("./tui-freeze.tsx", import.meta.url)),
    mode,
    "session",
  )
  child.pid = Number(tmux("display-message", "-p", "-t", target, "#{pane_pid}").trim())
  await waitFor(async () => (await sessionState())?.hydrating === true, "real Session hydration must start", 30000)
  if ((await sessionState())?.useThread !== (mode === "threaded")) throw new Error("Incorrect native render mode")
  await control("fixture.live")
  await waitFor(() => capture().includes("LIVE hydration"), "live text must render before hydration completes")
  await control("fixture.release")
  await waitFor(async () => (await sessionState())?.hydrated === true, "stale hydration response must be applied")
  if (!capture().includes("LIVE hydration") || capture().includes("STALE hydration")) {
    throw new Error("Stale hydration overwrote the live view")
  }
  await control("fixture.start")
  await progress("LIVE")
  await prompt()

  const deadline = Date.now() + 30000
  while (Date.now() < deadline) await progress("LIVE")
  const boundary = await sessionSnapshot()
  if (
    boundary.counters.store.count === 0 ||
    boundary.counters.view.count === 0 ||
    boundary.counters.request.count === 0
  ) {
    throw new Error("Real Session diagnostic boundaries did not observe live updates")
  }
  if (boundary.projection.storeOwner !== boundary.projection.viewOwner || boundary.projection.activeStores !== 1) {
    throw new Error("Real Session diagnostic owner mismatch")
  }
  await palette("LIVE")
  for (let question = 1; question <= 3; question++) {
    await control("fixture.question")
    await waitFor(
      () => capture().includes(`VISIBLE QUESTION ${question}`),
      "question must appear in the real Session view",
    )
    await waitFor(
      async () => (await sessionState())?.mode === "question",
      "mounted question must activate question mode",
    )
    await waitFor(
      async () => {
        const row = await sessionSnapshot()
        return row.projection.question && row.keymap.mode === "question" && row.keymap.paletteBindings === 0
      },
      "diagnostics must correlate mounted question and mode",
      10000,
    )
    tmux("send-keys", "-t", target, "C-p")
    await progress("LIVE")
    if (capture().includes("Commands")) throw new Error("Base-mode Ctrl+P opened over a question")
    if ((await sessionState())?.paletteBindings !== 0) throw new Error("Base-mode binding stayed active under question")
    await control("fixture.settle")
    await waitFor(() => !capture().includes("VISIBLE QUESTION"), "settled question must leave the view")
    await waitFor(async () => (await sessionState())?.mode === "base", "settled question must restore base mode")
    await prompt()
    await palette("LIVE")
  }

  for (const session of ["b", "a", "b", "a"]) {
    await control("fixture.switch")
    await waitFor(
      async () => (await sessionState())?.selected === `ses_fixture_${session}`,
      "Session route must change",
    )
    await progress("LIVE")
    if (!capture().includes(`ses_fixture_${session}`)) throw new Error("Wrong Session rendered after route change")
    await palette("LIVE")
  }
  tmux("resize-window", "-t", "fixture:0", "-x", "91", "-y", "25")
  await progress("LIVE")
  await palette("LIVE")
  tmux("send-keys", "-t", target, "-l", "\x1b[O")
  await waitFor(async () => (await sessionState())?.focused === false, "real App must receive blur")
  await progress("LIVE")
  tmux("send-keys", "-t", target, "-l", "\x1b[I")
  await waitFor(async () => (await sessionState())?.focused === true, "real App must receive focus")
  await palette("LIVE")
  tmux("new-window", "-d", "-t", "fixture:1", "-n", "hidden-session", "/bin/sleep", "30")
  tmux("select-window", "-t", "fixture:1")
  await progress("LIVE")
  tmux("select-window", "-t", "fixture:0")
  await palette("LIVE")
  tmux("send-keys", "-t", target, "-l", "\x1b[<0;6;3M\x1b[<32;20;3M\x1b[<0;20;3m")
  await waitFor(async () => (await sessionState())?.selection === true, "real App must receive selection")
  await progress("LIVE")
  await control("fixture.selection")
  await waitFor(async () => (await sessionState())?.selection === false, "real App selection must clear")
  await palette("LIVE")
  await control("fixture.editor")
  await progress("LIVE")
  await palette("LIVE")

  for (const count of [99, 100, 101]) {
    await control(`fixture.finite.${count}`)
    await waitFor(async () => {
      const state = await sessionState()
      const messages = state?.messages.find((row: { id: string }) => row.id === "ses_fixture_a")
      return (
        messages?.count === Math.min(count, 100) &&
        messages.last.endsWith(`_${String(count).padStart(3, "0")}`) &&
        messages.completed
      )
    }, `selected ${count}-message sequence must finish with bounded history`)
    await waitFor(
      () => capture().includes(`FINITE ${count} TURN ${count}`),
      "last finite turn must render without input",
    )
    if (count === 101) {
      const messages = (await sessionState()).messages[0]
      if (!messages.first.endsWith("_002") || messages.oldestParts !== 0) {
        throw new Error("Mounted history did not evict the oldest message and its parts")
      }
    }
    await Bun.sleep(250)
  }
  for (const count of [99, 100, 101]) {
    await control(`fixture.child.${count}`)
    await waitFor(async () => {
      const messages = (await sessionState())?.messages[2]
      return (
        messages?.count === Math.min(count, 100) &&
        messages.last.endsWith(`_${String(count).padStart(3, "0")}`) &&
        messages.completed &&
        (count !== 101 || (messages.first.endsWith("_002") && messages.oldestParts === 0))
      )
    }, `background child ${count}-message sequence must finish`)
    if (!capture().includes("FINITE 101 TURN 101")) throw new Error("Background child replaced selected transcript")
  }
  await control("fixture.final")
  await waitFor(() => capture().includes("FINAL SELECTED TEXT"), "final parent text must render after child eviction")
  const silent = (await sessionState()).sequence
  await Bun.sleep(6000)
  if ((await sessionState()).sequence !== silent) throw new Error("Selected-text silence control emitted events")
  if (!capture().includes("FINAL SELECTED TEXT")) throw new Error("Final parent text disappeared during silence")
  await Bun.write(path.join(directory, "finite-silent.json"), JSON.stringify(await sessionSnapshot(), null, 2))
  await control("fixture.foreign")
  await waitFor(async () => (await sessionState()).sequence > silent + 6, "foreign-only traffic must continue")
  if (!capture().includes("FINAL SELECTED TEXT")) throw new Error("Foreign traffic hid the final parent text")
  await control("fixture.question")
  await waitFor(() => capture().includes("VISIBLE QUESTION 4"), "final question must render with foreign-only traffic")
  await Bun.sleep(6000)
  if (!capture().includes("VISIBLE QUESTION 4")) throw new Error("Question disappeared under foreign-only traffic")
  await Bun.write(path.join(directory, "finite-foreign.json"), JSON.stringify(await sessionSnapshot(), null, 2))
  await control("fixture.silent")
  await control("fixture.settle")
  await waitFor(() => !capture().includes("VISIBLE QUESTION"), "finite question must settle")
  await control("fixture.question")
  await waitFor(() => capture().includes("VISIBLE QUESTION 5"), "final question must render during complete silence")
  const questionSilent = (await sessionState()).sequence
  await Bun.sleep(6000)
  if ((await sessionState()).sequence !== questionSilent) throw new Error("Question silence control emitted events")
  if (!capture().includes("VISIBLE QUESTION 5")) throw new Error("Final question disappeared during silence")
  await Bun.write(path.join(directory, "finite-question.json"), JSON.stringify(await sessionSnapshot(), null, 2))
  await control("fixture.settle")
  await waitFor(async () => (await sessionState())?.mode === "base", "compaction starts without a pending question")
  for (const seed of [0, 100]) {
    await control(`fixture.compaction.${seed}`)
    await waitFor(async () => {
      const state = await sessionState()
      return state?.compaction.storedLength > 0 && !state.compaction.done
    }, "partial compaction must reach the real store")
    await waitFor(
      async () => {
        const state = await sessionState()
        return state?.compaction.done && state.compaction.exact && state.compaction.expectedLength >= 61574
      },
      "large compaction must finish with exact stored text",
      30000,
    )
    const state = await sessionState()
    await waitFor(
      () => compactionVisible(state.compaction.run),
      "compaction tail and subsequent turn must render without input or resize",
    )
    await Bun.sleep(6000)
    if ((await sessionState()).sequence !== state.sequence) throw new Error("Compaction silence emitted events")
    if (!capture().includes(`AFTER COMPACTION ${state.compaction.run}`))
      throw new Error("Compaction follow-up disappeared")
    const messages = (await sessionState()).messages[0]
    if (messages.count !== (seed ? 100 : 2) || (seed === 100 && messages.oldestParts !== 0)) {
      throw new Error("Compaction variant did not exercise the expected history window")
    }
    await Bun.write(path.join(directory, `compaction-${seed}-text.txt`), capture())
    await control("fixture.question")
    const question = (await sessionState()).question
    await waitFor(
      () => compactionVisible(state.compaction.run, question),
      "post-compaction question must reach store, mode and terminal",
    )
    const silent = (await sessionState()).sequence
    await Bun.sleep(6000)
    if ((await sessionState()).sequence !== silent || !capture().includes(`VISIBLE QUESTION ${question}`)) {
      throw new Error("Post-compaction question did not survive complete silence")
    }
    await Bun.write(path.join(directory, `compaction-${seed}-question.txt`), capture())
    await Bun.write(
      path.join(directory, `compaction-${seed}.json`),
      JSON.stringify({ state: await sessionState(), diagnostics: await sessionSnapshot() }, null, 2),
    )
    await control("fixture.settle")
    await waitFor(
      async () => (await sessionState())?.promptFocused === true,
      "Prompt must return after compaction question",
    )
    tmux("send-keys", "-t", target, "-l", `SYNTHETIC SUBMIT ${seed}`)
    await waitFor(
      async () => (await sessionState())?.draft === `SYNTHETIC SUBMIT ${seed}`,
      "post-compaction Prompt must accept text",
    )
    tmux("send-keys", "-t", target, "Enter")
    await waitFor(async () => {
      const submitted = (await sessionState())?.submitted
      return submitted?.text === `SYNTHETIC SUBMIT ${seed}` && submitted.exact && submitted.count === (seed ? 2 : 1)
    }, "real Prompt submission must reach the local request and exact projected user part")
    await waitFor(() => capture().includes("SYNTHETIC SUBMIT ACCEPTED"), "synthetic submitted turn must render")
    await Bun.write(path.join(directory, `compaction-${seed}-submit.txt`), capture())
  }

  await control("fixture.compaction.blocked")
  await waitFor(
    async () => {
      const state = await sessionState()
      return state?.delivery.blocked && state.compaction.storedLength > 0 && !state.compaction.exact
    },
    "negative control must lose only selected delivery after a partial compaction",
    30000,
  )
  await Bun.sleep(6000)
  const beforeLoss = await sessionSnapshot()
  await waitFor(async () => (await sessionState())?.compaction.done, "negative producer must finish", 30000)
  await control("fixture.question")
  const lostQuestion = (await sessionState()).question
  await waitFor(
    async () => {
      const row = await sessionSnapshot()
      return (
        row.sequence > beforeLoss.sequence &&
        row.counters.event.count > beforeLoss.counters.event.count &&
        row.counters.batch.count > beforeLoss.counters.batch.count
      )
    },
    "negative control must keep receiving unrelated events and heartbeat",
    10000,
  )
  const lost = await sessionState()
  if ((await compactionVisible(lost.compaction.run)) || (await compactionVisible(lost.compaction.run, lostQuestion))) {
    throw new Error("Visibility detector accepted a lost selected-Session update")
  }
  if (
    !lost.delivery.dropped ||
    lost.compaction.storedLength >= lost.compaction.expectedLength ||
    lost.questions.length ||
    lost.mode !== "base"
  ) {
    throw new Error("Negative control did not retain partial text and omit the final question")
  }
  await Bun.write(path.join(directory, "compaction-negative-before.txt"), capture())
  await Bun.write(
    path.join(directory, "compaction-negative-before.json"),
    JSON.stringify({ beforeLoss, state: lost, diagnostics: await sessionSnapshot(), detected: true }, null, 2),
  )

  // Only after preserving the failed visibility checks, try input/resize in this private tmux.
  tmux("send-keys", "-t", target, "C-p")
  await waitFor(() => capture().includes("Commands"), "negative control must still accept palette input")
  tmux("send-keys", "-t", target, "Escape")
  tmux("resize-window", "-t", "fixture:0", "-x", "110", "-y", "40")
  await waitFor(() => !capture().includes("Commands"), "private recovery palette must close")
  await Bun.sleep(6000)
  if ((await compactionVisible(lost.compaction.run)) || (await compactionVisible(lost.compaction.run, lostQuestion))) {
    throw new Error("Recovery input unexpectedly supplied the deliberately dropped events")
  }
  await Bun.write(path.join(directory, "compaction-negative-after.txt"), capture())
  await Bun.write(
    path.join(directory, "compaction-negative-after.json"),
    JSON.stringify({ state: await sessionState(), diagnostics: await sessionSnapshot() }, null, 2),
  )
  await control("fixture.silent")
  await Bun.write(path.join(directory, "session-screen.txt"), capture())
  await Bun.write(path.join(directory, "session-summary.json"), JSON.stringify(await sessionSnapshot(), null, 2))
  console.log(
    JSON.stringify({
      mode,
      scenario: "real-session",
      result: "passed",
      selectedDeliveryNegativeControl: "detected",
      directory,
    }),
  )
} catch (error) {
  await Bun.write(path.join(directory, "session-screen.txt"), capture()).catch(() => {})
  await Bun.write(
    path.join(directory, "session-failure.json"),
    JSON.stringify(
      { state: await sessionState(), diagnostics: await sessionSnapshot().catch(() => undefined) },
      null,
      2,
    ),
  ).catch(() => {})
  console.error(`Real Session fixture artifacts retained at ${directory}`)
  throw error
} finally {
  if (child.pid) {
    try {
      process.kill(child.pid, "SIGTERM")
    } catch {}
  }
  Bun.spawnSync(["tmux", "-L", socket, "kill-server"], { env, stdout: "ignore", stderr: "ignore" })
}
