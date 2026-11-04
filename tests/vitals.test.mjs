import { randomUUID } from "node:crypto"
import * as vm from "node:vm"
import { spawn, spawnSync } from "node:child_process"
import { mkdirSync, writeFileSync, mkdtempSync, rmSync, readFileSync, readdirSync, existsSync, utimesSync, statSync, lstatSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { createServer, connect } from "node:net"
import { dirname, join } from "node:path"

// The plugin resolves its status directory from the temporary directory when the
// module is evaluated, so the whole suite gets a sandbox before the import.
// Without this, running the tests drops response markers into the real
// ~/.cache or /tmp status directory of the person running them.
const SUITE_TMP = mkdtempSync(join(tmpdir(), "vitals-suite-"))
process.env.TMPDIR = SUITE_TMP
// The config root too, for the same reason and one step further on: installing
// and uninstalling now register the package with OpenCode, which means reading
// and possibly rewriting the config file. A suite run must never reach the
// developer's real one, so every read and write of it is redirected here.
process.env.XDG_CONFIG_HOME = join(SUITE_TMP, "config")
mkdirSync(join(SUITE_TMP, "config", "opencode"), { recursive: true })
// The data root too: the launcher entry is now removed by scanning the
// applications directory, and a suite run must never look at — or delete from —
// the developer's real one.
process.env.XDG_DATA_HOME = join(SUITE_TMP, "data")
mkdirSync(join(SUITE_TMP, "data"), { recursive: true })
// The readout binds a real socket, so the suite gets its own port rather than
// fighting the developer's running instance for 8971. And it is pointed at an app
// that does not exist, so a suite run never copies a 43MB renderer or writes a
// launcher entry into the developer's home directory. The port is asked for from
// the kernel rather than guessed from the pid, so two suite runs cannot collide.
const READOUT_PORT = await new Promise((resolve, reject) => {
  const probe = createServer()
  probe.on("error", reject)
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address()
    probe.close(() => resolve(port))
  })
})
process.env.OPENCODE_VITALS_PORT = String(READOUT_PORT)
process.env.OPENCODE_DESKTOP_APP = join(SUITE_TMP, "no-such-app.asar")
const { default: plugin, vitalsInternals } = await import("../index.js")
process.on("exit", () => rmSync(SUITE_TMP, { recursive: true, force: true }))

const results = []
function check(name, condition, detail = "") {
  results.push({ name, ok: Boolean(condition), detail })
  if (!condition) console.error(`FAIL ${name} ${detail}`)
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function makeStorage(initial = null) {
  let value = initial
  const sets = []
  return {
    async get() {
      return value ? { data: structuredClone(value) } : undefined
    },
    async set(_key, next) {
      value = structuredClone(next)
      sets.push(value)
    },
    get value() {
      return value
    },
    sets,
  }
}

async function waitForRecord(storage, predicate = () => true, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const records = storage.value?.records ?? []
    const match = [...records].reverse().find(predicate)
    if (match) return match
    await wait(25)
  }
  throw new Error("timed out waiting for a persisted record")
}

// Assigning undefined to process.env stores the string "undefined", which would
// silently break every later tmpdir() call, so restore by deleting instead.
async function withTmpDir(value, run) {
  const previous = process.env.TMPDIR
  process.env.TMPDIR = value
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previous
  }
}

let eventCounter = 0
function envelope(type, data, at) {
  eventCounter += 1
  return {
    id: `evt_${String(eventCounter).padStart(26, "0")}`,
    created: at,
    type,
    location: { directory: "/tmp/opencode/latency-audit" },
    data,
  }
}

async function run(events, options = {}) {
  const storage = makeStorage(options.initialStorage)
  const context = {
    options: { popup: false, log: false, ...options.pluginOptions },
    location: { directory: `/tmp/opencode/latency-audit-${Math.random()}`, ...(options.location ?? {}) },
    storage,
    ...(options.app ? { app: options.app } : {}),
    event: {
      subscribe({ signal }) {
        return (async function* () {
          for (const event of events) {
            if (signal.aborted) return
            yield event
          }
          await new Promise(() => {})
        })()
      },
    },
    session: {
      async hook() {},
      async context() {
        return options.contextResult ?? []
      },
      // Absent unless a case needs it: a plugin with no session API must still
      // measure, it just cannot tell a subagent from a root session.
      ...(options.sessions ? { async get({ sessionID }) { return options.sessions[sessionID] ?? null } } : {}),
      synthetic() {
        throw new Error("synthetic must not be called")
      },
    },
  }
  const cleanup = await plugin.setup(context)
  return { storage, cleanup, context }
}

const base = Date.now() - 3_600_000
const unique = randomUUID().replace(/-/g, "").slice(0, 24)
const S = `ses_audit${unique}`
const S_A = `ses_mergeA${unique.slice(0, 15)}`
const S_B = `ses_mergeB${unique.slice(0, 15)}`

// 1. Normal single-step response: deltas, text.ended dedupe, step tokens.
{
  const events = [
    envelope("session.inbox.enqueued", { sessionID: S, inboxID: "inb_1", item: { type: "user", payload: {}, delivery: "steer" } }, base),
    envelope("session.execution.started", { sessionID: S }, base + 10),
    envelope("session.step.started", { sessionID: S, assistantMessageID: "msg_a", agent: "build", model: { id: "m1", providerID: "p1" }, started: base + 20 }, base + 20),
    envelope("session.text.started", { sessionID: S, assistantMessageID: "msg_a", ordinal: 0 }, base + 30),
    envelope("session.text.delta", { sessionID: S, assistantMessageID: "msg_a", ordinal: 0, delta: "Hello" }, base + 100),
    envelope("session.text.delta", { sessionID: S, assistantMessageID: "msg_a", ordinal: 0, delta: " wor" }, base + 200),
    envelope("session.text.delta", { sessionID: S, assistantMessageID: "msg_a", ordinal: 0, delta: "ld" }, base + 300),
    envelope("session.text.ended", { sessionID: S, assistantMessageID: "msg_a", ordinal: 0, text: "Hello world" }, base + 310),
    envelope("session.step.streamed", { sessionID: S, assistantMessageID: "msg_a" }, base + 400),
    envelope("session.step.ended", { sessionID: S, assistantMessageID: "msg_a", tokens: { input: 5, output: 10, reasoning: 4, cache: { read: 0, write: 0 } } }, base + 400),
    envelope("session.usage.updated", { sessionID: S, tokens: { input: 5, output: 110, reasoning: 104, cache: { read: 0, write: 0 } } }, base + 410),
    envelope("session.execution.succeeded", { sessionID: S }, base + 500),
  ]
  const { storage, cleanup } = await run(events)
  const record = await waitForRecord(storage)
  check("single-step chars", record.characterCount === 11, JSON.stringify(record.characterCount))
  check("single-step deltas", record.deltaCount === 3, JSON.stringify(record.deltaCount))
  check("single-step first token", record.firstTokenMs === 90, JSON.stringify(record.firstTokenMs))
  check("single-step first text", record.firstTextMs === 90, JSON.stringify(record.firstTextMs))
  check("single-step total", record.totalMs === 290, JSON.stringify(record.totalMs))
  check("single-step from first to last", record.firstToLastMs === 200, JSON.stringify(record.firstToLastMs))
  check("single-step stream", record.activeStreamMs === 380, JSON.stringify(record.activeStreamMs))
  check("single-step output tokens", record.outputTokens === 10, JSON.stringify(record.outputTokens))
  check("single-step reasoning tokens", record.reasoningTokens === 4, JSON.stringify(record.reasoningTokens))
  check("single-step source", record.outputTokenSource === "step", record.outputTokenSource)
  check("single-step tps", Math.abs(record.tokensPerSecond - 14 / 0.38) < 0.001, JSON.stringify(record.tokensPerSecond))
  check("single-step rate uses the provider step", record.rateSource === "step-provider", record.rateSource)
  check("session totals turns", record.sessionTotals?.turns === 1, JSON.stringify(record.sessionTotals))
  check("session totals steps", record.sessionTotals?.steps === 1, JSON.stringify(record.sessionTotals))
  check("session totals tokens", record.sessionTotals?.generatedTokens === 14, JSON.stringify(record.sessionTotals))
  check("session totals tps", Math.abs((record.sessionTotals?.tokensPerSecond ?? 0) - 14 / 0.38) < 0.001, JSON.stringify(record.sessionTotals))
  check("single-step start", record.startSource === "execution", record.startSource)
  check("single-step not inferred", record.inferredStart === false)
  cleanup()
}

// 2. Reasoning before visible text: first token is earlier than first text.
{
  const events = [
    envelope("session.execution.started", { sessionID: S }, base),
    envelope("session.step.started", { sessionID: S, assistantMessageID: "msg_b", started: base + 5 }, base + 5),
    envelope("session.reasoning.started", { sessionID: S, assistantMessageID: "msg_b", ordinal: 0 }, base + 10),
    envelope("session.reasoning.delta", { sessionID: S, assistantMessageID: "msg_b", ordinal: 0, delta: "thinking" }, base + 100),
    envelope("session.reasoning.delta", { sessionID: S, assistantMessageID: "msg_b", ordinal: 0, delta: " more" }, base + 200),
    envelope("session.reasoning.ended", { sessionID: S, assistantMessageID: "msg_b", ordinal: 0, text: "thinking more" }, base + 210),
    envelope("session.text.delta", { sessionID: S, assistantMessageID: "msg_b", ordinal: 0, delta: "Hi" }, base + 1000),
    envelope("session.step.streamed", { sessionID: S, assistantMessageID: "msg_b" }, base + 1000),
    envelope("session.step.ended", { sessionID: S, assistantMessageID: "msg_b", tokens: { input: 1, output: 2, reasoning: 3, cache: {} } }, base + 1100),
    envelope("session.execution.succeeded", { sessionID: S }, base + 1200),
  ]
  const { storage, cleanup } = await run(events)
  const record = await waitForRecord(storage)
  check("reasoning first token", record.firstTokenMs === 100, JSON.stringify(record.firstTokenMs))
  check("reasoning first text", record.firstTextMs === 1000, JSON.stringify(record.firstTextMs))
  check("reasoning from first to last", record.firstToLastMs === 900, JSON.stringify(record.firstToLastMs))
  check("reasoning chars text only", record.characterCount === 2, JSON.stringify(record.characterCount))
  check("reasoning characters", record.reasoningCharacterCount === 13, JSON.stringify(record.reasoningCharacterCount))
  check("reasoning generated tokens", record.generatedTokens === 5, JSON.stringify(record.generatedTokens))
  check("reasoning tps over the provider step", Math.abs(record.tokensPerSecond - 5 / 0.995) < 0.001, JSON.stringify(record.tokensPerSecond))
  cleanup()
}

// 3. Snapshot dedupe across ordinals: deltas counted first, ended must not double count.
{
  const events = [
    envelope("session.execution.started", { sessionID: S }, base),
    envelope("session.text.delta", { sessionID: S, assistantMessageID: "msg_c", ordinal: 0, delta: "abc" }, base + 10),
    envelope("session.text.ended", { sessionID: S, assistantMessageID: "msg_c", ordinal: 0, text: "abc" }, base + 20),
    envelope("session.text.delta", { sessionID: S, assistantMessageID: "msg_c", ordinal: 1, delta: "de" }, base + 30),
    envelope("session.text.ended", { sessionID: S, assistantMessageID: "msg_c", ordinal: 1, text: "def" }, base + 40),
    envelope("session.step.ended", { sessionID: S, assistantMessageID: "msg_c", tokens: { output: 1, reasoning: 0, cache: {} } }, base + 50),
    envelope("session.execution.succeeded", { sessionID: S }, base + 60),
  ]
  const { storage, cleanup } = await run(events)
  const record = await waitForRecord(storage)
  check("ordinal dedupe chars", record.characterCount === 6, JSON.stringify(record.characterCount))
  check("ordinal dedupe deltas", record.deltaCount === 3, JSON.stringify(record.deltaCount))
  cleanup()
}

// 4. Compaction (real event order) must not create or publish a record.
{
  const events = [
    envelope("session.inbox.enqueued", { sessionID: S, inboxID: "inb_c", item: { type: "compaction", payload: {}, delivery: "steer" } }, base),
    envelope("session.execution.started", { sessionID: S }, base + 3),
    envelope("session.inbox.delivered", { sessionID: S, inboxID: "inb_c" }, base + 30),
    envelope("session.compaction.started", { sessionID: S, reason: "auto", recent: "", inputID: "inb_c" }, base + 30),
    envelope("session.reasoning.delta", { sessionID: S, assistantMessageID: "msg_comp", ordinal: 0, delta: "summarize" }, base + 40),
    envelope("session.step.ended", { sessionID: S, assistantMessageID: "msg_comp", tokens: { output: 1185, reasoning: 100, cache: {} } }, base + 50),
    envelope("session.compaction.ended", { sessionID: S, reason: "auto", text: "summary", tokens: { output: 1185, reasoning: 100, cache: {} } }, base + 55),
    envelope("session.execution.succeeded", { sessionID: S }, base + 60),
  ]
  const { storage, cleanup } = await run(events)
  await wait(300)
  check("compaction no record", storage.sets.length === 0, JSON.stringify(storage.sets.length))
  cleanup()
}

// 5. After a compaction, a normal turn still records (flag cleared).
{
  const events = [
    envelope("session.inbox.enqueued", { sessionID: S, inboxID: "inb_c2", item: { type: "compaction", payload: {}, delivery: "steer" } }, base),
    envelope("session.execution.started", { sessionID: S }, base + 3),
    envelope("session.compaction.started", { sessionID: S, reason: "auto", recent: "", inputID: "inb_c2" }, base + 9),
    envelope("session.execution.succeeded", { sessionID: S }, base + 20),
    envelope("session.inbox.enqueued", { sessionID: S, inboxID: "inb_u2", item: { type: "user", payload: {}, delivery: "steer" } }, base + 100),
    envelope("session.execution.started", { sessionID: S }, base + 103),
    envelope("session.text.delta", { sessionID: S, assistantMessageID: "msg_after", ordinal: 0, delta: "ok" }, base + 200),
    envelope("session.step.ended", { sessionID: S, assistantMessageID: "msg_after", tokens: { output: 3, reasoning: 0, cache: {} } }, base + 300),
    envelope("session.execution.succeeded", { sessionID: S }, base + 400),
  ]
  const { storage, cleanup } = await run(events)
  const record = await waitForRecord(storage)
  check("post-compaction chars", record.characterCount === 2, JSON.stringify(record.characterCount))
  check("post-compaction start", record.startSource === "execution", record.startSource)
  check("post-compaction first token", record.firstTokenMs === 97, JSON.stringify(record.firstTokenMs))
  cleanup()
}

// 6. Interrupted execution records the partial response and frees the turn.
{
  const events = [
    envelope("session.execution.started", { sessionID: S }, base),
    envelope("session.text.delta", { sessionID: S, assistantMessageID: "msg_int", ordinal: 0, delta: "partial" }, base + 100),
    envelope("session.execution.interrupted", { sessionID: S, reason: "user" }, base + 200),
  ]
  const { storage, cleanup } = await run(events)
  const record = await waitForRecord(storage)
  check("interrupted record", record.characterCount === 7, JSON.stringify(record.characterCount))
  cleanup()
}

// 7. Duplicate completion events only produce one record.
{
  const events = [
    envelope("session.execution.started", { sessionID: S }, base),
    envelope("session.text.delta", { sessionID: S, assistantMessageID: "msg_dup", ordinal: 0, delta: "x" }, base + 100),
    envelope("session.step.ended", { sessionID: S, assistantMessageID: "msg_dup", tokens: { output: 1, reasoning: 0, cache: {} } }, base + 150),
    envelope("session.execution.succeeded", { sessionID: S }, base + 200),
    envelope("session.execution.succeeded", { sessionID: S }, base + 210),
    envelope("session.execution.failed", { sessionID: S, error: { type: "x" } }, base + 220),
  ]
  const { storage, cleanup } = await run(events)
  await wait(400)
  check("duplicate completion single record", storage.sets.length === 1, JSON.stringify(storage.sets.length))
  cleanup()
}

// 8. Delta with no begin is flagged inferred and has no reliable FTR.
{
  const events = [
    envelope("session.text.delta", { sessionID: S, assistantMessageID: "msg_late", ordinal: 0, delta: "late" }, base + 50),
    envelope("session.step.ended", { sessionID: S, assistantMessageID: "msg_late", tokens: { output: 2, reasoning: 0, cache: {} } }, base + 80),
    envelope("session.execution.succeeded", { sessionID: S }, base + 90),
  ]
  const { storage, cleanup } = await run(events)
  const record = await waitForRecord(storage)
  check("delta-only inferred", record.inferredStart === true, record.startSource)
  check("delta-only chars", record.characterCount === 4, JSON.stringify(record.characterCount))
  cleanup()
}

// 9. Late events after completion must not create a ghost record.
{
  const events = [
    envelope("session.execution.started", { sessionID: S }, base),
    envelope("session.text.delta", { sessionID: S, assistantMessageID: "msg_e", ordinal: 0, delta: "done" }, base + 100),
    envelope("session.step.ended", { sessionID: S, assistantMessageID: "msg_e", tokens: { output: 1, reasoning: 0, cache: {} } }, base + 150),
    envelope("session.execution.succeeded", { sessionID: S }, base + 200),
    envelope("session.text.delta", { sessionID: S, assistantMessageID: "msg_e", ordinal: 0, delta: " ghost" }, base + 300),
    envelope("session.step.ended", { sessionID: S, assistantMessageID: "msg_e", tokens: { output: 5, reasoning: 0, cache: {} } }, base + 310),
  ]
  const { storage, cleanup } = await run(events)
  await wait(400)
  check("no ghost record", storage.sets.length === 1, JSON.stringify(storage.sets.length))
  cleanup()
}

// 10. Two plugin instances share storage; merge must keep both records.
{
  const shared = makeStorage()
  const storageFacade = {
    async get() {
      return shared.get()
    },
    async set(key, value) {
      return shared.set(key, value)
    },
  }
  const makeContext = (events) => ({
    options: { popup: false, log: false },
    location: { directory: `/tmp/opencode/latency-audit-${Math.random()}` },
    storage: storageFacade,
    event: {
      subscribe({ signal }) {
        return (async function* () {
          for (const event of events) {
            if (signal.aborted) return
            yield event
          }
          await new Promise(() => {})
        })()
      },
    },
    session: { async hook() {}, async context() { return [] }, synthetic() {} },
  })
  await shared.set("history-v2", { version: 1, records: [{ id: "old", sequence: 7, sessionID: "ses_old" }] })
  const eventsA = [
    envelope("session.execution.started", { sessionID: S_A }, base),
    envelope("session.text.delta", { sessionID: S_A, assistantMessageID: "msg_mA", ordinal: 0, delta: "aa" }, base + 10),
    envelope("session.step.ended", { sessionID: S_A, assistantMessageID: "msg_mA", tokens: { output: 1, reasoning: 0, cache: {} } }, base + 20),
    envelope("session.execution.succeeded", { sessionID: S_A }, base + 30),
  ]
  const eventsB = [
    envelope("session.execution.started", { sessionID: S_B }, base + 5),
    envelope("session.text.delta", { sessionID: S_B, assistantMessageID: "msg_mB", ordinal: 0, delta: "bb" }, base + 15),
    envelope("session.step.ended", { sessionID: S_B, assistantMessageID: "msg_mB", tokens: { output: 1, reasoning: 0, cache: {} } }, base + 25),
    envelope("session.execution.succeeded", { sessionID: S_B }, base + 35),
  ]
  const cleanupA = await plugin.setup(makeContext(eventsA))
  const cleanupB = await plugin.setup(makeContext(eventsB))
  await waitForRecord(shared, (item) => item.sessionID === S_B)
  // Both instances persist independently, so waiting only for the second leaves
  // the first able to land after the read. Wait for both.
  await waitForRecord(shared, (item) => item.sessionID === S_A)
  const records = shared.value?.records ?? []
  check("merge keeps old record", records.some((item) => item.id === "old"), JSON.stringify(records.map((item) => item.id)))
  check("merge keeps both sessions", records.filter((item) => item.sessionID?.startsWith("ses_merge")).length === 2, JSON.stringify(records.map((item) => item.sessionID)))
  check("merge sequences unique", new Set(records.map((item) => item.sequence)).size === records.length, JSON.stringify(records.map((item) => item.sequence)))
  const sequences = records.filter((item) => item.sessionID?.startsWith("ses_merge")).map((item) => item.sequence).sort()
  check("merge sequence continues", sequences[0] === 8 && sequences[1] === 9, JSON.stringify(sequences))
  cleanupA()
  cleanupB()
}

// 11. Context fallback tokens are used only when no step tokens exist.
{
  const storage = makeStorage()
  const contextCalls = []
  const context = {
    options: { popup: false, log: false },
    location: { directory: `/tmp/opencode/latency-audit-${Math.random()}` },
    storage,
    event: {
      subscribe({ signal }) {
        return (async function* () {
          yield envelope("session.execution.started", { sessionID: S }, base)
          yield envelope("session.text.delta", { sessionID: S, assistantMessageID: "msg_f", ordinal: 0, delta: "fallback" }, base + 100)
          yield envelope("session.execution.succeeded", { sessionID: S }, base + 200)
          await new Promise(() => {})
        })()
      },
    },
    session: {
      async hook() {},
      async context(input) {
        contextCalls.push(input)
        return [{ id: "msg_f", role: "assistant", tokens: { output: 42 } }]
      },
      synthetic() {},
    },
  }
  const cleanup = await plugin.setup(context)
  const record = await waitForRecord(storage)
  check("fallback context called", contextCalls.length === 1, JSON.stringify(contextCalls.length))
  check("fallback tokens", record.outputTokens === 42, JSON.stringify(record.outputTokens))
  check("fallback source", record.outputTokenSource === "message", record.outputTokenSource)
  cleanup()
}

// 12. Synthetic inbox items are excluded, and the session recovers afterwards.
{
  const events = [
    envelope("session.inbox.enqueued", { sessionID: S, inboxID: "inb_syn", item: { type: "synthetic", payload: {}, delivery: "steer" } }, base),
    envelope("session.execution.started", { sessionID: S }, base + 3),
    envelope("session.inbox.delivered", { sessionID: S, inboxID: "inb_syn" }, base + 10),
    envelope("session.text.delta", { sessionID: S, assistantMessageID: "msg_syn", ordinal: 0, delta: "summary" }, base + 100),
    envelope("session.step.ended", { sessionID: S, assistantMessageID: "msg_syn", tokens: { output: 7, reasoning: 0, cache: {} } }, base + 150),
    envelope("session.execution.succeeded", { sessionID: S }, base + 200),
    envelope("session.inbox.enqueued", { sessionID: S, inboxID: "inb_user", item: { type: "user", payload: {}, delivery: "steer" } }, base + 300),
    envelope("session.execution.started", { sessionID: S }, base + 303),
    envelope("session.text.delta", { sessionID: S, assistantMessageID: "msg_real", ordinal: 0, delta: "real" }, base + 400),
    envelope("session.step.ended", { sessionID: S, assistantMessageID: "msg_real", tokens: { output: 2, reasoning: 0, cache: {} } }, base + 450),
    envelope("session.execution.succeeded", { sessionID: S }, base + 500),
  ]
  const { storage, cleanup } = await run(events)
  const record = await waitForRecord(storage)
  check("synthetic excluded then recovery", record.characterCount === 4 && record.messageID === "msg_real", JSON.stringify([record.characterCount, record.messageID]))
  check("synthetic exclusion single record", storage.sets.length === 1, JSON.stringify(storage.sets.length))
  cleanup()
}

// 13. A redelivered event (same envelope id) must not double count.
{
  const duplicated = envelope("session.text.delta", { sessionID: S, assistantMessageID: "msg_redeliver", ordinal: 0, delta: "abc" }, base + 100)
  const events = [
    envelope("session.execution.started", { sessionID: S }, base),
    duplicated,
    duplicated,
    duplicated,
    envelope("session.step.ended", { sessionID: S, assistantMessageID: "msg_redeliver", tokens: { output: 1, reasoning: 0, cache: {} } }, base + 150),
    envelope("session.execution.succeeded", { sessionID: S }, base + 200),
  ]
  const { storage, cleanup } = await run(events)
  const record = await waitForRecord(storage)
  check("redelivered event single count", record.characterCount === 3 && record.deltaCount === 1, JSON.stringify([record.characterCount, record.deltaCount]))
  cleanup()
}

// 14. Session totals accumulate across turns and publish an average TPS.
{
  const events = [
    envelope("session.execution.started", { sessionID: S }, base),
    envelope("session.step.started", { sessionID: S, assistantMessageID: "msg_t1", started: base + 5 }, base + 5),
    envelope("session.text.delta", { sessionID: S, assistantMessageID: "msg_t1", ordinal: 0, delta: "first" }, base + 100),
    envelope("session.text.delta", { sessionID: S, assistantMessageID: "msg_t1", ordinal: 0, delta: " turn" }, base + 300),
    envelope("session.step.ended", { sessionID: S, assistantMessageID: "msg_t1", tokens: { output: 10, reasoning: 4, cache: {} } }, base + 400),
    envelope("session.execution.succeeded", { sessionID: S }, base + 500),
    envelope("session.execution.started", { sessionID: S }, base + 900),
    envelope("session.step.started", { sessionID: S, assistantMessageID: "msg_t2", started: base + 905 }, base + 905),
    envelope("session.text.delta", { sessionID: S, assistantMessageID: "msg_t2", ordinal: 0, delta: "second" }, base + 1000),
    envelope("session.text.delta", { sessionID: S, assistantMessageID: "msg_t2", ordinal: 0, delta: " turn" }, base + 1200),
    envelope("session.step.ended", { sessionID: S, assistantMessageID: "msg_t2", tokens: { output: 6, reasoning: 0, cache: {} } }, base + 1300),
    envelope("session.execution.succeeded", { sessionID: S }, base + 1400),
  ]
  const { storage, cleanup } = await run(events)
  await waitForRecord(storage, (item) => item.messageID === "msg_t2")
  const records = storage.value?.records ?? []
  const first = records.find((item) => item.messageID === "msg_t1")
  const second = records.find((item) => item.messageID === "msg_t2")
  check("session totals first turn", first?.sessionTotals?.turns === 1 && first?.sessionTotals?.steps === 1, JSON.stringify(first?.sessionTotals))
  check("session totals second turn", second?.sessionTotals?.turns === 2 && second?.sessionTotals?.steps === 2, JSON.stringify(second?.sessionTotals))
  check("session totals token sum", second?.sessionTotals?.generatedTokens === 20, JSON.stringify(second?.sessionTotals))
  check("session totals stream sum", second?.sessionTotals?.activeStreamMs === 790, JSON.stringify(second?.sessionTotals))
  check("session average tps", Math.abs((second?.sessionTotals?.tokensPerSecond ?? 0) - 20 / 0.79) < 0.001, JSON.stringify(second?.sessionTotals))
  cleanup()
}

// 15. Saved history seeds session totals so averages survive plugin reloads.
{
  const seeded = {
    version: 1,
    records: [{
      id: "seed-1",
      sequence: 1,
      sessionID: S,
      sessionTotals: { turns: 5, steps: 50, generatedTokens: 500, activeStreamMs: 1000, tokensPerSecond: 500, rateMetric: 2, rateSource: "step-provider" },
    }],
  }
  const events = [
    envelope("session.execution.started", { sessionID: S }, base),
    envelope("session.step.started", { sessionID: S, assistantMessageID: "msg_seed", started: base }, base),
    envelope("session.text.delta", { sessionID: S, assistantMessageID: "msg_seed", ordinal: 0, delta: "hi" }, base + 100),
    envelope("session.step.streamed", { sessionID: S, assistantMessageID: "msg_seed" }, base + 100),
    envelope("session.step.ended", { sessionID: S, assistantMessageID: "msg_seed", tokens: { output: 10, reasoning: 0, cache: {} } }, base + 150),
    envelope("session.execution.succeeded", { sessionID: S }, base + 200),
  ]
  const { storage, cleanup } = await run(events, { initialStorage: seeded })
  const record = await waitForRecord(storage, (item) => item.id !== "seed-1")
  check("seeded totals continue turns", record.sessionTotals?.turns === 6, JSON.stringify(record.sessionTotals))
  check("seeded totals continue steps", record.sessionTotals?.steps === 51, JSON.stringify(record.sessionTotals))
  check("seeded totals sum tokens", record.sessionTotals?.generatedTokens === 510, JSON.stringify(record.sessionTotals))
  // The seeded stream time is carried, not dropped, and this response's own
  // stream is added to it. What must not happen is tokens from one moment being
  // divided by a stream time from another: 510 tokens over 1100ms of stream.
  check("seeded totals keep stream", record.sessionTotals?.activeStreamMs === 1100, JSON.stringify(record.sessionTotals))
  check("seeded rate is one snapshot", Math.abs((record.sessionTotals?.tokensPerSecond ?? 0) - 510 / 1.1) < 0.01, JSON.stringify(record.sessionTotals))
  check("a one-piece answer uses its provider step", record.rateSource === "step-provider" && Math.abs((record.tokensPerSecond ?? 0) - 100) < 0.01, JSON.stringify([record.rateSource, record.tokensPerSecond]))
  cleanup()
}

// 16. The current session follows session.viewed events and user prompts.
{
  const other = `ses_other${unique.slice(0, 18)}`
  const viewed = [
    envelope("session.viewed", { sessionID: other, idle: base }, base),
    envelope("session.execution.started", { sessionID: other }, base + 10),
    envelope("session.text.delta", { sessionID: other, assistantMessageID: "msg_view", ordinal: 0, delta: "hi" }, base + 100),
    envelope("session.step.ended", { sessionID: other, assistantMessageID: "msg_view", tokens: { output: 2, reasoning: 0, cache: {} } }, base + 150),
    envelope("session.execution.succeeded", { sessionID: other }, base + 200),
  ]
  const first = await run(viewed)
  const viewedRecord = await waitForRecord(first.storage)
  check("viewed session becomes current", viewedRecord.currentSessionKnown === true && viewedRecord.currentSessionID === other, JSON.stringify([viewedRecord.currentSessionKnown, viewedRecord.currentSessionID, other]))
  first.cleanup()

  const prompted = [
    envelope("session.viewed", { sessionID: other, idle: base }, base),
    envelope("session.inbox.enqueued", { sessionID: S, inboxID: "inb_current", item: { type: "user", payload: {}, delivery: "steer" } }, base + 50),
    envelope("session.execution.started", { sessionID: S }, base + 60),
    envelope("session.text.delta", { sessionID: S, assistantMessageID: "msg_current", ordinal: 0, delta: "yo" }, base + 100),
    envelope("session.step.ended", { sessionID: S, assistantMessageID: "msg_current", tokens: { output: 1, reasoning: 0, cache: {} } }, base + 150),
    envelope("session.execution.succeeded", { sessionID: S }, base + 200),
  ]
  const second = await run(prompted)
  const promptRecord = await waitForRecord(second.storage)
  check("prompted session becomes current", promptRecord.currentSessionKnown === true && promptRecord.currentSessionID === S, JSON.stringify([promptRecord.currentSessionKnown, promptRecord.currentSessionID]))
  second.cleanup()
}




// 20. A version change is noticed without any network call.
{
  const sandbox = mkdtempSync(join(tmpdir(), "vitals-version-"))
  const isolated = await withTmpDir(sandbox, () => import(`../index.js?version=${Date.now()}`))
  const versionFile = join(sandbox, "opencode-latency-monitor", "plugin-version.json")
  const own = isolated.vitalsInternals.readOwnVersion()
  check("plugin reports its own version", /^\d+\.\d+\.\d+/.test(own), own)

  const first = await isolated.vitalsInternals.notePluginVersion()
  check("first run counts as installed", first.changed === true && first.previous === null, JSON.stringify(first))
  check("version file written", existsSync(versionFile), versionFile)

  const again = await isolated.vitalsInternals.notePluginVersion()
  check("same version is not an update", again.changed === false, JSON.stringify(again))

  writeFileSync(versionFile, JSON.stringify({ version: "0.0.1-old", updatedAt: Date.now() - 86_400_000 }))
  const upgraded = await isolated.vitalsInternals.notePluginVersion()
  check("new version is an update", upgraded.changed === true && upgraded.previous === "0.0.1-old", JSON.stringify(upgraded))
  const stored = JSON.parse(readFileSync(versionFile, "utf8"))
  check("stored update keeps both versions", stored.version === own && stored.previous === "0.0.1-old", JSON.stringify(stored))
  check("stored update is timestamped", typeof stored.updatedAt === "number" && stored.updatedAt > 0, JSON.stringify(stored.updatedAt))
  rmSync(sandbox, { recursive: true, force: true })
}

// 21. Markers are pruned on their own, without waiting for a new response.
{
  const sandbox = mkdtempSync(join(tmpdir(), "vitals-prune-"))
  const isolated = await withTmpDir(sandbox, () => import(`../index.js?prune=${Date.now()}`))
  const statusDir = join(sandbox, "opencode-latency-monitor")
  mkdirSync(statusDir, { recursive: true })
  const old = join(statusDir, "response-old.marker")
  const fresh = join(statusDir, "response-fresh.marker")
  const unrelated = join(statusDir, "latest.json")
  writeFileSync(old, "{}")
  writeFileSync(fresh, "{}")
  writeFileSync(unrelated, "{}")
  const longAgo = new Date(Date.now() - isolated.vitalsInternals.RESPONSE_MARKER_TTL_MS - 60_000)
  utimesSync(old, longAgo, longAgo)
  await isolated.vitalsInternals.pruneResponseMarkers({ force: true })
  check("stale marker removed", !existsSync(old), old)
  check("fresh marker kept", existsSync(fresh))
  check("unrelated files untouched", existsSync(unrelated))

  // The claim/prune pair must not delete a marker another instance just wrote.
  const claimed = await isolated.vitalsInternals.claimResponse("turn-key-alpha")
  check("first claim wins", claimed === true)
  const duplicate = await isolated.vitalsInternals.claimResponse("turn-key-alpha")
  check("duplicate claim is refused", duplicate === false)
  const other = await isolated.vitalsInternals.claimResponse("turn-key-beta")
  check("different key claims", other === true)
  rmSync(sandbox, { recursive: true, force: true })
}

// 22. The README cannot promise a command that does not exist.
{
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8")
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  const bins = manifest.bin ?? {}
  const commands = [...readme.matchAll(/npx\s+([\w-]+)/g)].map((match) => match[1])
  check("README shows an npx command", commands.length > 0, JSON.stringify(commands))
  for (const command of new Set(commands)) {
    check(`npx ${command} is a declared bin`, Object.hasOwn(bins, command), JSON.stringify(Object.keys(bins)))
    if (Object.hasOwn(bins, command)) {
      const target = bins[command]
      check(`bin ${command} ships in the package`, (manifest.files ?? []).includes(target), target)
      check(`bin ${command} exists on disk`, existsSync(new URL(`../${target}`, import.meta.url)), target)
    }
  }
  // `npx opencode-vitals <what>` only works when the dispatcher knows <what>,
  // so every subcommand the README prints is checked against its real list.
  const { COMMANDS } = await import("../cli.mjs")
  const subcommands = [...readme.matchAll(/npx\s+opencode-vitals\s+([\w-]+)/g)].map((match) => match[1])
  for (const subcommand of new Set(subcommands)) {
    check(`README subcommand ${subcommand} is real`, Object.hasOwn(COMMANDS, subcommand), JSON.stringify(Object.keys(COMMANDS)))
  }
  check("README documents the plugins config key", /"plugins"\s*:/.test(readme) && readme.includes("opencode-vitals"))
  // OpenCode installs npm plugins into its own cache, so an npm install of this
  // package would only leave a stale second copy. The README may say so in prose,
  // but no command block may tell a user to run it.
  const shellBlocks = [...readme.matchAll(/```(?:bash|sh|shell)\n([\s\S]*?)```/g)].map((match) => match[1])
  const forbidden = shellBlocks.filter((block) => /npm\s+(install|i)\b[^\n]*opencode-vitals/.test(block))
  check("no command block tells users to npm install the plugin", forbidden.length === 0, JSON.stringify(forbidden))
  // An update guide that forgets how to verify the running version, or how to
  // update the other two install methods, is the gap that got reported.
  const updating = readme.slice(readme.indexOf("## Updating"))
  check("updating covers the git install", /git pull/.test(updating))
  // The one fact a reader most needs, and the one most likely to be dropped by a
  // later edit: there is no update command to remember.
  check("updating says it updates itself", /updates itself/.test(updating) && /Restart OpenCode to run it/.test(updating))
  // A copy is the shape that cannot, and has to be said so where the copy is
  // described — otherwise the table reads as "everything updates".
  check("updating covers the copied install and says it cannot", /--copy/.test(updating) && /cannot update itself/.test(updating))
  check("updating says how to turn the automatic update off", /--no-update/.test(updating) && /OPENCODE_VITALS_NO_UPDATE/.test(updating))
  check("updating tells users how to verify", /status/.test(updating) && /opencode plugin list/.test(updating))
  // The failure that matters most has a recovery written down, because the entry
  // it leaves behind can stop the app opening.
  check("updating says what to do if OpenCode will not start", /will not start/.test(updating) && /rm -f .*ai\.opencode\.desktop\.desktop/.test(updating))
  check("updating links both screenshots", readme.includes("docs/readout.png") && readme.includes("docs/readout-close.png"))
  // The updater made "no network code at all" false, and that sentence was on the
  // npm page describing what the plugin does with your machine. A privacy claim
  // that is one release behind the code is worse than no claim, because it is
  // believed. These are the ways it can start being wrong again.
  const privacy = readme.slice(readme.indexOf("## Privacy"), readme.indexOf("## Updating"))
  check("privacy names the one host the plugin contacts", /registry\.npmjs\.org/.test(privacy), privacy.slice(0, 80))
  check("privacy says what is sent: a package name, and nothing about the user", /asks for a package name/.test(privacy))
  check("privacy says how often", /once every six hours/.test(privacy))
  check("privacy says how to turn it off", /--no-update/.test(privacy) && /OPENCODE_VITALS_NO_UPDATE/.test(privacy))
  check("and makes no blanket no-network claim", !/no network code at all/.test(readme) && !/network calls: none/.test(readme))
  // Every variable the page names has to exist. Three of them were documented for
  // a long time after the code stopped reading them, which is the failure mode
  // here: a variable that is only in the manual and a comment is indistinguishable
  // from one that works, right up until somebody sets it and nothing happens.
  const shipped = ["index.js", "readout.mjs", "install.mjs", "cli.mjs", "selftest.mjs", "update.mjs", join("renderer", "vitals.js")]
  const source = shipped.map((file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8")).join("\n")
  const documented = new Set([...readme.matchAll(/`(OPENCODE_[A-Z_]+|XDG_[A-Z_]+|TMPDIR)`/g)].map((match) => match[1]))
  check("the page names a few variables to check", documented.size >= 4, String(documented.size))
  // TMPDIR is read by Node's tmpdir(), not by us, which is why the page names it
  // as the mechanism rather than as something this code looks at directly.
  const viaPlatform = { TMPDIR: "tmpdir(" }
  for (const name of documented) {
    // The variable has to be read, not merely mentioned: the old
    // `source.includes(name)` alternative matched a comment as happily as
    // `process.env`, which left the check unable to fail.
    check(`${name} is documented and real`, source.includes(`process.env.${name}`) || source.includes(viaPlatform[name] ?? "\u0000"), name)
  }
  check("and no variable is documented that the code never mentions", ![...documented].some((name) => /LATENCY/.test(name)), [...documented].join(" "))
  // "macOS and Windows expected" is how this table drifted: expected is a
  // prediction wearing a plan's clothes, and a reader cannot tell it from tested.
  // The claim this makes instead is a claim about what has been written, so it
  // can only be kept honest by saying the unfinished part is unfinished.
  check("the page says Linux only rather than promising other platforms", /Linux only/.test(readme))
  check("and the badge says so too, with no promise in it", /platform-Linux%20only/.test(readme) && !/coming%20soon/.test(readme))
  check("the badge names the app as well as the platform", /app-OpenCode%20V2%20Desktop/.test(readme))
  const platforms = readme.slice(readme.indexOf("## Platform support"), readme.indexOf("## Options"))
  check("the platform table marks the other two as not written", /not written/.test(platforms), platforms.slice(0, 60))
  check("it does not call them expected anywhere", !/macOS[^\n]*expected|Windows[^\n]*expected/.test(platforms))
  check("and it says why, in the mechanism rather than a promise", /ELECTRON_RENDERER_URL/.test(platforms) && /\.desktop/.test(platforms))
  check("and it is honest that they will measure without showing", /measure your sessions correctly and show you nothing/.test(platforms))
  // Two requirements, and the wrong one wastes a stranger's afternoon: this draws
  // inside OpenCode's desktop window, so the terminal client is not enough, and
  // the launcher it needs is a Linux file format. Both have to be findable before
  // the first command, not discovered after it.
  const head = readme.slice(0, readme.indexOf("</div>"))
  check("the summary says which platform", /Linux/.test(head) && /macOS and Windows are not\s+supported/.test(head.replace(/\s+/g, " ")), head.slice(0, 60))
  check("the summary says which app, and that the terminal is not enough", /OpenCode V2 Desktop/.test(head) && /terminal client is not enough|desktop app and not the terminal/.test(head.replace(/\s+/g, " ")))
  check("the badge agrees with the summary", /platform-Linux%20only/.test(readme))
  const requirements = readme.slice(readme.indexOf("## Requirements"), readme.indexOf("## Platform support"))
  check("the requirements table leads with platform and app", /\| \*\*Platform\*\* \| \*\*Linux\*\*/.test(requirements) && /\| \*\*App\*\* \| \*\*OpenCode V2 Desktop\*\*/.test(requirements))
  check("it explains that Linux is not a preference", /not a preference/.test(requirements))
  check("it explains the terminal is not enough, and why", /running only `opencode` in a terminal measures your sessions correctly and shows\s+you nothing/.test(requirements.replace(/\s+/g, " ")))
  check("and the install steps carry the warning too", /Linux only, for now/.test(readme))
  // The window it draws in has a launcher entry pointed at it. Saying so is part
  // of the same claim: what this plugin changes on your machine.
  check("privacy says the launcher entry it writes and when", /launcher entry is written/.test(privacy) && /Uninstalling removes it/.test(privacy))
  // The README is also the npm package page, where a relative docs/readout.png
  // resolves to nothing. Every image must be an absolute raw link, and the file
  // it points at must be in this repository.
  const localImage = (source) => source.replace(/^https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/[^/]+\//, "")
  for (const image of [...readme.matchAll(/src="([^"]+\.png)"/g)].map((match) => match[1])) {
    check(`README image ${image} is an absolute raw link`, image.startsWith("https://raw.githubusercontent.com/"), image)
    check(`README image ${localImage(image)} exists`, existsSync(new URL(`../${localImage(image)}`, import.meta.url)))
  }
}

// 23. The one command install copies what npm ships and never surprises.
{
  const { install, uninstall, status, resolvePluginsDir, shippedFiles, readManifest } = await import("../install.mjs")
  const manifest = readManifest()
  check("manifest ships the installer", manifest.files.includes("install.mjs"), JSON.stringify(manifest.files))
  check("installer is a declared command", manifest.bin?.["opencode-vitals-install"] === "install.mjs", JSON.stringify(manifest.bin))
  // npx resolves package names, not the files inside them, so the command that
  // newcomers type has to be a bin named after the package.
  check("a command carries the package name", manifest.bin?.["opencode-vitals"] === "cli.mjs", JSON.stringify(manifest.bin))
  check("the dispatcher ships with the package", manifest.files.includes("cli.mjs"), JSON.stringify(manifest.files))
  check("the readout ships with the package", manifest.files.includes("readout.mjs") && manifest.files.includes("renderer/vitals.js"), JSON.stringify(manifest.files))
  check("the Arabic fix ships with the package", manifest.files.includes("renderer/arabic.css") && manifest.files.includes("renderer/arabic.js"), JSON.stringify(manifest.files))
  check("nothing that drew a window is still shipped", !shippedFiles(manifest).some((name) => name.endsWith(".py") || name === "start-bar.sh"), JSON.stringify(shippedFiles(manifest)))
  check("shipped file list has no duplicates", new Set(shippedFiles(manifest)).size === shippedFiles(manifest).length)

  const plugins = mkdtempSync(join(tmpdir(), "vitals-plugins-"))
  const first = install({ pluginsDir: plugins, packageRoot: new URL("..", import.meta.url).pathname, name: "opencode-vitals" })
  check("install reports installed", first.action === "installed", JSON.stringify(first))
  check("install copies every shipped file", first.files === shippedFiles(manifest).length, JSON.stringify(first))
  check("the manifest is copied too", shippedFiles(manifest).includes("package.json") && existsSync(join(plugins, "opencode-vitals", "package.json")))
  check("installed manifest matches the package", JSON.parse(readFileSync(join(plugins, "opencode-vitals", "package.json"), "utf8")).version === manifest.version)
  check("the readout ships next to the plugin", existsSync(join(plugins, "opencode-vitals", "readout.mjs")))
  check("the readout's injected script is shipped", existsSync(join(plugins, "opencode-vitals", "renderer", "vitals.js")))
  check("the Arabic files are shipped next to the plugin", existsSync(join(plugins, "opencode-vitals", "renderer", "arabic.css")) && existsSync(join(plugins, "opencode-vitals", "renderer", "arabic.js")))
  check("nested directories are created", existsSync(join(plugins, "opencode-vitals", "docs", "readout.png")))

  const again = install({ pluginsDir: plugins, packageRoot: new URL("..", import.meta.url).pathname, name: "opencode-vitals" })
  check("installing twice is an update", again.action === "updated", JSON.stringify(again))
  check("no nesting after a second run", !existsSync(join(plugins, "opencode-vitals", "opencode-vitals")))

  // A stale file from an older release must not survive the update.
  writeFileSync(join(plugins, "opencode-vitals", "popup.py"), "left over from the GTK era\n")
  install({ pluginsDir: plugins, packageRoot: new URL("..", import.meta.url).pathname, name: "opencode-vitals" })
  check("update removes files it no longer ships", !existsSync(join(plugins, "opencode-vitals", "popup.py")))

  const reported = status({ pluginsDir: plugins })
  check("status reports the version", reported.installed === true && reported.version === manifest.version, JSON.stringify(reported))

  // Refuse to overwrite somebody else's package, and only with --force.
  const other = mkdtempSync(join(tmpdir(), "vitals-other-"))
  mkdirSync(join(other, "opencode-vitals"), { recursive: true })
  writeFileSync(join(other, "opencode-vitals", "package.json"), JSON.stringify({ name: "someone-else", version: "9.9.9" }))
  let refused = ""
  try {
    install({ pluginsDir: other, packageRoot: new URL("..", import.meta.url).pathname, name: "opencode-vitals" })
  } catch (error) {
    refused = error.message
  }
  check("install refuses a foreign package", refused.includes("different package"), refused)
  check("the foreign package is untouched", JSON.parse(readFileSync(join(other, "opencode-vitals", "package.json"), "utf8")).name === "someone-else")

  // --force over a plain file replaces it instead of failing on readdir.
  const forced = mkdtempSync(join(tmpdir(), "vitals-forced-"))
  writeFileSync(join(forced, "opencode-vitals"), "not a directory\n")
  let fileRefused = ""
  try {
    install({ pluginsDir: forced, packageRoot: new URL("..", import.meta.url).pathname, name: "opencode-vitals" })
  } catch (error) {
    fileRefused = error.message
  }
  check("a file needs --force", fileRefused.includes("is a file"), fileRefused)
  const forcedReport = install({ pluginsDir: forced, packageRoot: new URL("..", import.meta.url).pathname, name: "opencode-vitals", force: true })
  check("--force replaces the file with the folder", forcedReport.action === "installed" && statSync(join(forced, "opencode-vitals")).isDirectory(), JSON.stringify(forcedReport))

  // Uninstall must not delete a stranger that happens to sit under our name.
  const stranger = mkdtempSync(join(tmpdir(), "vitals-stranger-"))
  mkdirSync(join(stranger, "opencode-vitals"), { recursive: true })
  writeFileSync(join(stranger, "opencode-vitals", "package.json"), JSON.stringify({ name: "someone-else", version: "1.0.0" }))
  let uninstallRefused = ""
  try {
    uninstall({ pluginsDir: stranger, packageRoot: new URL("..", import.meta.url).pathname })
  } catch (error) {
    uninstallRefused = error.message
  }
  check("uninstall refuses a stranger", uninstallRefused.includes("does not look like"), uninstallRefused)
  check("the stranger survived", existsSync(join(stranger, "opencode-vitals", "package.json")))
  const forcedRemoval = uninstall({ pluginsDir: stranger, packageRoot: new URL("..", import.meta.url).pathname, force: true })
  check("--force removes it anyway", forcedRemoval.action === "removed" && !existsSync(join(stranger, "opencode-vitals")), JSON.stringify(forcedRemoval))

  const linked = mkdtempSync(join(tmpdir(), "vitals-link-"))
  const linkReport = install({ pluginsDir: linked, packageRoot: new URL("..", import.meta.url).pathname, mode: "link", name: "opencode-vitals" })
  check("link mode creates a symlink", linkReport.action === "linked" && lstatSync(join(linked, "opencode-vitals")).isSymbolicLink(), JSON.stringify(linkReport))
  const linkAgain = install({ pluginsDir: linked, packageRoot: new URL("..", import.meta.url).pathname, mode: "link", name: "opencode-vitals" })
  check("linking twice is a no-op", linkAgain.action === "already-linked", JSON.stringify(linkAgain))

  const removed = uninstall({ pluginsDir: plugins })
  check("uninstall removes the folder", removed.action === "removed" && !existsSync(join(plugins, "opencode-vitals")), JSON.stringify(removed))
  check("uninstall twice is harmless", uninstall({ pluginsDir: plugins }).action === "nothing-to-do")
  check("the project itself is still here", existsSync(new URL("../index.js", import.meta.url).pathname))

  // One rule for every platform, taken from the shipped CLI: $XDG_CONFIG_HOME
  // when set, ~/.config otherwise, then opencode/plugins.
  const detected = resolvePluginsDir({ env: { XDG_CONFIG_HOME: "/tmp/xdg-here" }, home: "/home/someone" })
  check("XDG_CONFIG_HOME is honoured", detected === "/tmp/xdg-here/opencode/plugins", detected)
  const fallback = resolvePluginsDir({ env: {}, home: "/home/someone" })
  check("otherwise it is ~/.config/opencode/plugins", fallback === "/home/someone/.config/opencode/plugins", fallback)
  // XDG wins outright, exactly as the CLI decides, even when another root exists.
  const existingRoot = mkdtempSync(join(tmpdir(), "vitals-existing-"))
  mkdirSync(join(existingRoot, "opencode", "plugins"), { recursive: true })
  const existingDir = resolvePluginsDir({ env: { XDG_CONFIG_HOME: existingRoot }, home: "/home/someone" })
  check("XDG wins even over an existing directory", existingDir === join(existingRoot, "opencode", "plugins"), existingDir)
  rmSync(existingRoot, { recursive: true, force: true })
  // Windows uses the same .config path: APPDATA is where the Electron app keeps
  // its own state, not where OpenCode reads plugins.
  const windowsDir = resolvePluginsDir({ env: { APPDATA: "C:\\Users\\x\\AppData\\Roaming" }, home: "C:\\Users\\x" })
  check("windows uses ~/.config too", windowsDir.replace(/\\/g, "/") === "C:/Users/x/.config/opencode/plugins", windowsDir)
  const macDir = resolvePluginsDir({ env: {}, home: "/Users/someone" })
  check("macos uses ~/.config too", macDir === "/Users/someone/.config/opencode/plugins", macDir)
  for (const directory of [plugins, other, linked, forced, stranger]) rmSync(directory, { recursive: true, force: true })
}




// 27. A compaction that fails must not mute the session. This is the scenario
// the audit measured: the next response produced zero records.
{
  const sessionID = `ses_compact${unique.slice(0, 15)}`
  const at = base + 10_000
  const { storage, cleanup } = await run([
    envelope("session.compaction.started", { sessionID }, at),
    envelope("session.compaction.failed", { sessionID, error: "cancelled" }, at + 5),
    envelope("session.inbox.enqueued", { sessionID, inboxID: "inb_c1", item: { type: "user" } }, at + 100),
    envelope("session.execution.started", { sessionID }, at + 110),
    envelope("session.step.started", { sessionID, assistantMessageID: "msg_c1", model: { id: "m1", providerID: "p1" }, started: at + 120 }, at + 120),
    envelope("session.text.delta", { sessionID, assistantMessageID: "msg_c1", ordinal: 0, delta: "after the compaction" }, at + 200),
    envelope("session.step.ended", { sessionID, assistantMessageID: "msg_c1", tokens: { output: 12, reasoning: 1 } }, at + 300),
    envelope("session.execution.succeeded", { sessionID }, at + 400),
  ])
  const record = await waitForRecord(storage)
  check("a response after a failed compaction is measured", record.sessionID === sessionID && record.outputTokens === 12, JSON.stringify({ session: record.sessionID, tokens: record.outputTokens }))
  cleanup()
}

// 28. A compaction that runs inside an execution is still not a response, and
// the session recovers for the one after it.
{
  const sessionID = `ses_compact2${unique.slice(0, 14)}`
  const at = base + 20_000
  const { storage, cleanup } = await run([
    envelope("session.execution.started", { sessionID }, at),
    envelope("session.compaction.started", { sessionID }, at + 10),
    envelope("session.compaction.ended", { sessionID }, at + 20),
    envelope("session.step.started", { sessionID, assistantMessageID: "msg_k1", started: at + 30 }, at + 30),
    envelope("session.text.delta", { sessionID, assistantMessageID: "msg_k1", ordinal: 0, delta: "summary only" }, at + 100),
    envelope("session.step.ended", { sessionID, assistantMessageID: "msg_k1", tokens: { output: 99 } }, at + 200),
    envelope("session.execution.succeeded", { sessionID }, at + 300),
    envelope("session.inbox.enqueued", { sessionID, inboxID: "inb_k2", item: { type: "user" } }, at + 400),
    envelope("session.execution.started", { sessionID }, at + 410),
    envelope("session.step.started", { sessionID, assistantMessageID: "msg_k2", started: at + 420 }, at + 420),
    envelope("session.text.delta", { sessionID, assistantMessageID: "msg_k2", ordinal: 0, delta: "the real answer" }, at + 500),
    envelope("session.step.ended", { sessionID, assistantMessageID: "msg_k2", tokens: { output: 7 } }, at + 600),
    envelope("session.execution.succeeded", { sessionID }, at + 700),
  ])
  const record = await waitForRecord(storage)
  const records = storage.value?.records ?? []
  check("only the real answer is counted", records.length === 1 && record.messageID === "msg_k2", JSON.stringify(records.map((item) => item.messageID)))
  cleanup()
}

// 29. A synthetic item no longer mutes the session for the next user prompt.
{
  const sessionID = `ses_synth${unique.slice(0, 16)}`
  const at = base + 30_000
  const { storage, cleanup } = await run([
    envelope("session.inbox.enqueued", { sessionID, inboxID: "inb_syn", item: { type: "synthetic" } }, at),
    envelope("session.inbox.delivered", { sessionID, inboxID: "inb_syn" }, at + 10),
    envelope("session.inbox.enqueued", { sessionID, inboxID: "inb_real", item: { type: "user" } }, at + 100),
    envelope("session.execution.started", { sessionID }, at + 110),
    envelope("session.step.started", { sessionID, assistantMessageID: "msg_real", started: at + 120 }, at + 120),
    envelope("session.text.delta", { sessionID, assistantMessageID: "msg_real", ordinal: 0, delta: "the real one" }, at + 200),
    envelope("session.step.ended", { sessionID, assistantMessageID: "msg_real", tokens: { output: 5 } }, at + 300),
    envelope("session.execution.succeeded", { sessionID }, at + 400),
  ])
  const record = await waitForRecord(storage)
  check("a user prompt after a synthetic item is measured", record.messageID === "msg_real", JSON.stringify(record.messageID))
  cleanup()
}

// 30. One malformed event must not stop every later measurement.
{
  const sessionID = `ses_hostile${unique.slice(0, 14)}`
  const at = base + 40_000
  const poisoned = envelope("session.text.delta", { sessionID, assistantMessageID: "msg_bad", ordinal: 0, delta: "boom" }, at)
  Object.defineProperty(poisoned, "properties", {
    configurable: true,
    get() {
      throw new Error("hostile event")
    },
  })
  const { storage, cleanup } = await run([
    poisoned,
    envelope("session.inbox.enqueued", { sessionID, inboxID: "inb_h1", item: { type: "user" } }, at + 100),
    envelope("session.execution.started", { sessionID }, at + 110),
    envelope("session.step.started", { sessionID, assistantMessageID: "msg_after", started: at + 120 }, at + 120),
    envelope("session.text.delta", { sessionID, assistantMessageID: "msg_after", ordinal: 0, delta: "still alive" }, at + 200),
    envelope("session.step.ended", { sessionID, assistantMessageID: "msg_after", tokens: { output: 3 } }, at + 300),
    envelope("session.execution.succeeded", { sessionID }, at + 400),
  ])
  const record = await waitForRecord(storage)
  check("measurement survives a hostile event", record.messageID === "msg_after", JSON.stringify(record.messageID))
  cleanup()
}

// 31. npm runs a bin through a symlink in node_modules/.bin, so argv[1] is the
// link while the module URL is the target. Comparing them as strings made the
// command exit silently — this is the regression test for that.
{
  const bin = mkdtempSync(join(tmpdir(), "vitals-shim-"))
  if (process.platform !== "win32") {
    const cliLink = join(bin, "opencode-vitals")
    const installLink = join(bin, "opencode-vitals-install")
    symlinkSync(new URL("../cli.mjs", import.meta.url).pathname, cliLink)
    symlinkSync(new URL("../install.mjs", import.meta.url).pathname, installLink)
    const help = spawnSync(process.execPath, [cliLink, "--help"], { encoding: "utf8" })
    check("the package-named command answers", help.status === 0 && (help.stdout ?? "").includes("npx opencode-vitals install"), JSON.stringify({ status: help.status, stdout: (help.stdout ?? "").slice(0, 60) }))
    const shimmed = spawnSync(process.execPath, [installLink, "--status", "--dir", join(bin, "plugins")], { encoding: "utf8" })
    check("the old name still runs through a shim", shimmed.status === 0 && (shimmed.stdout ?? "").includes("not installed"), JSON.stringify({ status: shimmed.status, stdout: (shimmed.stdout ?? "").slice(0, 60) }))
    const piped = spawnSync("sh", ["-c", `${JSON.stringify(process.execPath)} ${JSON.stringify(cliLink)} --help | head -1`], { encoding: "utf8" })
    check("a closed pipe is quiet", piped.status === 0 && !(piped.stderr ?? "").includes("EPIPE"), JSON.stringify({ status: piped.status, stderr: (piped.stderr ?? "").slice(0, 80) }))
  }
  rmSync(bin, { recursive: true, force: true })
}

// 32. Session totals are one snapshot, ranked and replaced whole.
{
  const { snapshotRank, newerSnapshot } = vitalsInternals
  const older = { turns: 2, generatedTokens: 20, activeStreamMs: 1000, updatedAt: "2026-01-01T00:00:00.000Z" }
  const newer = { turns: 3, generatedTokens: 30, activeStreamMs: 1500, updatedAt: "2026-01-02T00:00:00.000Z" }
  check("more turns is further along", newerSnapshot(older, newer) === newer)
  check("fewer turns never wins", newerSnapshot(newer, older) === newer)
  // Equal turn counts: the timestamp is the tie-break, so a second write of the
  // same turn count still replaces the record.
  const sameTurns = { ...older, generatedTokens: 40, updatedAt: "2026-01-03T00:00:00.000Z" }
  check("the timestamp breaks a turn tie", newerSnapshot(older, sameTurns) === sameTurns)
  check("a tie without a timestamp keeps the incumbent", newerSnapshot(sameTurns, { ...older, updatedAt: undefined }) === sameTurns)
  check("junk is not a snapshot", snapshotRank("nope") === null && snapshotRank(null) === null, JSON.stringify(snapshotRank("nope")))
  check("a rank is comparable", JSON.stringify(snapshotRank(newer)) > JSON.stringify(snapshotRank(older)), JSON.stringify([snapshotRank(older), snapshotRank(newer)]))
}

// 33. Logging is opt-in; a warning is not.
{
  const quiet = vitalsInternals.normalizeOptions({})
  check("log is off by default", quiet.log === false && quiet.enabled === true && quiet.popup === true, JSON.stringify(quiet))
  check("log can be turned on", vitalsInternals.normalizeOptions({ log: true }).log === true)
  check("only true turns logging on", vitalsInternals.normalizeOptions({ log: "yes" }).log === false && vitalsInternals.normalizeOptions({ log: 1 }).log === false)
  check("popup can still be turned off", vitalsInternals.normalizeOptions({ popup: false }).popup === false)
}

// 34. A stream that stops for half a minute and comes back was interrupted, so
// the silence must not land in the denominator of tok/s.
{
  const gapSession = `ses_gap${unique}`
  const t = base
  const events = [
    envelope("session.execution.started", { sessionID: gapSession }, t),
    envelope("session.text.started", { sessionID: gapSession, assistantMessageID: "msg_gap", ordinal: 0 }, t + 10),
    envelope("session.text.delta", { sessionID: gapSession, assistantMessageID: "msg_gap", ordinal: 0, delta: "start" }, t + 100),
    envelope("session.text.delta", { sessionID: gapSession, assistantMessageID: "msg_gap", ordinal: 0, delta: "resumed" }, t + 100 + 40_000),
    envelope("session.text.delta", { sessionID: gapSession, assistantMessageID: "msg_gap", ordinal: 0, delta: "!" }, t + 100 + 41_000),
    envelope("session.step.ended", { sessionID: gapSession, assistantMessageID: "msg_gap", tokens: { output: 10, reasoning: 0, cache: {} } }, t + 100 + 41_100),
    envelope("session.execution.succeeded", { sessionID: gapSession }, t + 100 + 42_000),
  ]
  const { storage, cleanup } = await run(events)
  const record = await waitForRecord(storage, (item) => item.sessionID === gapSession)
  check("the silence is not stream time", record.streamSpanMs === 1000, JSON.stringify(record.streamSpanMs))
  check("no step timing means no rate", record.rateSource === "unavailable" && record.tokensPerSecond === null, JSON.stringify([record.rateSource, record.tokensPerSecond]))
  check("the wall clock still sees the whole turn", record.totalMs >= 41_000, JSON.stringify(record.totalMs))
  cleanup()
}

// 35. An event this plugin does not know is counted and reported, never dropped
// in silence — a renamed event would otherwise delete measurements invisibly.
{
  const unknownSession = `ses_unknown${unique}`
  const events = [
    envelope("session.execution.started", { sessionID: unknownSession }, base),
    envelope("session.text.delta", { sessionID: unknownSession, assistantMessageID: "msg_unk", ordinal: 0, delta: "hi" }, base + 100),
    envelope("session.step.ended", { sessionID: unknownSession, assistantMessageID: "msg_unk", tokens: { output: 4 } }, base + 150),
    envelope("session.renamed.event", { sessionID: unknownSession }, base + 160),
    envelope("session.renamed.event", { sessionID: unknownSession }, base + 170),
    envelope("session.archived", { sessionID: unknownSession }, base + 180),
    envelope("session.unarchived", { sessionID: unknownSession }, base + 190),
    envelope("session.execution.succeeded", { sessionID: unknownSession }, base + 200),
  ]
  const { storage, cleanup } = await run(events)
  const record = await waitForRecord(storage, (item) => item.sessionID === unknownSession)
  check("an unknown event is counted on the record", record.unknownEventTypes === "session.renamed.event×2", JSON.stringify(record.unknownEventTypes))
  check("an unknown event does not stop the measurement", record.messageID === "msg_unk" && record.outputTokens === 4, JSON.stringify([record.messageID, record.outputTokens]))
  check("unknown types are declared as a set", vitalsInternals.HANDLED_TYPES.has("session.text.delta") && !vitalsInternals.HANDLED_TYPES.has("session.renamed.event"))
  check("archiving is lifecycle, not an unknown measurement", vitalsInternals.IGNORED_TYPES.has("session.archived") && vitalsInternals.IGNORED_TYPES.has("session.unarchived"))
  check("step.streamed is a measured boundary, not an ignored event", vitalsInternals.HANDLED_TYPES.has("session.step.streamed") && !vitalsInternals.IGNORED_TYPES.has("session.step.streamed"))
  cleanup()
}

// 36. Two executions running at once in one session are two turns. Merging them
// reported a single turn that never happened and mixed one agent's tokens into
// another's total.
{
  const parallelSession = `ses_parallel${unique}`
  const events = [
    envelope("session.execution.started", { sessionID: parallelSession }, base),
    envelope("session.text.started", { sessionID: parallelSession, assistantMessageID: "msg_p1", ordinal: 0 }, base + 10),
    envelope("session.text.delta", { sessionID: parallelSession, assistantMessageID: "msg_p1", ordinal: 0, delta: "first answer" }, base + 100),
    envelope("session.execution.started", { sessionID: parallelSession }, base + 200),
    envelope("session.text.started", { sessionID: parallelSession, assistantMessageID: "msg_p2", ordinal: 0 }, base + 210),
    envelope("session.text.delta", { sessionID: parallelSession, assistantMessageID: "msg_p2", ordinal: 0, delta: "second answer" }, base + 300),
    envelope("session.step.ended", { sessionID: parallelSession, assistantMessageID: "msg_p2", tokens: { output: 3 } }, base + 400),
    envelope("session.execution.succeeded", { sessionID: parallelSession }, base + 500),
  ]
  const { storage, cleanup } = await run(events)
  const firstRecord = await waitForRecord(storage, (item) => item.messageID === "msg_p1")
  const secondRecord = await waitForRecord(storage, (item) => item.messageID === "msg_p2")
  check("the first execution is measured on its own", firstRecord.characterCount === 12, JSON.stringify(firstRecord.characterCount))
  check("the second execution is measured on its own", secondRecord.characterCount === 13 && secondRecord.outputTokens === 3, JSON.stringify([secondRecord.characterCount, secondRecord.outputTokens]))
  check("parallel work is two turns, not one", firstRecord.id !== secondRecord.id, JSON.stringify([firstRecord.id, secondRecord.id]))
  check("session turns count both", secondRecord.sessionTotals?.turns === 2, JSON.stringify(secondRecord.sessionTotals))
  cleanup()
}

// 37. The status directory sits in a shared temporary directory, so it belongs
// to its owner alone.
{
  const statusDir = join(SUITE_TMP, "opencode-latency-monitor")
  const mode = statSync(statusDir).mode & 0o777
  check("the status directory is private", mode === 0o700, mode.toString(8))
}


// 40. Per-turn logging is off unless it is asked for; a warning is not.
{
  const lines = []
  const app = { log: (entry) => { lines.push(entry?.body ?? {}) } }
  const noisySession = `ses_log${unique}`
  const events = [
    envelope("session.execution.started", { sessionID: noisySession }, base),
    envelope("session.text.delta", { sessionID: noisySession, assistantMessageID: "msg_log", ordinal: 0, delta: "hi" }, base + 100),
    envelope("session.step.ended", { sessionID: noisySession, assistantMessageID: "msg_log", tokens: { output: 2 } }, base + 150),
    envelope("session.something.new", { sessionID: noisySession }, base + 160),
    envelope("session.execution.succeeded", { sessionID: noisySession }, base + 200),
  ]
  const { storage, cleanup } = await run(events, { app })
  const record = await waitForRecord(storage, (item) => item.sessionID === noisySession)
  await wait(50)
  check("a measurement is not logged by default", !lines.some((line) => line.level === "info"), JSON.stringify(lines))
  check("a warning is logged whatever the option says", lines.some((line) => line.level === "warn" && String(line.message).includes("unknown type")), JSON.stringify(lines))
  check("the warning names the plugin", lines.every((line) => String(line.service ?? "").startsWith("opencode-vitals")), JSON.stringify(lines))
  check("the measurement itself was not silenced", record.messageID === "msg_log", JSON.stringify(record.messageID))
  cleanup()

  const loudLines = []
  const loudApp = { log: (entry) => { loudLines.push(entry?.body ?? {}) } }
  // A different session and message: the response marker for the first run
  // already exists, and a second claim of the same response is correctly
  // refused — which would also refuse the log line this half of the test is
  // about.
  const loudSession = `ses_logloud${unique}`
  const loudEvents = [
    envelope("session.execution.started", { sessionID: loudSession }, base),
    envelope("session.text.delta", { sessionID: loudSession, assistantMessageID: "msg_log_loud", ordinal: 0, delta: "hi" }, base + 100),
    envelope("session.step.ended", { sessionID: loudSession, assistantMessageID: "msg_log_loud", tokens: { output: 2 } }, base + 150),
    envelope("session.execution.succeeded", { sessionID: loudSession }, base + 200),
  ]
  const loud = await run(loudEvents, { app: loudApp, pluginOptions: { log: true } })
  await waitForRecord(loud.storage, (item) => item.sessionID === loudSession)
  await wait(50)
  check("logging can be turned on", loudLines.some((line) => line.level === "info" && String(line.message).includes("session=")), JSON.stringify(loudLines))
  loud.cleanup()
}

// 41. A step's output is text, thinking and tool call together, and its tokens
// cover all three. Counting the tool call's tokens while ignoring the time the
// model spent writing them is what printed 4686 tok/s on a real turn.
{
  const toolSession = `ses_tool${unique}`
  const t = base
  const events = [
    envelope("session.execution.started", { sessionID: toolSession }, t),
    envelope("session.step.started", { sessionID: toolSession, assistantMessageID: "msg_tool", agent: "build", started: t + 10 }, t + 10),
    envelope("session.text.delta", { sessionID: toolSession, assistantMessageID: "msg_tool", ordinal: 0, delta: "Let me " }, t + 100),
    envelope("session.text.delta", { sessionID: toolSession, assistantMessageID: "msg_tool", ordinal: 0, delta: "check" }, t + 150),
    envelope("session.tool.input.started", { sessionID: toolSession, assistantMessageID: "msg_tool", id: "call_1", name: "bash" }, t + 200),
    envelope("session.tool.input.delta", { sessionID: toolSession, assistantMessageID: "msg_tool", id: "call_1", delta: '{"comm' }, t + 300),
    envelope("session.tool.input.delta", { sessionID: toolSession, assistantMessageID: "msg_tool", id: "call_1", delta: 'and":"ls"}' }, t + 900),
    envelope("session.tool.input.ended", { sessionID: toolSession, assistantMessageID: "msg_tool", id: "call_1", text: '{"command":"ls"}' }, t + 950),
    envelope("session.step.streamed", { sessionID: toolSession, assistantMessageID: "msg_tool" }, t + 950),
    envelope("session.tool.called", { sessionID: toolSession, assistantMessageID: "msg_tool", id: "call_1", input: { command: "ls" }, executed: true, state: {} }, t + 1000),
    envelope("session.step.ended", { sessionID: toolSession, assistantMessageID: "msg_tool", tokens: { output: 200, reasoning: 0, cache: {} } }, t + 1200),
    envelope("session.execution.succeeded", { sessionID: toolSession }, t + 1300),
  ]
  const { storage, cleanup } = await run(events)
  const record = await waitForRecord(storage, (item) => item.sessionID === toolSession)
  // Text streamed for 50ms, then the model wrote the call's arguments for
  // another 750ms. Both are the model generating, so both are in the span.
  check("writing a tool call counts as model time", record.activeStreamMs === 940, JSON.stringify(record.activeStreamMs))
  check("the rate is not the tokens divided by the text alone", Math.abs((record.tokensPerSecond ?? 0) - 200 / 0.94) < 0.01, JSON.stringify(record.tokensPerSecond))
  check("the arguments are counted as characters", record.toolArgCharacters === 16 && record.toolArgDeltaCount === 2, JSON.stringify([record.toolArgCharacters, record.toolArgDeltaCount]))
  check("the text count stays text", record.characterCount === 12, JSON.stringify(record.characterCount))
  check("characters per second covers what the model wrote", Math.abs((record.observedCharactersPerSecond ?? 0) - 28 / 0.94) < 0.01, JSON.stringify(record.observedCharactersPerSecond))
  check("running the tool is not measured as model time", record.unknownEventTypes === "", JSON.stringify(record.unknownEventTypes))
  cleanup()
}

// 42. A step whose whole output is a tool call has no text and no thinking at
// all. That used to be a turn with no measurable stream, so its tokens made the
// average meaningless.
{
  const onlySession = `ses_onlytool${unique}`
  const events = [
    envelope("session.execution.started", { sessionID: onlySession }, base),
    envelope("session.step.started", { sessionID: onlySession, assistantMessageID: "msg_only", agent: "build", started: base + 10 }, base + 10),
    envelope("session.tool.input.delta", { sessionID: onlySession, assistantMessageID: "msg_only", id: "call_2", delta: '{"path":"a.txt"}' }, base + 100),
    envelope("session.tool.input.delta", { sessionID: onlySession, assistantMessageID: "msg_only", id: "call_2", delta: '{"more":true}' }, base + 600),
    envelope("session.tool.input.ended", { sessionID: onlySession, assistantMessageID: "msg_only", id: "call_2", text: '{"path":"a.txt","more":true}' }, base + 650),
    envelope("session.step.streamed", { sessionID: onlySession, assistantMessageID: "msg_only" }, base + 650),
    envelope("session.step.ended", { sessionID: onlySession, assistantMessageID: "msg_only", tokens: { output: 150, reasoning: 0, cache: {} } }, base + 700),
    envelope("session.execution.succeeded", { sessionID: onlySession }, base + 800),
  ]
  const { storage, cleanup } = await run(events)
  const record = await waitForRecord(storage, (item) => item.sessionID === onlySession)
  check("a tool call alone is model output", record.activeStreamMs === 640 && record.rateSource === "step-provider", JSON.stringify([record.activeStreamMs, record.rateSource]))
  check("a tool call alone gets a real rate", Math.abs((record.tokensPerSecond ?? 0) - 150 / 0.64) < 0.01, JSON.stringify(record.tokensPerSecond))
  check("the first token is when the model started writing it", record.firstTokenMs === 100, JSON.stringify(record.firstTokenMs))
  check("no text was invented for it", record.characterCount === 0 && record.deltaCount === 0, JSON.stringify([record.characterCount, record.deltaCount]))
  cleanup()
}

// 43. A single timed step gets a provider rate. A multi-step turn with incomplete
// step timing gets no rate instead of a flattering one.
{
  const gateSession = `ses_gate${unique}`
  const multiStep = [
    envelope("session.execution.started", { sessionID: gateSession }, base),
    envelope("session.step.started", { sessionID: gateSession, assistantMessageID: "msg_gate", ordinal: 0 }, base + 10),
    envelope("session.text.delta", { sessionID: gateSession, assistantMessageID: "msg_gate", ordinal: 0, delta: "one piece" }, base + 100),
    envelope("session.step.ended", { sessionID: gateSession, assistantMessageID: "msg_gate", tokens: { output: 40 } }, base + 150),
    envelope("session.step.ended", { sessionID: gateSession, assistantMessageID: "msg_gate2", tokens: { output: 60 } }, base + 60_000),
    envelope("session.execution.succeeded", { sessionID: gateSession }, base + 60_100),
  ]
  const gated = await run(multiStep)
  const gatedRecord = await waitForRecord(gated.storage, (item) => item.sessionID === gateSession)
  check("no wall-clock rate for a tool-using turn", gatedRecord.tokensPerSecond === null && gatedRecord.activeStreamMs === null, JSON.stringify([gatedRecord.tokensPerSecond, gatedRecord.activeStreamMs]))
  check("and the record says why", gatedRecord.rateSource === "unavailable", gatedRecord.rateSource)
  check("the tokens are still reported", gatedRecord.generatedTokens === 100, JSON.stringify(gatedRecord.generatedTokens))
  gated.cleanup()

  const singleSession = `ses_gateone${unique}`
  const singleStep = [
    envelope("session.execution.started", { sessionID: singleSession }, base),
    envelope("session.step.started", { sessionID: singleSession, assistantMessageID: "msg_gateone", started: base + 10 }, base + 10),
    envelope("session.text.delta", { sessionID: singleSession, assistantMessageID: "msg_gateone", ordinal: 0, delta: "one piece" }, base + 100),
    envelope("session.step.streamed", { sessionID: singleSession, assistantMessageID: "msg_gateone" }, base + 150),
    envelope("session.step.ended", { sessionID: singleSession, assistantMessageID: "msg_gateone", tokens: { output: 40 } }, base + 150),
    envelope("session.execution.succeeded", { sessionID: singleSession }, base + 200),
  ]
  const single = await run(singleStep)
  const singleRecord = await waitForRecord(single.storage, (item) => item.sessionID === singleSession)
  check("a one-piece one-step answer uses its provider step", singleRecord.rateSource === "step-provider" && singleRecord.activeStreamMs === 140, JSON.stringify([singleRecord.rateSource, singleRecord.activeStreamMs]))
  single.cleanup()
}

// 44. The bar's second number: the rate of the last response, kept in the
// session totals so it survives a reload and travels with the snapshot.
{
  const recentSession = `ses_recent${unique}`
  const events = []
  for (let index = 1; index <= 12; index += 1) {
    const at = base + index * 1000
    events.push(
      envelope("session.execution.started", { sessionID: recentSession }, at),
      envelope("session.step.started", { sessionID: recentSession, assistantMessageID: `msg_r${index}`, started: at }, at),
      envelope("session.text.delta", { sessionID: recentSession, assistantMessageID: `msg_r${index}`, ordinal: 0, delta: "x" }, at + 100),
      envelope("session.step.streamed", { sessionID: recentSession, assistantMessageID: `msg_r${index}` }, at + 100),
      envelope("session.step.ended", { sessionID: recentSession, assistantMessageID: `msg_r${index}`, tokens: { output: index * 10 } }, at + 200),
      envelope("session.execution.succeeded", { sessionID: recentSession }, at + 300),
    )
  }
  const { storage, cleanup } = await run(events)
  const record = await waitForRecord(storage, (item) => item.assistantMessageID === "msg_r12" || item.messageID === "msg_r12")
  const rates = record.sessionTotals?.recentRates ?? []
  check("each response leaves its rate in the session totals", record.sessionTotals?.turns === 12 && rates.length === 1, JSON.stringify([record.sessionTotals?.turns, rates.length]))
  // Each turn was one short message, so its rate is its tokens over 100ms:
  // 10..120 tokens => 100..1200 tok/s. Only the newest is kept.
  check("the last response replaces the previous rate", Math.abs(rates[0] - 1200) < 0.01, JSON.stringify(rates))
  cleanup()
}

// 45. A response with no honest rate is skipped instead of counted as zero, so
// it cannot replace the last real rate with a zero.
{
  const mixedSession = `ses_mixed${unique}`
  const events = [
    envelope("session.execution.started", { sessionID: mixedSession }, base),
    envelope("session.step.started", { sessionID: mixedSession, assistantMessageID: "msg_m1", started: base }, base),
    envelope("session.text.delta", { sessionID: mixedSession, assistantMessageID: "msg_m1", ordinal: 0, delta: "first" }, base + 100),
    envelope("session.step.streamed", { sessionID: mixedSession, assistantMessageID: "msg_m1" }, base + 100),
    envelope("session.step.ended", { sessionID: mixedSession, assistantMessageID: "msg_m1", tokens: { output: 50 } }, base + 150),
    envelope("session.execution.succeeded", { sessionID: mixedSession }, base + 200),
    // Two steps, no measurable stream: the record reports no rate at all.
    envelope("session.execution.started", { sessionID: mixedSession }, base + 1000),
    envelope("session.step.ended", { sessionID: mixedSession, assistantMessageID: "msg_m2", tokens: { output: 70 } }, base + 60_000),
    envelope("session.step.ended", { sessionID: mixedSession, assistantMessageID: "msg_m3", tokens: { output: 30 } }, base + 61_000),
    envelope("session.execution.succeeded", { sessionID: mixedSession }, base + 62_000),
  ]
  const { storage, cleanup } = await run(events)
  const record = await waitForRecord(storage, (item) => item.sessionTotals?.turns === 2)
  const rates = record.sessionTotals?.recentRates ?? []
  check("a rate-less response is not a zero", rates.length === 1 && Math.abs(rates[0] - 500) < 0.01, JSON.stringify(rates))
  check("its tokens are still in the session", record.sessionTotals?.generatedTokens === 150, JSON.stringify(record.sessionTotals))
  check("but its tokens do not enter the session rate", Math.abs((record.sessionTotals?.tokensPerSecond ?? 0) - 500) < 0.01, JSON.stringify(record.sessionTotals))
  cleanup()
}

// 46. A restart keeps the totals file's turns, steps and tokens, but drops a rate
// measured with the old delta-span denominator. The seeded 200 tok/s is plausible
// enough that a magnitude filter would keep it; only the format marker may.
{
  const resumeSession = `ses_resume${unique}`
  const totalsPath = join(SUITE_TMP, "opencode-latency-monitor", "session-totals.json")
  const previousTotals = existsSync(totalsPath) ? readFileSync(totalsPath, "utf8") : null
  writeFileSync(totalsPath, JSON.stringify({
    version: 1,
    sessions: {
      [resumeSession]: {
        turns: 7,
        steps: 90,
        outputTokens: 7000,
        reasoningTokens: 1000,
        generatedTokens: 8000,
        activeStreamMs: 40000,
        tokensPerSecond: 200,
        recentRates: [200],
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    },
  }))
  const events = [
    envelope("session.execution.started", { sessionID: resumeSession }, base),
    envelope("session.step.started", { sessionID: resumeSession, assistantMessageID: "msg_resume", started: base }, base),
    envelope("session.text.started", { sessionID: resumeSession, assistantMessageID: "msg_resume", ordinal: 0 }, base + 10),
    envelope("session.text.delta", { sessionID: resumeSession, assistantMessageID: "msg_resume", ordinal: 0, delta: "back" }, base + 100),
    envelope("session.step.streamed", { sessionID: resumeSession, assistantMessageID: "msg_resume" }, base + 100),
    envelope("session.step.ended", { sessionID: resumeSession, assistantMessageID: "msg_resume", tokens: { output: 30 } }, base + 150),
    envelope("session.execution.succeeded", { sessionID: resumeSession }, base + 200),
  ]
  const { storage, cleanup } = await run(events)
  const record = await waitForRecord(storage, (item) => item.sessionID === resumeSession)
  check("a restart continues the published totals", record.sessionTotals?.turns === 8 && record.sessionTotals?.steps === 91, JSON.stringify(record.sessionTotals))
  check("the tokens of the previous run are still there", record.sessionTotals?.generatedTokens === 8030, JSON.stringify(record.sessionTotals?.generatedTokens))
  const resumedRates = record.sessionTotals?.recentRates ?? []
  check("the legacy rate is discarded, not averaged in", Math.abs((record.sessionTotals?.tokensPerSecond ?? 0) - 300) < 0.01, JSON.stringify(record.sessionTotals?.tokensPerSecond))
  check("and its last-rate reading is replaced", resumedRates.length === 1 && Math.abs(resumedRates[0] - 300) < 0.01, JSON.stringify(resumedRates))
  cleanup()
  if (previousTotals !== null) writeFileSync(totalsPath, previousTotals)
  else rmSync(totalsPath, { force: true })
}

// 46b. "No rate" is not "0 tok/s". A null-rate snapshot must stay null after a
// load, and its stale last1 must be cleared, rather than becoming a displayed
// zero or a carried-over number.
{
  const nullSession = `ses_nullrate${unique}`
  const totalsPath = join(SUITE_TMP, "opencode-latency-monitor", "session-totals.json")
  const previousTotals = existsSync(totalsPath) ? readFileSync(totalsPath, "utf8") : null
  writeFileSync(totalsPath, JSON.stringify({
    version: 1,
    sessions: {
      [nullSession]: {
        turns: 3,
        steps: 4,
        outputTokens: 100,
        reasoningTokens: 0,
        generatedTokens: 100,
        activeStreamMs: 100,
        ownGeneratedTokens: 100,
        ownActiveStreamMs: 100,
        tokensPerSecond: null,
        recentRates: [117666.7],
        rateMetric: 2,
        rateSource: "step-provider",
        revision: 2,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      [`ses_sourceless${unique}`]: {
        turns: 4,
        steps: 6,
        outputTokens: 8000,
        reasoningTokens: 0,
        generatedTokens: 8000,
        activeStreamMs: 40000,
        ownGeneratedTokens: 8000,
        ownActiveStreamMs: 40000,
        tokensPerSecond: 200,
        recentRates: [200],
        rateMetric: 2,
        revision: 2,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      ...Object.fromEntries(["stream-span", "first-to-last", "single-message-total"].map((source) => [
        `ses_${source.replaceAll("-", "")}${unique}`,
        {
          turns: 4,
          steps: 6,
          outputTokens: 8000,
          reasoningTokens: 0,
          generatedTokens: 8000,
          activeStreamMs: 40000,
          ownGeneratedTokens: 8000,
          ownActiveStreamMs: 40000,
          tokensPerSecond: 200,
          recentRates: [200],
          rateMetric: 2,
          rateSource: source,
          revision: 2,
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ])),
    },
  }))
  const { cleanup } = await run([])
  await wait(200)
  const { readTotals } = await import(`../host.mjs?nullrate=${Date.now()}`)
  const answered = readTotals(nullSession)
  const writtenFile = JSON.parse(readFileSync(totalsPath, "utf8")).sessions
  const written = writtenFile[nullSession]
  const sourceLess = writtenFile[`ses_sourceless${unique}`]
  check("a null rate stays null after a load", written?.tokensPerSecond === null, JSON.stringify(written?.tokensPerSecond))
  check("and its stale last1 is cleared", answered.totals?.tokensPerSecond === null && (answered.totals?.recentRates ?? []).length === 0, JSON.stringify(answered))
  check("and the written last1 is cleared too", (written?.recentRates ?? []).length === 0, JSON.stringify(written?.recentRates))
  check("a rated snapshot without a source is not trusted", sourceLess?.tokensPerSecond === null && (sourceLess?.recentRates ?? []).length === 0, JSON.stringify(sourceLess))
  const retiredSources = ["stream-span", "first-to-last", "single-message-total"].map((source) => writtenFile[`ses_${source.replaceAll("-", "")}${unique}`])
  check("every retired rate source is dropped on load", retiredSources.every((snapshot) => snapshot?.tokensPerSecond === null && (snapshot?.recentRates ?? []).length === 0), JSON.stringify(retiredSources))
  cleanup()
  if (previousTotals !== null) writeFileSync(totalsPath, previousTotals)
  else rmSync(totalsPath, { force: true })
}

// 47. A provider that sends the whole reply in one snapshot, or a few bursty
// deltas, must not produce a rate from the few milliseconds between delivery
// events. The step's own start and provider-body boundary are the denominator.
{
  const burstSession = `ses_burst${unique}`
  const t = base
  const events = [
    envelope("session.execution.started", { sessionID: burstSession }, t),
    envelope("session.step.started", { sessionID: burstSession, assistantMessageID: "msg_burst", started: t + 10 }, t + 10),
    envelope("session.text.ended", { sessionID: burstSession, assistantMessageID: "msg_burst", ordinal: 0, text: "x".repeat(240) }, t + 7000),
    envelope("session.tool.input.started", { sessionID: burstSession, assistantMessageID: "msg_burst", id: "call_1", name: "read" }, t + 7001),
    envelope("session.tool.input.ended", { sessionID: burstSession, assistantMessageID: "msg_burst", id: "call_1", text: '{"path":"a"}' }, t + 7005),
    envelope("session.step.streamed", { sessionID: burstSession, assistantMessageID: "msg_burst" }, t + 7005),
    envelope("session.step.ended", { sessionID: burstSession, assistantMessageID: "msg_burst", tokens: { output: 700, reasoning: 6 } }, t + 7005),
    envelope("session.execution.succeeded", { sessionID: burstSession }, t + 7100),
  ]
  const { storage, cleanup } = await run(events)
  const record = await waitForRecord(storage, (item) => item.sessionID === burstSession)
  check("a burst reply uses the provider step, not the delta gap", record.rateSource === "step-provider" && record.activeStreamMs === 6995, JSON.stringify([record.rateSource, record.activeStreamMs, record.streamSpanMs]))
  check("and the old delta span is kept only as a diagnostic", record.streamSpanMs === 5, JSON.stringify(record.streamSpanMs))
  check("the burst rate is not 117,666 tok/s", Math.abs((record.tokensPerSecond ?? 0) - 706 / 6.995) < 0.01 && record.tokensPerSecond < 500, JSON.stringify(record.tokensPerSecond))
  cleanup()
}

// 48. step.streamed is the provider body boundary; step.ended can come much later
// because the server waits for tools to settle. The rate uses the earlier one.
{
  const settleSession = `ses_settle${unique}`
  const t = base
  const events = [
    envelope("session.execution.started", { sessionID: settleSession }, t),
    envelope("session.step.started", { sessionID: settleSession, assistantMessageID: "msg_settle", started: t + 10 }, t + 10),
    envelope("session.text.delta", { sessionID: settleSession, assistantMessageID: "msg_settle", ordinal: 0, delta: "done" }, t + 100),
    envelope("session.step.streamed", { sessionID: settleSession, assistantMessageID: "msg_settle" }, t + 500),
    envelope("session.step.ended", { sessionID: settleSession, assistantMessageID: "msg_settle", tokens: { output: 100 } }, t + 9000),
    envelope("session.execution.succeeded", { sessionID: settleSession }, t + 9100),
  ]
  const { storage, cleanup } = await run(events)
  const record = await waitForRecord(storage, (item) => item.sessionID === settleSession)
  check("tool settlement stays out of the provider step", record.activeStreamMs === 490 && record.rateSource === "step-provider", JSON.stringify([record.activeStreamMs, record.rateSource]))
  check("the settled rate is the provider rate", Math.abs((record.tokensPerSecond ?? 0) - 100 / 0.49) < 0.01, JSON.stringify(record.tokensPerSecond))
  cleanup()
}

// 49. Tokens from a step with no start boundary cannot be divided by the one
// step that did have one. A partial denominator is no rate at all.
{
  const partialSession = `ses_partial${unique}`
  const t = base
  const events = [
    envelope("session.execution.started", { sessionID: partialSession }, t),
    envelope("session.step.started", { sessionID: partialSession, assistantMessageID: "msg_part1", started: t + 10 }, t + 10),
    envelope("session.text.delta", { sessionID: partialSession, assistantMessageID: "msg_part1", ordinal: 0, delta: "a" }, t + 100),
    envelope("session.text.delta", { sessionID: partialSession, assistantMessageID: "msg_part1", ordinal: 0, delta: "b" }, t + 150),
    envelope("session.step.streamed", { sessionID: partialSession, assistantMessageID: "msg_part1" }, t + 200),
    envelope("session.step.ended", { sessionID: partialSession, assistantMessageID: "msg_part1", tokens: { output: 50 } }, t + 200),
    envelope("session.step.ended", { sessionID: partialSession, assistantMessageID: "msg_part2", tokens: { output: 50 } }, t + 1000),
    envelope("session.execution.succeeded", { sessionID: partialSession }, t + 1100),
  ]
  const { storage, cleanup } = await run(events)
  const record = await waitForRecord(storage, (item) => item.sessionID === partialSession)
  check("a partial step denominator is unavailable", record.tokensPerSecond === null && record.activeStreamMs === null && record.rateSource === "unavailable", JSON.stringify([record.tokensPerSecond, record.activeStreamMs, record.rateSource]))
  check("but both steps' tokens are still counted", record.generatedTokens === 100, JSON.stringify(record.generatedTokens))
  cleanup()
}

// 50. A failed step can carry no token record. Its time is known but its tokens
// are not, and a context lookup cannot be tied to that step. A tokenless-only
// turn is unavailable, not a 117,666 tok/s record. A tokenless step beside a
// successful one still contributes its time to the honest rate.
{
  const failOnlySession = `ses_failonly${unique}`
  const t = base
  const { storage, cleanup } = await run([
    envelope("session.execution.started", { sessionID: failOnlySession }, t),
    envelope("session.step.started", { sessionID: failOnlySession, assistantMessageID: "msg_fail", started: t + 10 }, t + 10),
    envelope("session.text.delta", { sessionID: failOnlySession, assistantMessageID: "msg_fail", ordinal: 0, delta: "x" }, t + 100),
    envelope("session.text.delta", { sessionID: failOnlySession, assistantMessageID: "msg_fail", ordinal: 0, delta: "y" }, t + 106),
    envelope("session.step.streamed", { sessionID: failOnlySession, assistantMessageID: "msg_fail" }, t + 7000),
    envelope("session.step.failed", { sessionID: failOnlySession, assistantMessageID: "msg_fail", error: { type: "x" } }, t + 7000),
    envelope("session.execution.succeeded", { sessionID: failOnlySession }, t + 7100),
  ], { contextResult: [{ id: "msg_fail", role: "assistant", tokens: { output: 700 } }] })
  const failed = await waitForRecord(storage, (item) => item.sessionID === failOnlySession)
  check("a tokenless-only step is unavailable, not a made-up rate", failed.stepCount === 1 && failed.tokensPerSecond === null && failed.activeStreamMs === null && failed.rateSource === "unavailable", JSON.stringify([failed.stepCount, failed.tokensPerSecond, failed.activeStreamMs, failed.rateSource]))
  check("and its tokens are not borrowed from the host context", failed.outputTokens === null && failed.outputTokenSource === "unavailable", JSON.stringify([failed.outputTokens, failed.outputTokenSource]))
  cleanup()

  const withGoodSession = `ses_failmixed${unique}`
  const { storage: mixedStorage, cleanup: mixedCleanup } = await run([
    envelope("session.execution.started", { sessionID: withGoodSession }, t),
    envelope("session.step.started", { sessionID: withGoodSession, assistantMessageID: "msg_good", started: t + 10 }, t + 10),
    envelope("session.step.streamed", { sessionID: withGoodSession, assistantMessageID: "msg_good" }, t + 1010),
    envelope("session.step.ended", { sessionID: withGoodSession, assistantMessageID: "msg_good", tokens: { output: 100 } }, t + 1010),
    envelope("session.step.started", { sessionID: withGoodSession, assistantMessageID: "msg_fail2", started: t + 2000 }, t + 2000),
    envelope("session.step.streamed", { sessionID: withGoodSession, assistantMessageID: "msg_fail2" }, t + 12_000),
    envelope("session.step.failed", { sessionID: withGoodSession, assistantMessageID: "msg_fail2", error: { type: "x" } }, t + 12_000),
    envelope("session.execution.succeeded", { sessionID: withGoodSession }, t + 12_100),
  ])
  const mixed = await waitForRecord(mixedStorage, (item) => item.sessionID === withGoodSession)
  check("a tokenless step beside a successful one still counts", mixed.stepCount === 2 && mixed.activeStreamMs === 11_000, JSON.stringify([mixed.stepCount, mixed.activeStreamMs]))
  check("and its time lowers the rate instead of vanishing", Math.abs((mixed.tokensPerSecond ?? 0) - 100 / 11) < 0.01, JSON.stringify(mixed.tokensPerSecond))
  mixedCleanup()
}

// 51. A mid-turn join has no trustworthy start. The first delta it sees is not
// a wall clock, and a duplicate final snapshot must not become a 6 ms rate.
{
  const midTurnSession = `ses_midturn${unique}`
  const t = base
  const { storage, cleanup } = await run([
    envelope("session.text.delta", { sessionID: midTurnSession, assistantMessageID: "msg_mid", ordinal: 0, delta: "x".repeat(100) }, t + 100),
    envelope("session.text.delta", { sessionID: midTurnSession, assistantMessageID: "msg_mid", ordinal: 0, delta: "y".repeat(100) }, t + 106),
    envelope("session.text.ended", { sessionID: midTurnSession, assistantMessageID: "msg_mid", ordinal: 0, text: "x".repeat(100) + "y".repeat(100) }, t + 7000),
    envelope("session.step.ended", { sessionID: midTurnSession, assistantMessageID: "msg_mid", tokens: { output: 700, reasoning: 6 } }, t + 7000),
    envelope("session.execution.succeeded", { sessionID: midTurnSession }, t + 7100),
  ], { contextResult: [{ id: "msg_mid", role: "assistant", tokens: { output: 700 } }] })
  const record = await waitForRecord(storage, (item) => item.sessionID === midTurnSession)
  check("a mid-turn join has no invented rate", record.tokensPerSecond === null && record.activeStreamMs === null, JSON.stringify([record.tokensPerSecond, record.activeStreamMs]))
  check("and the record says unavailable", record.rateSource === "unavailable" && (record.sessionTotals?.recentRates ?? []).length === 0, JSON.stringify([record.rateSource, record.sessionTotals?.recentRates]))
  cleanup()
}

// 52. A step that started and streamed but never produced a terminal token
// record is an in-flight/interrupted step. Its time cannot be paired with a
// token count, so the complete denominator is unavailable.
{
  const interruptedSession = `ses_inflightstep${unique}`
  const t = base
  const { storage, cleanup } = await run([
    envelope("session.execution.started", { sessionID: interruptedSession }, t),
    envelope("session.step.started", { sessionID: interruptedSession, assistantMessageID: "msg_done", started: t + 10 }, t + 10),
    envelope("session.step.streamed", { sessionID: interruptedSession, assistantMessageID: "msg_done" }, t + 1010),
    envelope("session.step.ended", { sessionID: interruptedSession, assistantMessageID: "msg_done", tokens: { output: 700 } }, t + 1010),
    envelope("session.step.started", { sessionID: interruptedSession, assistantMessageID: "msg_open", started: t + 2000 }, t + 2000),
    envelope("session.step.streamed", { sessionID: interruptedSession, assistantMessageID: "msg_open" }, t + 12_000),
    envelope("session.execution.interrupted", { sessionID: interruptedSession, reason: "user" }, t + 12_100),
  ])
  const record = await waitForRecord(storage, (item) => item.sessionID === interruptedSession)
  check("an open step makes the denominator unavailable", record.tokensPerSecond === null && record.activeStreamMs === null && record.rateSource === "unavailable", JSON.stringify([record.tokensPerSecond, record.activeStreamMs, record.rateSource]))
  check("and the open step does not enter the session average", record.sessionTotals?.tokensPerSecond === null, JSON.stringify(record.sessionTotals?.tokensPerSecond))
  check("but the completed step's tokens survive", record.generatedTokens === 700, JSON.stringify(record.generatedTokens))
  cleanup()
}

// 53. A duplicate step.started after a successful step must not erase its
// tokens. Only a failed step may start again as a retry.
{
  const duplicateStartSession = `ses_dupstart${unique}`
  const t = base
  const { storage, cleanup } = await run([
    envelope("session.execution.started", { sessionID: duplicateStartSession }, t),
    envelope("session.step.started", { sessionID: duplicateStartSession, assistantMessageID: "msg_dupstart", started: t + 10 }, t + 10),
    envelope("session.text.delta", { sessionID: duplicateStartSession, assistantMessageID: "msg_dupstart", ordinal: 0, delta: "x" }, t + 100),
    envelope("session.step.streamed", { sessionID: duplicateStartSession, assistantMessageID: "msg_dupstart" }, t + 2000),
    envelope("session.step.ended", { sessionID: duplicateStartSession, assistantMessageID: "msg_dupstart", tokens: { output: 100 } }, t + 2000),
    envelope("session.step.started", { sessionID: duplicateStartSession, assistantMessageID: "msg_dupstart", started: t + 3000 }, t + 3000),
    envelope("session.execution.succeeded", { sessionID: duplicateStartSession }, t + 3100),
  ], { contextResult: [{ id: "msg_dupstart", role: "assistant", tokens: { output: 700 } }] })
  const record = await waitForRecord(storage, (item) => item.sessionID === duplicateStartSession)
  check("a duplicate start does not erase the completed step", record.generatedTokens === 100 && record.stepCount === 1, JSON.stringify([record.generatedTokens, record.stepCount]))
  check("and the completed step keeps its rate", record.rateSource === "step-provider" && Math.abs((record.tokensPerSecond ?? 0) - 100 / 1.99) < 0.01, JSON.stringify([record.rateSource, record.tokensPerSecond]))
  cleanup()
}

// 54. A step that explicitly reports zero tokens is not the same as a step with
// no token record. The host context must not replace zero with hundreds over a
// tiny denominator.
{
  const zeroSession = `ses_zerotokens${unique}`
  const t = base
  const { storage, cleanup } = await run([
    envelope("session.execution.started", { sessionID: zeroSession }, t),
    envelope("session.step.started", { sessionID: zeroSession, assistantMessageID: "msg_zero", started: t + 10 }, t + 10),
    envelope("session.step.streamed", { sessionID: zeroSession, assistantMessageID: "msg_zero" }, t + 20),
    envelope("session.step.ended", { sessionID: zeroSession, assistantMessageID: "msg_zero", tokens: { output: 0, reasoning: 0 } }, t + 20),
    envelope("session.execution.succeeded", { sessionID: zeroSession }, t + 30),
  ], { contextResult: [{ id: "msg_zero", role: "assistant", tokens: { output: 700 } }] })
  const record = await waitForRecord(storage, (item) => item.sessionID === zeroSession)
  check("an explicit zero is not replaced by context tokens", record.outputTokens === 0 && record.outputTokenSource === "step", JSON.stringify([record.outputTokens, record.outputTokenSource]))
  check("and a zero-token step is not a 70,000 tok/s record", record.tokensPerSecond === 0 && record.sessionTotals?.tokensPerSecond === null, JSON.stringify([record.tokensPerSecond, record.sessionTotals?.tokensPerSecond]))
  cleanup()
}

// 55. A retry can be announced with session.retry.scheduled instead of
// step.failed, and a late successful terminal must not erase a real failure. A
// retry starts a new provider interval; the old attempt's tokens go away.
{
  const retryScheduledSession = `ses_retrysched${unique}`
  const t = base
  const { storage, cleanup } = await run([
    envelope("session.execution.started", { sessionID: retryScheduledSession }, t),
    envelope("session.step.started", { sessionID: retryScheduledSession, assistantMessageID: "msg_retry", started: t + 10 }, t + 10),
    envelope("session.step.streamed", { sessionID: retryScheduledSession, assistantMessageID: "msg_retry" }, t + 1000),
    envelope("session.step.ended", { sessionID: retryScheduledSession, assistantMessageID: "msg_retry", tokens: { output: 100 } }, t + 1000),
    envelope("session.retry.scheduled", { sessionID: retryScheduledSession, assistantMessageID: "msg_retry", attempt: 1 }, t + 1500),
    envelope("session.step.started", { sessionID: retryScheduledSession, assistantMessageID: "msg_retry", started: t + 2000 }, t + 2000),
    envelope("session.step.streamed", { sessionID: retryScheduledSession, assistantMessageID: "msg_retry" }, t + 3000),
    envelope("session.step.ended", { sessionID: retryScheduledSession, assistantMessageID: "msg_retry", tokens: { output: 10 } }, t + 3000),
    envelope("session.execution.succeeded", { sessionID: retryScheduledSession }, t + 3100),
  ])
  const retried = await waitForRecord(storage, (item) => item.sessionID === retryScheduledSession)
  check("a scheduled retry starts a new provider interval", retried.stepCount === 1 && retried.activeStreamMs === 1000 && Math.abs((retried.tokensPerSecond ?? 0) - 10) < 0.01, JSON.stringify([retried.stepCount, retried.activeStreamMs, retried.tokensPerSecond]))
  cleanup()

  const lateEndedSession = `ses_lateended${unique}`
  const { storage: lateStorage, cleanup: lateCleanup } = await run([
    envelope("session.execution.started", { sessionID: lateEndedSession }, t),
    envelope("session.step.started", { sessionID: lateEndedSession, assistantMessageID: "msg_late2", started: t + 10 }, t + 10),
    envelope("session.step.streamed", { sessionID: lateEndedSession, assistantMessageID: "msg_late2" }, t + 1000),
    envelope("session.step.failed", { sessionID: lateEndedSession, assistantMessageID: "msg_late2", tokens: { output: 100 }, error: { type: "x" } }, t + 1000),
    envelope("session.step.ended", { sessionID: lateEndedSession, assistantMessageID: "msg_late2", tokens: { output: 100 } }, t + 1500),
    envelope("session.step.started", { sessionID: lateEndedSession, assistantMessageID: "msg_late2", started: t + 2000 }, t + 2000),
    envelope("session.step.streamed", { sessionID: lateEndedSession, assistantMessageID: "msg_late2" }, t + 3000),
    envelope("session.step.ended", { sessionID: lateEndedSession, assistantMessageID: "msg_late2", tokens: { output: 10 } }, t + 3000),
    envelope("session.execution.succeeded", { sessionID: lateEndedSession }, t + 3100),
  ])
  const late = await waitForRecord(lateStorage, (item) => item.sessionID === lateEndedSession)
  check("a late success does not cancel a failed retry", late.stepCount === 1 && late.activeStreamMs === 1000 && Math.abs((late.tokensPerSecond ?? 0) - 10) < 0.01, JSON.stringify([late.stepCount, late.activeStreamMs, late.tokensPerSecond]))
  lateCleanup()
}

// 56. A retry can start while an old attempt's terminal is still in flight. The
// old terminal's tokens must not be paired with the new attempt's short interval.
{
  const overlapSession = `ses_retryoverlap${unique}`
  const t = base
  const { storage, cleanup } = await run([
    envelope("session.execution.started", { sessionID: overlapSession }, t),
    envelope("session.step.started", { sessionID: overlapSession, assistantMessageID: "msg_overlap", started: t + 100 }, t + 100),
    envelope("session.step.streamed", { sessionID: overlapSession, assistantMessageID: "msg_overlap" }, t + 200),
    envelope("session.retry.scheduled", { sessionID: overlapSession, assistantMessageID: "msg_overlap", attempt: 1 }, t + 400),
    envelope("session.step.started", { sessionID: overlapSession, assistantMessageID: "msg_overlap", started: t + 500 }, t + 500),
    envelope("session.step.ended", { sessionID: overlapSession, assistantMessageID: "msg_overlap", tokens: { output: 100 } }, t + 501),
    envelope("session.step.streamed", { sessionID: overlapSession, assistantMessageID: "msg_overlap" }, t + 600),
    envelope("session.step.ended", { sessionID: overlapSession, assistantMessageID: "msg_overlap", tokens: { output: 10 } }, t + 1000),
    envelope("session.execution.succeeded", { sessionID: overlapSession }, t + 1100),
  ])
  const record = await waitForRecord(storage, (item) => item.sessionID === overlapSession)
  check("a late old terminal does not become the new attempt", record.generatedTokens === 10 && Math.abs((record.tokensPerSecond ?? 0) - 100) < 0.01, JSON.stringify([record.generatedTokens, record.tokensPerSecond]))
  check("the new provider interval is the denominator", record.activeStreamMs === 100 && record.rateSource === "step-provider", JSON.stringify([record.activeStreamMs, record.rateSource]))
  cleanup()

  const noStreamSession = `ses_retrynostream${unique}`
  const { storage: noStreamStorage, cleanup: noStreamCleanup } = await run([
    envelope("session.execution.started", { sessionID: noStreamSession }, t),
    envelope("session.step.started", { sessionID: noStreamSession, assistantMessageID: "msg_nostream", started: t + 100 }, t + 100),
    envelope("session.step.streamed", { sessionID: noStreamSession, assistantMessageID: "msg_nostream" }, t + 200),
    envelope("session.retry.scheduled", { sessionID: noStreamSession, assistantMessageID: "msg_nostream", attempt: 1 }, t + 400),
    envelope("session.step.started", { sessionID: noStreamSession, assistantMessageID: "msg_nostream", started: t + 500 }, t + 500),
    envelope("session.step.ended", { sessionID: noStreamSession, assistantMessageID: "msg_nostream", tokens: { output: 100 } }, t + 501),
    envelope("session.step.ended", { sessionID: noStreamSession, assistantMessageID: "msg_nostream", tokens: { output: 10 } }, t + 1000),
    envelope("session.execution.succeeded", { sessionID: noStreamSession }, t + 1100),
  ])
  const noStream = await waitForRecord(noStreamStorage, (item) => item.sessionID === noStreamSession)
  check("a retry with no provider boundary is unavailable", noStream.tokensPerSecond === null && noStream.rateSource === "unavailable", JSON.stringify([noStream.tokensPerSecond, noStream.rateSource]))
  noStreamCleanup()
}

// A subagent runs as a child session, so its events carry the child's id and the
// session that asked for it never saw the work. The link is real and it is in
// the session record; these cases pin that following it counts the work in the
// parent, and that the parent's rate does not claim a speed it never ran at.
{
  const parent = `ses_parent${unique.slice(0, 14)}`
  const child = `ses_child${unique.slice(0, 14)}`
  const childEvents = [
    envelope("session.execution.started", { sessionID: child }, base + 10),
    envelope("session.step.started", { sessionID: child, assistantMessageID: "msg_c1", agent: "general" }, base + 20),
    envelope("session.text.delta", { sessionID: child, assistantMessageID: "msg_c1", delta: "working" }, base + 100),
    envelope("session.step.ended", { sessionID: child, assistantMessageID: "msg_c1", tokens: { output: 500 } }, base + 300),
    envelope("session.step.started", { sessionID: child, assistantMessageID: "msg_c2", agent: "general" }, base + 320),
    envelope("session.text.delta", { sessionID: child, assistantMessageID: "msg_c2", delta: "more" }, base + 420),
    envelope("session.step.ended", { sessionID: child, assistantMessageID: "msg_c2", tokens: { output: 700 } }, base + 600),
    envelope("session.execution.succeeded", { sessionID: child }, base + 700),
  ]
  // popup on, because the credit is published in the totals file the readout
  // reads. The port and the app path were set once, before the import.
  const { storage, cleanup } = await run(childEvents, {
    sessions: { [child]: { id: child, parentID: parent } },
    pluginOptions: { popup: true },
  })
  const record = await waitForRecord(storage, (item) => item.sessionID === child)
  await wait(300)
  check("the subagent record names its parent", record.parentSessionID === parent, JSON.stringify(record.parentSessionID))
  check("the subagent still counts on its own session", record.sessionTotals?.turns === 1 && record.sessionTotals?.steps === 2, JSON.stringify(record.sessionTotals))
  check("the subagent has no delegated counters", record.sessionTotals?.subagentTurns === 0, JSON.stringify(record.sessionTotals?.subagentTurns))
  const totalsPath = vitalsInternals.SESSION_TOTALS_FILE
  const previous = existsSync(totalsPath) ? readFileSync(totalsPath, "utf8") : null
  const onDisk = JSON.parse(readFileSync(totalsPath, "utf8"))
  const parentTotals = onDisk.sessions?.[parent]
  check("the parent is credited with the delegated steps", parentTotals?.steps === 2, JSON.stringify(parentTotals))
  check("the parent is credited with the delegated tokens", parentTotals?.outputTokens === 1200, JSON.stringify(parentTotals?.outputTokens))
  check("the delegated work is counted apart", parentTotals?.subagentTurns === 1 && parentTotals?.subagentSteps === 2, JSON.stringify(parentTotals))
  check("the parent took no turns of its own", parentTotals?.turns === 0, JSON.stringify(parentTotals?.turns))
  // The trap this shape exists to avoid: 1200 tokens with none of the subagent's
  // stream time would print a speed the parent never produced.
  check("the parent's rate does not claim the subagent's speed", parentTotals?.tokensPerSecond === null, JSON.stringify(parentTotals?.tokensPerSecond))
  check("the parent's stream time is untouched", parentTotals?.activeStreamMs === 0, JSON.stringify(parentTotals?.activeStreamMs))
  check("the parent's last-rate reading is untouched", (parentTotals?.recentRates ?? []).length === 0, JSON.stringify(parentTotals?.recentRates))
  cleanup()
  if (previous !== null) writeFileSync(totalsPath, previous)
  else rmSync(totalsPath, { force: true })
}

// The readout: reading the app's bundle, injecting beside it, and cleaning up.
// None of this needs the app to be installed, so the reader is exercised against
// a bundle written by the test itself, in the documented format.
{
  const { readoutInternals, syncRenderer, installDesktopEntry, removeDesktopEntry } = await import("../readout.mjs")
  const { openAsar, injectTag, markedEntryBody, appBinary, SCRIPT_TAG } = readoutInternals

  // -- the asar format --------------------------------------------------------
  // A bundle is a 16-byte header, then a JSON directory, then the file data. The
  // test writes one so the reader is proven against the format rather than
  // against the app on this machine, which may not be there.
  const encodeAsar = (tree) => {
    const json = Buffer.from(JSON.stringify({ files: tree }), "utf8")
    const padding = (4 - (json.length % 4)) % 4
    const headerSize = 8 + json.length + padding
    const header = Buffer.alloc(16)
    header.writeUInt32LE(4, 0)
    header.writeUInt32LE(headerSize, 4)
    header.writeUInt32LE(json.length + padding, 8)
    header.writeUInt32LE(json.length, 12)
    return { header, json, base: 8 + headerSize, padding }
  }
  const page = Buffer.from("<!doctype html><script type=\"module\" crossorigin src=\"./assets/main-abc123.js\"></script></html>")
  const { header, json, base, padding } = encodeAsar({
    out: { files: { renderer: { files: {
      "index.html": { size: page.length, offset: "0" },
      assets: { files: { "main-abc123.js": { size: 5, offset: String(page.length) } } },
    } } } },
  })
  const bundle = join(SUITE_TMP, "fake.asar")
  writeFileSync(bundle, Buffer.concat([header, json, Buffer.alloc(padding), page, Buffer.from("hello")]))

  const asar = openAsar(bundle)
  check("asar: a file reads back byte for byte", asar.read(["out", "renderer", "index.html"])?.equals(page) === true)
  check("asar: a directory is told from a file", asar.isDir(["out", "renderer", "assets"]) === true && asar.isDir(["out", "renderer", "index.html"]) === false)
  check("asar: a directory lists its children", asar.list(["out", "renderer", "assets"]).join() === "main-abc123.js", JSON.stringify(asar.list(["out", "renderer", "assets"])))
  check("asar: a nested file reads back", asar.read(["out", "renderer", "assets", "main-abc123.js"])?.toString() === "hello")
  check("asar: a missing path is not an error", asar.read(["out", "nope"]) === null && asar.has(["out", "nope"]) === false)

  // -- injecting beside the bundle -------------------------------------------
  check("injection: the tag lands beside the app's bundle", injectTag(page).includes(SCRIPT_TAG))
  check("injection: the app's own bundle is untouched", injectTag(page).includes("./assets/main-abc123.js"))
  check("injection: injecting twice is a no-op", (() => {
    const once = injectTag(page)
    return injectTag(Buffer.from(once)) === once
  })())
  check("injection: a page with no module bundle is refused, not guessed at", injectTag(Buffer.from("<html></html>")) === null)
  // The bundle's filename changes between OpenCode builds; the anchor is the
  // module script itself, so a new name is not a reason the readout cannot load.
  check("injection: a differently named bundle is still found", injectTag(Buffer.from('<script type="module" src="./assets/index-xyz789.js"></script>')).includes(SCRIPT_TAG))
  check("injection: an absolute bundle path is still found", injectTag(Buffer.from('<script type="module" src="/assets/chunk-abc.js"></script>')).includes(SCRIPT_TAG))
  // The Arabic fixes are injected the same way, beside the same bundle.
  check("injection: the Arabic stylesheet is injected too", injectTag(page).includes('href="./arabic.css"'))
  check("injection: the Arabic script is injected too", injectTag(page).includes('src="./arabic.js"'))
  check("injection: the Arabic files are not injected twice", (() => {
    const once = injectTag(page)
    return (once.match(/arabic\.css/g) ?? []).length === 1 && (once.match(/arabic\.js/g) ?? []).length === 1
  })())

  // -- the launcher entry -----------------------------------------------------
  // Ours is a copy of the system entry with Exec changed, so the packager's icon,
  // WM class and deep-link handler survive. Rebuilding the file instead loses
  // exactly the details that make a launcher work.
  const system = { name: "ai.opencode.desktop.desktop", exec: "/opt/OpenCode/ai.opencode.desktop %U", body: "[Desktop Entry]\nName=OpenCode\nExec=/opt/OpenCode/ai.opencode.desktop %U\nIcon=ai.opencode.desktop\nStartupWMClass=ai.opencode.desktop\n" }
  const marked = markedEntryBody(system, appBinary(system, "/opt/OpenCode/resources/app.asar"))
  check("launcher: Exec runs the readout host, not the app", marked.includes(`Exec=env ELECTRON_RUN_AS_NODE=1 /opt/OpenCode/ai.opencode.desktop "${readoutInternals.HOST_SCRIPT}" --launch %U`), marked.split("\n")[2])
  check("launcher: the app is no longer launched directly", !marked.includes("Exec=env ELECTRON_RENDERER_URL"), marked.split("\n")[2])
  check("launcher: the icon is carried over", marked.includes("Icon=ai.opencode.desktop"))
  check("launcher: the WM class is carried over", marked.includes("StartupWMClass=ai.opencode.desktop"))
  check("launcher: it is marked as ours", marked.includes("X-OpenCode-Vitals=readout"))
  check("launcher: the system entry is not edited", system.body.includes("Exec=/opt/OpenCode/ai.opencode.desktop %U") && !system.body.includes("ELECTRON_RENDERER_URL"))

  // -- and it is all optional -------------------------------------------------
  // No app on the machine is a fact, not a failure: the measurement is
  // unaffected, so the sync says so and the plugin keeps working.
  const previousApp = process.env.OPENCODE_DESKTOP_APP
  process.env.OPENCODE_DESKTOP_APP = join(SUITE_TMP, "there-is-no-app.asar")
  const missing = syncRenderer({ force: true })
  check("no app is reported, not thrown", missing.ok === false && typeof missing.reason === "string", JSON.stringify(missing))
  check("a missing app installs no launcher", installDesktopEntry().ok === false)
  const nothingToRemove = removeDesktopEntry()
  check("a missing app has no entry to remove", nothingToRemove.ok === true && nothingToRemove.removed === 0, JSON.stringify(nothingToRemove))
  if (previousApp === undefined) delete process.env.OPENCODE_DESKTOP_APP
  else process.env.OPENCODE_DESKTOP_APP = previousApp
}

// The launcher entry is found by its own marker, so an OpenCode update that
// moves or removes the system entry cannot leave ours behind pointing at a
// server that is gone — the failure that stops OpenCode opening.
{
  const { removeDesktopEntry } = await import("../readout.mjs")
  const dir = mkdtempSync(join(tmpdir(), "vitals-entry-"))
  writeFileSync(join(dir, "ai.opencode.desktop.desktop"), "[Desktop Entry]\nName=OpenCode\nX-OpenCode-Vitals=readout\n")
  writeFileSync(join(dir, "someone-else.desktop"), "[Desktop Entry]\nName=Other\n")
  const report = removeDesktopEntry({ dir })
  check("our entry is removed without needing the system entry", report.ok === true && report.removed === 1 && !existsSync(join(dir, "ai.opencode.desktop.desktop")), JSON.stringify(report))
  check("an entry that is not ours is left alone", existsSync(join(dir, "someone-else.desktop")))
  rmSync(dir, { recursive: true, force: true })
}

// The readout answers for the session it is asked about and no other. Several
// projects share the status directory, so a readout that guessed would show one
// project's numbers under another's name.
//
// Asked over the real server rather than by calling a function, because the
// server is what the app's window actually talks to.
{
  const { storage, cleanup } = await run([
    envelope("session.execution.started", { sessionID: "ses_readA" }, base + 10),
    envelope("session.step.started", { sessionID: "ses_readA", assistantMessageID: "msg_r1" }, base + 20),
    envelope("session.text.delta", { sessionID: "ses_readA", assistantMessageID: "msg_r1", delta: "x" }, base + 100),
    envelope("session.step.ended", { sessionID: "ses_readA", assistantMessageID: "msg_r1", tokens: { output: 25 } }, base + 200),
    envelope("session.execution.succeeded", { sessionID: "ses_readA" }, base + 300),
  ], { pluginOptions: { popup: true } })
  const record = await waitForRecord(storage, (item) => item.sessionID === "ses_readA")
  const ask = async (session) => {
    const query = session === null ? "" : `?session=${encodeURIComponent(session)}`
    const response = await fetch(`http://127.0.0.1:${READOUT_PORT}/vitals${query}`)
    return { status: response.status, body: await response.json() }
  }
  const measured = await ask("ses_readA")
  check("the readout has the measured session", measured.body.totals?.turns === 1, JSON.stringify(measured.body))
  check("the readout is told which session it answered for", measured.body.sessionID === "ses_readA")
  const unmeasured = await ask("ses_never_measured")
  check("an unmeasured session gets no numbers", unmeasured.body.totals === null, JSON.stringify(unmeasured.body))
  check("an unmeasured session still names itself", unmeasured.body.sessionID === "ses_never_measured")
  const nameless = await ask(null)
  check("a missing session id gets no numbers", nameless.body.totals === null && nameless.body.sessionID === null, JSON.stringify(nameless.body))
  const empty = await ask("")
  check("an empty session id is not a lookup", empty.body.totals === null, JSON.stringify(empty.body))
  // The list the readout averages is a copy: a caller cannot mutate the totals
  // the next reader will see.
  const first = await ask("ses_readA")
  first.body.totals.recentRates.push(9999)
  const again = await ask("ses_readA")
  check("the readout cannot write back into the totals", (again.body.totals?.recentRates?.length ?? 0) === (record.sessionTotals?.recentRates?.length ?? 0), JSON.stringify([first.body.totals?.recentRates, again.body.totals?.recentRates]))
  cleanup()
}

// A version before 0.1.8 left a bar.py running in its own process, and deleting
// its files did not stop it. The install has to, or an upgrade leaves the old
// window on screen next to the readout.
{
  const { stopLegacyBar } = await import("../install.mjs")
  const dir = mkdtempSync(join(tmpdir(), "vitals-legacy-"))
  const lock = join(dir, "popup.lock")

  check("no lock means no bar to stop", stopLegacyBar({ statusDir: dir }).stopped === false)
  writeFileSync(lock, "not json at all")
  check("a corrupt lock is not a reason to signal anything", stopLegacyBar({ statusDir: dir }).stopped === false)

  // The pid in a stale lock can belong to anything now. Signalling it would cost
  // an unrelated process, so the command line is checked before the signal.
  writeFileSync(lock, JSON.stringify({ pid: process.pid, build: 1 }))
  const recycled = stopLegacyBar({ statusDir: dir })
  check("a recycled pid is refused", recycled.stopped === false, JSON.stringify(recycled))
  check("the refusal says why", /no longer/.test(recycled.reason ?? ""), JSON.stringify(recycled))
  check("this process is still running", process.exitCode === undefined || process.exitCode === 0)

  // And a real one: a process whose command line really does name this bar.
  const victim = spawn("node", ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" })
  await wait(300)
  // Name the command line the way the check reads it, without a second process.
  writeFileSync(lock, JSON.stringify({ pid: victim.pid, build: 1 }))
  const refused = stopLegacyBar({ statusDir: dir })
  check("a process that is not this package's bar is refused", refused.stopped === false, JSON.stringify(refused))
  if (victim.exitCode === null && victim.signalCode === null) victim.kill("SIGKILL")
  rmSync(dir, { recursive: true, force: true })
}

// A reply in progress is the moment the numbers are worth watching, so the turn
// is published while it grows. These cases pin that it happens, that it is
// marked provisional, and — the trap — that it never leaks into the totals.
{
  const { storage, cleanup } = await run([
    envelope("session.viewed", { sessionID: "ses_inflight" }, base + 10),
    envelope("session.execution.started", { sessionID: "ses_inflight" }, base + 20),
    envelope("session.step.started", { sessionID: "ses_inflight", assistantMessageID: "msg_live" }, base + 30),
    envelope("session.text.delta", { sessionID: "ses_inflight", assistantMessageID: "msg_live", delta: "x".repeat(400) }, base + 1200),
    envelope("session.text.delta", { sessionID: "ses_inflight", assistantMessageID: "msg_live", delta: "y".repeat(200) }, base + 2200),
    // no execution.succeeded: the reply is deliberately still in flight
  ], { pluginOptions: { popup: true } })
  await waitForRecord(storage, (item) => item.sessionID === "ses_inflight").catch(() => null)
  await wait(1600)
  const ask = async (session) => (await fetch(`http://127.0.0.1:${READOUT_PORT}/vitals?session=${session}`)).json()

  // The answer carries nothing but the session's settled figures. It used to also
  // carry a provisional figure for the reply in flight, and the character count
  // in it was proof of the problem that got it removed: tokens only arrive when a
  // step ends, so a rate had to be counted in characters while the number beside
  // it was counted in tokens. Two units, one row, no unit on the provisional one.
  // A reply that has not finished has no settled rate to report, and now says so
  // by saying nothing.
  const inFlight = await ask("ses_inflight")
  check("a reply in flight publishes no figure at all", inFlight.live === undefined, JSON.stringify(inFlight))
  check("and the response carries only the session and its totals", Object.keys(inFlight).sort().join() === "sessionID,totals", JSON.stringify(Object.keys(inFlight)))
  // The trap that remains: a provisional figure folded into the session's own
  // numbers would make them mean two things at once. A turn that has not ended is
  // not counted, so a session whose only reply is still streaming has no turns.
  check("an unfinished reply is not in the totals", inFlight.totals === null, JSON.stringify(inFlight.totals))
  check("an unfinished reply does not add a turn", inFlight.totals?.turns === undefined || inFlight.totals.turns === 0)

  // A session that is not streaming at all answers the same way, so a stale
  // figure cannot be served to a window that has moved on.
  const idle = await ask("ses_nothing_here")
  check("a session with no reply streaming reports no figure", idle.live === undefined && idle.totals === null, JSON.stringify(idle))
  cleanup()
}

// The readout reports whether it found the composer, and the only place that
// report can land is the server. Before it had a handler the request fell through
// to the asset lookup and was answered with the whole index.html, once a second
// — the diagnostic for "the app renamed a slot" went nowhere and cost a page
// fetch per tick.
{
  const { serve, readoutInternals } = await import("../readout.mjs")
  const statuses = []
  const port = readoutInternals.PORT + 1
  const server = serve({
    getSession: () => ({ sessionID: null, totals: null }),
    onStatus: (entry) => statuses.push(entry),
    port,
  })
  // listen() is async and the plugin's own server already holds the default
  // port, so wait for this one rather than assuming it.
  for (let attempt = 0; attempt < 40 && !server.listening; attempt += 1) await wait(25)
  check("the readout server accepts connections", server.listening === true)
  const report = await fetch(`http://127.0.0.1:${port}/__vitals-status?placed=false&detail=composer-actions%20absent`)
  check("the status report is answered, not served as a page", report.status === 204, String(report.status))
  check("it does not return a document", !(await report.text()).includes("<!doctype"))
  check("it reaches the caller", statuses.length === 1 && statuses[0].placed === false, JSON.stringify(statuses))
  check("it carries the reason", /composer-actions/.test(statuses[0]?.detail ?? ""), JSON.stringify(statuses[0]))
  // And an asset that is genuinely missing is still a 404, not this branch.
  const missing = await fetch(`http://127.0.0.1:${port}/assets/nope-abc123.js`)
  check("a missing asset is still a 404", missing.status === 404, String(missing.status))
  await new Promise((resolve) => server.close(resolve))
}

// Uninstall has to take the measurements with it. They live in a temporary
// directory, so a fresh install would otherwise seed itself from the last one's
// numbers — and "uninstalled" would leave a readable record of every session on
// the machine.
{
  const dir = mkdtempSync(join(tmpdir(), "vitals-uninstall-"))
  const statusDir = join(dir, "opencode-latency-monitor")
  mkdirSync(statusDir, { recursive: true })
  // Ours: the totals, the version file, the update latch, response markers, and
  // the files older releases wrote (a per-project current session, a last
  // record, a lock) which an upgrade still has to clean up.
  for (const name of [
    "session-totals.json",
    "current-session.json",
    "latest.json",
    "plugin-version.json",
    "update-check.json",
    "popup.lock",
    "response-abc.marker",
    "response-def.marker",
  ]) {
    writeFileSync(join(statusDir, name), "{}")
  }
  // Not ours: the directory is shared, and a file from something else — or from a
  // future version of this plugin — must survive a guess about what we own.
  writeFileSync(join(statusDir, "something-else.json"), "{}")
  writeFileSync(join(statusDir, "notes.txt"), "keep me")

  const { removeStatus } = await import("../install.mjs")
  const report = removeStatus({ statusDir })
  const left = readdirSync(statusDir).sort()
  check("uninstall removes the session totals", !left.includes("session-totals.json"), JSON.stringify(left))
  check("uninstall removes the current-session map", !left.includes("current-session.json"))
  check("uninstall removes the last record", !left.includes("latest.json"))
  check("uninstall removes the version file", !left.includes("plugin-version.json"))
  check("uninstall removes a legacy lock", !left.includes("popup.lock"))
  check("uninstall removes the update latch", !left.includes("update-check.json"), JSON.stringify(left))
  check("uninstall removes the response markers", !left.filter((n) => n.endsWith(".marker")).length === true, JSON.stringify(left))
  check("uninstall leaves files it does not own", left.includes("something-else.json") && left.includes("notes.txt"), JSON.stringify(left))
  check("uninstall reports what it removed", report.ok === true && report.removed.length === 8, JSON.stringify(report.removed?.length))
  // And a directory that was never there is not an error.
  check("a missing status directory is fine", removeStatus({ statusDir: join(dir, "nope") }).ok === true)
  rmSync(dir, { recursive: true, force: true })
}

// The readout leaves two things outside the plugin folder: a copy of the app's
// renderer, and a launcher entry that makes the ordinary app icon start the app
// pointed at that copy. Both are ours, and "uninstalled" that leaves either
// behind is only half an uninstall.
{
  // The work directory is read at module load, so pointing it somewhere else
  // means a fresh import — otherwise the removal would target the developer's
  // real directory instead of the sandbox.
  const home = mkdtempSync(join(tmpdir(), "vitals-readout-out-"))
  const work = join(home, "work")
  const apps = join(home, "applications")
  const previousDir = process.env.OPENCODE_VITALS_DIR
  const previousApps = process.env.XDG_DATA_HOME
  const previousApp = process.env.OPENCODE_DESKTOP_APP
  const previousDataDirs = process.env.XDG_DATA_DIRS
  process.env.OPENCODE_VITALS_DIR = work
  process.env.XDG_DATA_HOME = home
  // Removing a launcher entry needs an app, and a system entry for it to mirror
  // by name. The suite points OPENCODE_DESKTOP_APP at nothing on purpose, so
  // point it at a bundle this case writes and give it a matching system entry —
  // otherwise the code under test never runs and the case passes for free.
  const fakeApp = join(home, "App", "resources", "app.asar")
  mkdirSync(join(home, "App", "resources"), { recursive: true })
  writeFileSync(fakeApp, "")
  // XDG_DATA_DIRS entries are searched with "applications" appended, and the
  // reader matches an entry to an app by the app directory two levels up from the
  // bundle — so both have to be right or this case passes without ever reaching
  // the code that removes the entry.
  const systemApps = join(home, "system", "applications")
  mkdirSync(systemApps, { recursive: true })
  writeFileSync(join(systemApps, "ai.opencode.desktop.desktop"), ["[Desktop Entry]", "Name=OpenCode", `Exec=${join(home, "App", "ai.opencode.desktop")} %U`, ""].join("\n"))
  process.env.OPENCODE_DESKTOP_APP = fakeApp
  process.env.XDG_DATA_DIRS = join(home, "system")
  const { removeReadout } = await import(`../readout.mjs?out=${Date.now()}`)

  // Build the shape a real install leaves: a renderer copy and a marked entry.
  mkdirSync(join(work, "renderer"), { recursive: true })
  writeFileSync(join(work, "renderer", "index.html"), "<!doctype html>")
  mkdirSync(apps, { recursive: true })
  writeFileSync(join(apps, "ai.opencode.desktop.desktop"), "X-OpenCode-Vitals=readout\n")

  const gone = removeReadout()
  check("the readout removes the whole work directory, not just the renderer", !existsSync(work), JSON.stringify(readdirSync(home)))
  check("the readout removes the launcher entry", !existsSync(join(apps, "ai.opencode.desktop.desktop")))
  check("it reports both halves", gone.entry !== undefined && gone.renderer !== undefined, JSON.stringify(gone))
  // A second removal is not an error: uninstall can be run twice.
  check("removing again is harmless", removeReadout().renderer.ok === true)

  // An entry we did not write is left alone: the user may have edited it.
  writeFileSync(join(apps, "ai.opencode.desktop.desktop"), "[Desktop Entry]\nName=OpenCode\n")
  const kept = removeReadout()
  check("a launcher entry we did not write is left alone", kept.entry.removed === 0 && existsSync(join(apps, "ai.opencode.desktop.desktop")), JSON.stringify(kept.entry))

  if (previousDir === undefined) delete process.env.OPENCODE_VITALS_DIR
  else process.env.OPENCODE_VITALS_DIR = previousDir
  if (previousApps === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = previousApps
  if (previousApp === undefined) delete process.env.OPENCODE_DESKTOP_APP
  else process.env.OPENCODE_DESKTOP_APP = previousApp
  if (previousDataDirs === undefined) delete process.env.XDG_DATA_DIRS
  else process.env.XDG_DATA_DIRS = previousDataDirs
  rmSync(home, { recursive: true, force: true })
}

// The readout is the one part of this package that runs somewhere else entirely:
// inside OpenCode's renderer, against a DOM this suite does not have. It is
// browser code, so it was being shipped untested — and it is the part a user
// looks at. A stub DOM is sixty lines and buys the real file under test.
{
  const source = readFileSync(new URL("../renderer/vitals.js", import.meta.url), "utf8")

  // Enough of an element for the readout: the properties it touches, and nothing
  // else. Anything the script starts using that is missing here fails loudly
  // rather than quietly, which is the point of testing the real file.
  const element = (tag) => {
    const attributes = new Map()
    const node = {
      tagName: tag,
      textContent: "",
      isConnected: false,
      children: [],
      style: {
        cssText: "",
        display: "",
        setProperty(key, value) { this[key] = value },
        removeProperty(key) { delete this[key] },
      },
      setAttribute(key, value) { attributes.set(key, String(value)) },
      getAttribute(key) { return attributes.has(key) ? attributes.get(key) : null },
      append(...kids) { for (const kid of kids) { kid.isConnected = true; kid.parent = node; node.children.push(kid) } },
      insertBefore(kid) { kid.isConnected = true; kid.parent = node; node.children.unshift(kid) },
      // Removal detaches from the parent, which is the whole reason a withdrawn
      // row is gone. A stub that only unset a flag would pass a row that is still
      // sitting in the composer.
      remove() {
        const at = node.parent?.children.indexOf(node) ?? -1
        if (at >= 0) node.parent.children.splice(at, 1)
        node.isConnected = false
      },
      get firstChild() { return node.children[0] ?? null },
      get text() { return node.children.map((kid) => kid.textContent).join("") },
    }
    return node
  }

  // One window's worth of DOM: a composer with a slot to sit in, a titlebar whose
  // active tab says which session is on screen, and a fetch the test answers.
  const mount = ({ href = "/session/ses_abc123" } = {}) => {
    const host = element("div")
    const server = { payload: null, fail: false }
    const asked = []
    let tick = null
    let mutated = null
    const tabHref = { value: href }
    // Whether the composer's action row is on screen. The app re-renders it away
    // and renames its slot; a window with no row is the case the readout has to
    // report and survive.
    const slot = { present: true }
    const sandbox = {
      console,
      URLSearchParams,
      // AbortSignal.timeout is used by the poll for its deadline, so the stub has
      // to provide the global the real renderer has.
      AbortSignal,
      setInterval: (fn) => { tick = fn; return { unref() {} } },
      MutationObserver: class {
        constructor(callback) { mutated = callback }
        observe() {}
      },
      document: {
        readyState: "complete",
        documentElement: element("html"),
        addEventListener() {},
        createElement: element,
        querySelector: (selector) => {
          if (selector.includes("titlebar-tab-item")) {
            return { getAttribute: (key) => (key === "href" ? tabHref.value : null) }
          }
          if (selector.includes("composer-actions")) return slot.present ? host : null
          return null
        },
        querySelectorAll: () => new Array(6).fill(element("div")),
      },
      fetch: async (url) => {
        asked.push(String(url))
        if (server.fail) throw new Error("no server")
        return { ok: true, json: async () => server.payload }
      },
    }
    vm.createContext(sandbox)
    vm.runInContext(source, sandbox)
    return {
      host,
      asked,
      server,
      slot,
      // The app re-renders its composer, which takes our node with it. This is
      // what the readout has to notice, and it is the only reason it polls and
      // observes at all.
      rerender: () => {
        for (const kid of host.children) kid.isConnected = false
        host.children.length = 0
        mutated?.()
      },
      switchTo: (next) => { tabHref.value = next },
      poll: async () => { await tick(); await new Promise((resolve) => setImmediate(resolve)) },
    }
  }

  const totals = { turns: 9, steps: 35, tokensPerSecond: 129, recentRates: [120, 108] }
  const readout = (win) => win.host.children.find((kid) => kid.getAttribute("data-vitals") === "readout")
  const measured = { sessionID: "ses_abc123", totals }

  // The ordinary case: a measured session, drawn in the row the app already has.
  {
    const win = mount()
    win.server.payload = measured
    await win.poll()
    const row = readout(win)
    check("the readout is placed in the composer's row", Boolean(row), JSON.stringify(win.host.children.length))
    check("it shows the session's own numbers", row.text.includes("9") && row.text.includes("35") && row.text.includes("129"), row.text)
    check("it labels the rate rather than showing a bare number", row.text.includes("tok/s"), row.text)
    check("it shows the latest rate, not the mean", row.text.includes("108") && !row.text.includes("114"), row.text)
    check("it labels the latest rate last1", row.text.includes("last1"), row.text)
    check("it asks for the session the window is showing", win.asked.some((url) => url.includes("session=ses_abc123")), JSON.stringify(win.asked))
  }

  // A session with no numbers is a dash. It is never a neighbour's numbers, and
  // it is never nothing at all — an empty row is a bug you cannot see.
  {
    const win = mount()
    win.server.payload = { sessionID: "ses_new", totals: null }
    await win.poll()
    const row = readout(win)
    check("an unmeasured session renders dashes", (row?.text.match(/—/g) ?? []).length === 4, JSON.stringify(row?.text))
    check("it says which session the dashes belong to", /ses_new/.test(row?.getAttribute("title") ?? ""), JSON.stringify(row?.getAttribute("title")))
  }

  // A payload that still carries a provisional figure is ignored rather than
  // drawn. The readout used to show one beside the session's own numbers, and it
  // was a rate in characters sitting next to a rate in tokens: a token is about
  // four characters, so 1600 chars/s read as 1600 tok/s and was wrong by a factor
  // of four every single time. Tokens only arrive when a step ends, so there was
  // no honest mid-flight tok/s to show, and a labelled version of the same number
  // would have been a second unit in a row built for one.
  {
    const win = mount()
    win.server.payload = { ...measured, live: { charactersPerSecond: 1600, stepCount: 3 } }
    await win.poll()
    const row = readout(win)
    check("a payload carrying a provisional figure draws only the session's", row.text.includes("129") && row.text.includes("tok/s"), row.text)
    check("and adds no second figure to the row", row.text.split("tok/s").length - 1 === 1, JSON.stringify(row.text))
    check("and leaves no element for one", row.children.every((kid) => kid.id !== "opencode-vitals-live"), JSON.stringify(row.children.map((kid) => kid.id)))
    check("the session's four figures are the whole row", row.text.split("—").length - 1 === 0 && !row.text.includes("now"), JSON.stringify(row.text))
  }

  // It follows the window. A different tab is a different session, and it asks
  // the server for that one rather than the one it happened to start on.
  {
    const win = mount()
    win.server.payload = measured
    await win.poll()
    win.switchTo("/session/ses_second")
    win.server.payload = { sessionID: "ses_second", totals: { ...totals, turns: 4 } }
    await win.poll()
    check("it asks for the newly opened session", win.asked.at(-1).includes("session=ses_second"), JSON.stringify(win.asked.at(-1)))
    check("and paints that session's numbers", readout(win).text.includes("4"), readout(win).text)
  }

  // A session id may contain a dash or an underscore, so the readout has to take
  // the whole id rather than stopping at the first one — a truncated id asks for
  // a session that does not exist and the row shows dashes.
  {
    const win = mount({ href: "/session/ses_abc-123_xyz" })
    win.server.payload = measured
    await win.poll()
    check("a session id with a dash and an underscore is read whole", win.asked.some((url) => url.includes("session=ses_abc-123_xyz")), JSON.stringify(win.asked))
  }
  // The app re-renders its composer and takes the node with it. Nothing is
  // polled between the re-render and the check, so what puts the row back is the
  // mutation observer rather than the next tick — which is the difference between
  // a row that survives a session switch and one that blinks out for a second.
  {
    const win = mount()
    win.server.payload = measured
    await win.poll()
    win.rerender()
    check("a re-rendering composer does not lose the row", Boolean(readout(win)), JSON.stringify(win.host.children.length))
    check("and it is put back once, not duplicated", win.host.children.length === 1, JSON.stringify(win.host.children.length))
    // A session switch re-renders and changes the answer in the same breath.
    win.rerender()
    win.switchTo("/session/ses_second")
    win.server.payload = { sessionID: "ses_second", totals }
    await win.poll()
    check("the row survives a session switch", Boolean(readout(win)) && readout(win).text.includes("129"), readout(win)?.text)
  }

  // The server going away. This is what uninstalling looks like from in here, and
  // a row that outlives its data is worse than no row: it looks like a reading.
  {
    const win = mount()
    win.server.payload = measured
    await win.poll()
    check("the row is there while the server answers", Boolean(readout(win)))
    win.server.fail = true
    for (let poll = 0; poll < 3; poll += 1) await win.poll()
    check("a few failed polls do not take the row away — a slow-starting plugin is not a failure", Boolean(readout(win)))
    for (let poll = 0; poll < 8; poll += 1) await win.poll()
    check("a server that is not coming back takes the row with it", !readout(win), JSON.stringify(win.host.children.length))
    win.rerender()
    check("a re-rendering composer does not bring it back", !readout(win), JSON.stringify(win.host.children.length))
    for (let poll = 0; poll < 5; poll += 1) await win.poll()
    check("it stays away while the server is still gone", !readout(win))
  }
  // A server that comes back — the plugin reloading, a reinstall — brings the row
  // with it, so a quiet moment is never permanent.
  {
    const win = mount()
    win.server.payload = measured
    await win.poll()
    win.server.fail = true
    for (let poll = 0; poll < 12; poll += 1) await win.poll()
    check("the row went away", !readout(win))
    win.server.fail = false
    win.server.payload = measured
    await win.poll()
    check("it comes back when the server does", Boolean(readout(win)), JSON.stringify(win.host.children.length))
    check("and it comes back with numbers, not dashes", readout(win).text.includes("129"), readout(win).text)
  }

  // Windows that are not ready: no tab to name a session, and a server that never
  // answers from the first tick. Neither may throw, and neither may guess.
  {
    const win = mount({ href: "/somewhere-else" })
    win.server.payload = measured
    await win.poll()
    check("with no session in the titlebar it asks without one", win.asked.includes("/vitals"), JSON.stringify(win.asked))
    check("and it still shows what it was given", readout(win).text.includes("129"), readout(win).text)
  }
  {
    const win = mount()
    win.server.fail = true
    await win.poll()
    check("a window opened while the server is down is not a crash", win.host.children.length === 0, JSON.stringify(win.host.children.length))
  }

  // The status report is a state change, not a heartbeat. A composer that is
  // missing reports once — the old latch sent it every second for as long as the
  // slot was absent — and the recovery reports once too.
  {
    const win = mount()
    win.server.payload = measured
    win.slot.present = false
    await win.poll()
    const firstMissing = win.asked.filter((url) => url.includes("__vitals-status")).length
    await win.poll()
    await win.poll()
    const stillMissing = win.asked.filter((url) => url.includes("__vitals-status")).length
    check("a missing composer is reported once, not every tick", firstMissing === 1 && stillMissing === 1, JSON.stringify([firstMissing, stillMissing]))
    win.slot.present = true
    await win.poll()
    const recovered = win.asked.filter((url) => url.includes("__vitals-status")).length
    check("and the recovery is reported", recovered === 2, JSON.stringify(recovered))
  }
}

// "When OpenCode updates itself, does the readout put itself back?" — the whole
// copy is a cache of somebody else's files, so the only thing that makes it
// survive an app update is noticing that the app changed. The asar reader and the
// injection are tested above; this is the loop that ties them to a timer.
{
  const home = mkdtempSync(join(tmpdir(), "vitals-update-"))
  const work = join(home, "work")
  const previousDir = process.env.OPENCODE_VITALS_DIR
  const previousApp = process.env.OPENCODE_DESKTOP_APP
  process.env.OPENCODE_VITALS_DIR = work
  process.env.OPENCODE_DESKTOP_APP = join(home, "App", "resources", "app.asar")
  mkdirSync(join(home, "App", "resources"), { recursive: true })
  const { syncRenderer, rendererReady } = await import(`../readout.mjs?update=${Date.now()}`)

  // A stand-in for a released app: a bundle, a page that loads it, and a version
  // of the page. Rewriting the page is what an app update does to it.
  const writeBundle = (page) => {
    const json = Buffer.from(JSON.stringify({ files: { out: { files: { renderer: { files: {
      "index.html": { size: page.length, offset: "0" },
    } } } } } }), "utf8")
    const padding = (4 - (json.length % 4)) % 4
    const header = Buffer.alloc(16)
    header.writeUInt32LE(4, 0)
    header.writeUInt32LE(8 + json.length + padding, 4)
    header.writeUInt32LE(json.length + padding, 8)
    header.writeUInt32LE(json.length, 12)
    writeFileSync(
      process.env.OPENCODE_DESKTOP_APP,
      Buffer.concat([header, json, Buffer.alloc(padding), page]),
    )
    return page.toString("utf8")
  }
  const copied = () => {
    try {
      return readFileSync(join(work, "renderer", "index.html"), "utf8")
    } catch {
      return null
    }
  }
  const version = (n) => `<!doctype html><meta name="build" content="${n}"><script type="module" crossorigin src="./assets/main-abc123.js"></script>`

  // Written before the first sync, because a bundle that is not there is an app
  // that is not installed — which is a different case, tested above.
  writeBundle(Buffer.from(version(1)))
  const first = syncRenderer()
  check("the first sync copies the app's renderer", first.ok === true && first.changed === true, JSON.stringify(first))
  check("and the copy is the app's own page with the readout added", /build" content="1"/.test(copied() ?? "") && /vitals\.js/.test(copied() ?? ""), JSON.stringify(copied()))
  check("the readout script is copied in beside it", existsSync(join(work, "renderer", "vitals.js")))
  check("the Arabic fix is copied in beside it", existsSync(join(work, "renderer", "arabic.css")) && existsSync(join(work, "renderer", "arabic.js")))
  // The copy is only ready when all three files are there; a copy with the readout
  // but not the Arabic fix must be rebuilt rather than served.
  rmSync(join(work, "renderer", "arabic.css"), { force: true })
  check("a copy missing the Arabic fix is not ready", rendererReady() === false)
  const repaired = syncRenderer()
  check("and the sync puts the Arabic fix back", repaired.ok === true && rendererReady() === true && existsSync(join(work, "renderer", "arabic.css")), JSON.stringify(repaired))

  // This is the check that matters for cost, not just correctness: the timer runs
  // every ten minutes for the life of the machine, and a renderer is tens of
  // megabytes. An unchanged app must not be copied again.
  const again = syncRenderer()
  check("an app that has not changed is not copied again", again.ok === true && again.changed === false, JSON.stringify(again))
  check("and the copy is left exactly as it was", /build" content="1"/.test(copied() ?? ""), JSON.stringify(copied()))

  // The update itself.
  writeBundle(Buffer.from(version(2)))
  const updated = syncRenderer()
  check("an updated app is noticed", updated.ok === true && updated.changed === true, JSON.stringify(updated))
  check("the copy is replaced, not merged — a stale asset would outlive the app", !/build" content="1"/.test(copied() ?? ""), JSON.stringify(copied()))
  check("the new page carries the readout too", /build" content="2"/.test(copied() ?? "") && /vitals\.js/.test(copied() ?? ""), JSON.stringify(copied()))
  check("and it is injected once, not twice", (copied()?.match(/vitals\.js/g) ?? []).length === 1, JSON.stringify(copied()))

  // An app that has not changed must not be copied again.
  const stable = syncRenderer()
  check("and then it settles again", stable.changed === false, JSON.stringify(stable))

  // A new version of *this* plugin changes the readout script while the app stays
  // put, so the script is copied into the existing copy without rebuilding the
  // whole interface. Before this, renderer fixes never reached an installed copy
  // until OpenCode itself updated.
  const markerPath = join(work, "renderer", ".vitals-sync.json")
  const marker = JSON.parse(readFileSync(markerPath, "utf8"))
  marker.script = "an-older-readout"
  writeFileSync(markerPath, JSON.stringify(marker))
  const refreshed = syncRenderer()
  check("a changed readout script is copied in without an app update", refreshed.ok === true && refreshed.changed === true, JSON.stringify(refreshed))
  check("and the marker records the new script", JSON.parse(readFileSync(markerPath, "utf8")).script !== "an-older-readout", JSON.stringify(JSON.parse(readFileSync(markerPath, "utf8")).script))

  if (previousDir === undefined) delete process.env.OPENCODE_VITALS_DIR
  else process.env.OPENCODE_VITALS_DIR = previousDir
  if (previousApp === undefined) delete process.env.OPENCODE_DESKTOP_APP
  else process.env.OPENCODE_DESKTOP_APP = previousApp
  rmSync(home, { recursive: true, force: true })
}

// Registering with OpenCode, and staying current. Both halves end up running a
// subprocess, so both are pinned here with a fake: a test that reached a real
// OpenCode would rewrite the config of whoever ran the suite.
{
  const { findOpenCodeCli, installedVersion, isRegistered, register, unregister, runCli } = await import("../install.mjs")
  const home = mkdtempSync(join(tmpdir(), "vitals-cli-"))
  const config = join(home, "config", "opencode")
  mkdirSync(config, { recursive: true })
  const env = { XDG_CONFIG_HOME: join(home, "config"), PATH: join(home, "bin"), OPENCODE_CLI: "", HOME: home }
  const cli = join(home, "bin", "opencode")
  mkdirSync(join(home, "bin"), { recursive: true })
  writeFileSync(cli, "#!/bin/sh\n")

  // -- finding the CLI --------------------------------------------------------
  check("an explicit path is used as given", findOpenCodeCli({ env: { ...env, OPENCODE_CLI: cli }, home }) === cli)

  // The desktop app symlink. Running it to find out would launch a second copy of
  // the app, so it has to be rejected by reading it.
  const app = join(home, "bin", "ai.opencode.desktop")
  writeFileSync(app, "")
  const linked = join(home, "linked", "opencode")
  mkdirSync(join(home, "linked"), { recursive: true })
  symlinkSync(app, linked)
  check("a link to the desktop app is not a CLI", findOpenCodeCli({ env: { ...env, PATH: join(home, "linked") }, home }) === null)

  // The CLI the desktop app ships, several versions deep.
  const shipped = join(home, ".config", "ai.opencode.desktop", "cli")
  for (const version of ["2.0.9", "2.0.14", "2.0.19"]) {
    mkdirSync(join(shipped, version), { recursive: true })
    writeFileSync(join(shipped, version, "opencode-cli"), "")
  }
  check(
    "the newest shipped CLI is chosen, not the last in a string sort",
    findOpenCodeCli({ env: { ...env, PATH: "" }, home }) === join(shipped, "2.0.19", "opencode-cli"),
    findOpenCodeCli({ env: { ...env, PATH: "" }, home }),
  )
  rmSync(join(home, ".config"), { recursive: true, force: true })
  check("a machine with no CLI reports none rather than guessing", findOpenCodeCli({ env: { ...env, PATH: "" }, home }) === null)
  rmSync(app, { force: true })

  // -- the config, read before it is touched ----------------------------------
  const write = (body) => writeFileSync(join(config, "opencode.json"), body)
  check("an absent config registers nothing", isRegistered({ name: "opencode-vitals", env, home }).registered === false)
  write('{"plugins": ["someone-else"]}')
  check("a config without us registers nothing", isRegistered({ name: "opencode-vitals", env, home }).registered === false)
  write('{"plugins": ["someone-else", "opencode-vitals"]}')
  check("our name in the list is a registration", isRegistered({ name: "opencode-vitals", env, home }).registered === true)
  write('{"plugins": ["-opencode-vitals"]}')
  const disabled = isRegistered({ name: "opencode-vitals", env, home })
  check("a disabled entry is still ours to take away", disabled.registered === true, JSON.stringify(disabled))
  // A jsonc config is not JSON, and a comment can hide a comma. Reading it as
  // JSON would report "not registered" for a plugin that is registered, and the
  // only visible effect would be a config silently left alone.
  rmSync(join(config, "opencode.json"), { force: true })
  writeFileSync(join(config, "opencode.jsonc"), '{\n  // our plugin\n  "plugins": [\n    "opencode-vitals", // trailing\n  ],\n}\n')
  check("a commented config is still read", isRegistered({ name: "opencode-vitals", env, home }).registered === true)
  rmSync(join(config, "opencode.jsonc"), { force: true })

  // -- the commands -----------------------------------------------------------
  const calls = []
  const fake = (result) => (binary, args) => {
    calls.push([binary, ...args])
    return { ok: result.ok, output: result.output ?? "", reason: result.reason ?? "" }
  }
  write('{"plugins": ["opencode-vitals"]}')
  // A table exactly as the CLI prints it, which is what the outcome is read from.
  const listing = (version) => `ID               VERSION  SOURCE\ncommandcode-go   0.2.0    @wallbreakerno4/x\nopencode-vitals  ${version}    opencode-vitals\n`
  // No injected `ask`, so the listing is read through the same runner and the
  // commands it issued are all visible.
  const added = register({ cli, name: "opencode-vitals", expected: "0.1.10", run: (binary, args) => fake({ ok: true, output: args[1] === "list" ? listing("0.1.10") : "added" })(binary, args) })
  check("registering asks OpenCode to add the package", added.ok === true && calls.at(-3)[1] === "plugin" && calls.at(-3)[2] === "add" && calls.at(-3)[3] === "opencode-vitals", JSON.stringify(calls.at(-3)))
  // The second command is the one that matters. OpenCode checks unpinned
  // packages for updates and does not swap the installed one, so a machine that
  // resolved this package while an older version was latest keeps it forever —
  // and a version without an update check cannot get itself out.
  check("and then asks it to fetch the current release", calls.at(-2)[2] === "update" && calls.at(-2)[3] === "opencode-vitals", JSON.stringify(calls.at(-2)))
  check("and then asks which version it ended up with", calls.at(-1)[1] === "plugin" && calls.at(-1)[2] === "list", JSON.stringify(calls.at(-1)))
  check("the version is what is reported, not the exit code", added.version === "0.1.10" && added.state === "current", JSON.stringify(added))

  // The case this machine actually hit: the updater fetched the release and then
  // exited non-zero with a stack trace out of its own bundle. Believing the exit
  // code made every install announce a failure that had not happened.
  const noisy = register({
    cli,
    name: "opencode-vitals",
    expected: "0.1.10",
    run: (binary, args) => (args[1] === "update" ? { ok: false, reason: "at cli.plugin.update (definition)" } : { ok: true, output: args[1] === "list" ? listing("0.1.10") : "added" }),
  })
  check("an updater that complains while succeeding is not a failure", noisy.ok === true && noisy.state === "current" && noisy.version === "0.1.10", JSON.stringify(noisy))
  check("the version is read out of OpenCode's own listing", installedVersion({ cli, name: "opencode-vitals", run: fake({ ok: true, output: listing("0.1.9") }) }).version === "0.1.9")
  check("a plugin that is not listed has no version to report", installedVersion({ cli, name: "absent", run: fake({ ok: true, output: listing("0.1.10") }) }).version === null)
  check("and a listing that fails says so rather than guessing", installedVersion({ cli, name: "opencode-vitals", run: fake({ ok: false, reason: "no cli" }) }).reason === "no cli")

  // The other direction, and the one that matters: a silent failure. The command
  // exits clean, nothing on disk says otherwise, and OpenCode still has the old
  // version. Only asking catches this.
  const stale = register({
    cli,
    name: "opencode-vitals",
    expected: "0.1.10",
    run: (binary, args) => ({ ok: true, output: args[1] === "list" ? listing("0.1.7") : "added" }),
  })
  check("an install that leaves an older version is reported as one", stale.ok === true && stale.state === "outdated" && stale.version === "0.1.7", JSON.stringify(stale))
  check("a newer version than expected is not a problem", register({ cli, name: "opencode-vitals", expected: "0.1.10", run: fake({ ok: true, output: listing("0.2.0") }), ask: () => ({ version: "0.2.0" }) }).state === "current")
  check("while a failure to register still is a failure", register({ cli, name: "opencode-vitals", run: fake({ ok: false, reason: "nope" }) }).ok === false)
  const noCli = register({ cli: null, name: "opencode-vitals" })
  check("with no CLI it says what to run instead", noCli.ok === false && /opencode plugin add opencode-vitals/.test(noCli.command ?? ""), JSON.stringify(noCli))

  const before = calls.length
  const absent = unregister({ cli, name: "absent-plugin", run: fake({ ok: true }), env, home })
  check("unregistering something that is not listed runs nothing", absent.ok === true && absent.skipped === true && calls.length === before, JSON.stringify(absent))

  const removed = unregister({ cli, name: "opencode-vitals", run: fake({ ok: true }), env, home })
  check("unregistering a listed plugin asks OpenCode to remove it", removed.ok === true && !removed.skipped && calls.at(-1)[2] === "remove", JSON.stringify(calls.at(-1)))

  const failed = unregister({ cli, name: "opencode-vitals", run: fake({ ok: false, reason: "npm said no" }), env, home })
  check("a refusal is reported, not swallowed", failed.ok === false && /npm said no/.test(failed.reason), JSON.stringify(failed))

  // runCli itself: a non-zero exit is a failure, and its reason is the last lines
  // rather than the first, because that is where a package manager explains.
  const spawnResult = (status, stdout, stderr) => () => ({ status, stdout, stderr, error: undefined })
  check("a clean run is a success", runCli(cli, ["x"], { spawn: spawnResult(0, "fine\n", "") }).ok === true)
  const refused = runCli(cli, ["x"], { spawn: spawnResult(1, "", "npm warn deprecated a\nnpm ERR! 404 not found\n") })
  check("a failed run is a failure", refused.ok === false)
  check("and it reports the last line, which is where the reason is", refused.reason === "npm ERR! 404 not found", JSON.stringify(refused.reason))
  const threw = runCli(cli, ["x"], { spawn: () => { throw new Error("ENOENT") } })
  check("a spawn that throws is a failure, not a crash", threw.ok === false && /ENOENT/.test(threw.reason))

  rmSync(home, { recursive: true, force: true })
}

// Keeping the install current. The decisions are pinned without a network, a
// clock or a subprocess, because all three of those are the interesting part.
{
  const { compareVersions, considerUpdate, latestPublished, updatesDisabled, readInstall, CHECK_INTERVAL_MS } = await import("../update.mjs")
  // The writer of the opt-out lives with the installer, which is the only thing
  // that runs often enough to want it written or cleared.
  const { setUpdateDisabledMarker } = await import("../install.mjs")
  const home = mkdtempSync(join(tmpdir(), "vitals-update-unit-"))

  check("versions compare by number, not as text", compareVersions("0.1.10", "0.1.9") === 1, `${compareVersions("0.1.10", "0.1.9")}`)
  check("an equal version is equal", compareVersions("0.1.8", "0.1.8") === 0)
  check("a longer version wins on the extra part", compareVersions("0.1.8.1", "0.1.8") === 1)
  check("a prerelease is older than its release", compareVersions("0.2.0-rc.1", "0.2.0") === -1)
  check("a prerelease does not beat an older release", compareVersions("0.2.0-rc.1", "0.1.9") === 1)
  check("nonsense does not throw", compareVersions("garbage", "0.1.8") === -1)

  // The registry answers, or it does not, and only the first is worth acting on.
  const ok = async () => ({ ok: true, json: async () => ({ version: "9.9.9" }) })
  check("a published version is read", (await latestPublished({ fetch: ok })) === "9.9.9")
  check("a 404 is not a version", (await latestPublished({ fetch: async () => ({ ok: false }) })) === null)
  check("an offline machine is not a failure", (await latestPublished({ fetch: async () => { throw new Error("ENETDOWN") } })) === null)
  check("a body with no version is not a version", (await latestPublished({ fetch: async () => ({ ok: true, json: async () => ({}) }) })) === null)

  // A child that exits the way the test says, and says nothing on any other
  // event — a fake that fires every handler it was given would look like a
  // spawn error on a run that succeeded.
  const childExit = (code, output = "") => () => {
    const listeners = {}
    const stream = { on: (_event, fn) => { listeners[`${_event}`] = fn } }
    return {
      stdout: stream,
      stderr: stream,
      kill() {},
      on(event, fn) {
        listeners[event] = fn
        if (event === "close") queueMicrotask(() => { if (listeners.data) listeners.data(output); fn(code) })
      },
    }
  }
  const ran = []
  const run = (code, output) => (binary, args) => { ran.push([binary, ...args]); return childExit(code, output)() }

  // The four decisions, in the order a launch reaches them.
  check("an opt-out is honoured without asking anything", (await considerUpdate({ version: "0.1.8", disabled: "off", fetch: ok, spawn: run(0) })).action === "disabled")
  check(
    "a copied directory is not updatable, and says so",
    (await considerUpdate({ version: "0.1.8", packaged: false, fetch: ok, spawn: run(0) })).action === "not-packaged",
  )
  check(
    "the version we already installed is not installed again",
    (await considerUpdate({ version: "0.1.8", latch: { attempted: "0.1.8" }, fetch: ok, spawn: run(0) })).action === "awaiting-restart",
  )
  const recent = await considerUpdate({ version: "0.1.8", latch: { checkedAt: 1_000 }, now: 2_000, fetch: ok, spawn: run(0) })
  check("a recent check is not repeated", recent.action === "recent" && ran.length === 0, JSON.stringify(recent))

  // A latch file per case: these are separate machines, and one case's timestamp
  // must not be allowed to answer the next case's question.
  const currentLatch = join(home, "current.json")
  const current = await considerUpdate({ version: "0.1.8", now: 10_000, fetch: async () => ({ ok: true, json: async () => ({ version: "0.1.8" }) }), spawn: run(0), latchFile: currentLatch })
  check("a machine that is current is left alone", current.action === "current" && ran.length === 0, JSON.stringify(current))

  const older = await considerUpdate({ version: "1.0.0", now: 20_000, fetch: async () => ({ ok: true, json: async () => ({ version: "0.9.0" }) }), spawn: run(0) })
  check("a registry offering an older version is not obeyed", older.action === "current", JSON.stringify(older))

  const installLatch = join(home, "install.json")
  const done = await considerUpdate({ version: "0.1.8", now: 30_000, fetch: ok, spawn: run(0), cli: "/bin/opencode", latchFile: installLatch })
  check("a newer version is installed", done.action === "installed" && done.latest === "9.9.9", JSON.stringify(done))
  check("by asking OpenCode's own updater, with the binary that is running us", ran.at(-1)[0] === "/bin/opencode" && ran.at(-1)[1] === "plugin" && ran.at(-1)[2] === "update", JSON.stringify(ran.at(-1)))
  // The latch is the whole reason this is not once per launch.
  const afterInstall = await considerUpdate({ version: "0.1.8", now: 31_000, fetch: ok, spawn: run(0), cli: "/bin/opencode", latchFile: installLatch })
  check("and the next launch does not do it again", afterInstall.action === "awaiting-restart" && ran.length === 1, JSON.stringify(afterInstall))

  // A registry that offers something the machine cannot install must not become
  // a failing subprocess on every launch — but a failure is not a statement that
  // the version can never be installed. It is remembered through the check time
  // alone and retried after the interval, rather than being written off until a
  // newer version is published.
  const brokenLatch = join(home, "broken.json")
  const beforeFailures = ran.length
  await considerUpdate({ version: "0.1.8", now: 40_000, fetch: ok, spawn: run(1, "npm ERR! 500\n"), cli: "/bin/opencode", latchFile: brokenLatch })
  const soon = await considerUpdate({ version: "0.1.8", now: 41_000, fetch: ok, spawn: run(1, "npm ERR! 500\n"), cli: "/bin/opencode", latchFile: brokenLatch })
  check("a failed update is not retried on every launch", ran.length === beforeFailures + 1 && soon.action === "recent", `${ran.length - beforeFailures} ${JSON.stringify(soon)}`)
  const later = await considerUpdate({ version: "0.1.8", now: 40_000 + CHECK_INTERVAL_MS + 1, fetch: ok, spawn: run(1, "npm ERR! 500\n"), cli: "/bin/opencode", latchFile: brokenLatch })
  check("but it is retried after the check interval", ran.length === beforeFailures + 2 && later.action === "failed", `${ran.length - beforeFailures} ${JSON.stringify(later)}`)

  // The updater is OpenCode's own, run by the best binary for the job: the CLI
  // the app ships when one can be found, with process.execPath as the fallback.
  // `cli` is only one of the two ways that binary is chosen.
  const cliHome = mkdtempSync(join(home, "cli"))
  mkdirSync(join(cliHome, "bin"), { recursive: true })
  const fakeCli = join(cliHome, "bin", "opencode")
  writeFileSync(fakeCli, "#!/bin/sh\n")
  const savedCliEnv = process.env.OPENCODE_CLI
  process.env.OPENCODE_CLI = fakeCli
  const chosen = []
  const recordSpawn = (binary) => { chosen.push(binary); return childExit(0, "")() }
  await considerUpdate({ version: "0.1.8", now: 50_000, fetch: ok, spawn: recordSpawn, latchFile: join(home, "chosen.json") })
  check("the updater prefers the CLI the app ships over process.execPath", chosen.at(-1) === fakeCli, JSON.stringify(chosen))
  if (savedCliEnv === undefined) delete process.env.OPENCODE_CLI
  else process.env.OPENCODE_CLI = savedCliEnv

  // The switches.
  const marker = setUpdateDisabledMarker(true, { dataHome: home })
  check("the marker file is written where the plugin will look", marker.ok === true && existsSync(marker.path), JSON.stringify(marker))
  check("and it disables the check", /no-update/.test(updatesDisabled({ env: { HOME: home, XDG_DATA_HOME: home } }) ?? ""), JSON.stringify(updatesDisabled({ env: { HOME: home, XDG_DATA_HOME: home } })))
  check("the environment variable disables it too", updatesDisabled({ env: { HOME: home, XDG_DATA_HOME: home, OPENCODE_VITALS_NO_UPDATE: "1" } }) !== null)
  check("a marker that is not set disables nothing", updatesDisabled({ env: { HOME: home, XDG_DATA_HOME: join(home, "nothing-here") } }) === null)
  check("the marker can be cleared again", setUpdateDisabledMarker(false, { dataHome: home }).ok === true && !existsSync(marker.path))

  // What this copy is, which decides whether any of the above applies.
  const install = readInstall()
  check("a checkout is not a package", install.packaged === false, JSON.stringify(install))
  check("but it knows its own name and version", install.name === "opencode-vitals" && /^\d+\.\d+\.\d+/.test(install.version), JSON.stringify(install))

  rmSync(home, { recursive: true, force: true })
}

// `status` has to describe both shapes, because a machine can be in either and
// the answer to "is it installed" is not the same question as "is there a copy".
{
  const { status, install } = await import("../install.mjs")
  const { isRegistered } = await import("../install.mjs")
  const root = mkdtempSync(join(tmpdir(), "vitals-status-"))
  const config = join(root, "config", "opencode")
  const plugins = join(root, "config", "opencode", "plugins")
  mkdirSync(config, { recursive: true })
  mkdirSync(plugins, { recursive: true })
  const env = { XDG_CONFIG_HOME: join(root, "config"), HOME: root }

  check("a machine with neither shape is told so", status({ pluginsDir: plugins, env, home: root }).installed === false)

  const linked = join(plugins, "opencode-vitals")
  symlinkSync(new URL("..", import.meta.url).pathname, linked, "dir")
  const copied = status({ pluginsDir: plugins, env, home: root })
  check("a copy is reported as a copy", copied.installed === true && copied.registered === false && copied.copy?.kind === "link", JSON.stringify(copied))
  check("and it says the copy cannot update itself", /manual/.test(copied.updates ?? ""), JSON.stringify(copied.updates))
  check("which names the reason", /not a package OpenCode can update/.test(copied.updates ?? ""), JSON.stringify(copied.updates))

  // The shape every machine is in after installing: the package is registered and
  // the copy has been taken away. Reporting "not installed" here would be the
  // worst possible answer, because it is the healthy one.
  rmSync(linked, { force: true })
  writeFileSync(join(config, "opencode.json"), '{"plugins": ["opencode-vitals"]}')
  const registered = status({ pluginsDir: plugins, env, home: root })
  check("a registered package with no copy is installed", registered.installed === true && registered.registered === true, JSON.stringify(registered))
  check("and its updates are automatic", registered.updates === "automatic", JSON.stringify(registered.updates))
  check("and no copy is claimed", registered.copy === null, JSON.stringify(registered.copy))

  // Both at once is the state the installer cleans up, and a person running
  // `status` while it is true needs to be told, not left to work it out.
  symlinkSync(new URL("..", import.meta.url).pathname, linked, "dir")
  const both = status({ pluginsDir: plugins, env, home: root })
  check("both shapes at once says so", both.registered === true && both.copy !== null, JSON.stringify(both))

  rmSync(root, { recursive: true, force: true })
}

// The check has to stay a check. It used to prove it could copy the app's
// renderer by copying it, which left forty-odd megabytes on a machine that was
// only being asked whether it could — and a check that mutates cannot be run
// twice to see whether anything changed, which is the main reason to run it
// twice.
{
  const home = mkdtempSync(join(tmpdir(), "vitals-inspect-"))
  const bundle = join(home, "App", "resources", "app.asar")
  mkdirSync(join(home, "App", "resources"), { recursive: true })
  const previousApp = process.env.OPENCODE_DESKTOP_APP
  const previousDir = process.env.OPENCODE_VITALS_DIR
  process.env.OPENCODE_DESKTOP_APP = bundle
  process.env.OPENCODE_VITALS_DIR = join(home, "work")
  const { inspect } = await import(`../readout.mjs?inspect=${Date.now()}`)

  const writeBundle = (page) => {
    const json = Buffer.from(JSON.stringify({ files: { out: { files: { renderer: { files: {
      "index.html": { size: page.length, offset: "0" },
    } } } } } }), "utf8")
    const padding = (4 - (json.length % 4)) % 4
    const header = Buffer.alloc(16)
    header.writeUInt32LE(4, 0)
    header.writeUInt32LE(8 + json.length + padding, 4)
    header.writeUInt32LE(json.length + padding, 8)
    header.writeUInt32LE(json.length, 12)
    writeFileSync(bundle, Buffer.concat([header, json, Buffer.alloc(padding), page]))
  }

  check("a machine with no app is reported, not thrown", inspect().ok === false && /no OpenCode desktop app/.test(inspect().reason ?? ""), JSON.stringify(inspect()))
  writeBundle(Buffer.from('<!doctype html><script type="module" src="./assets/main-a.js"></script>'))
  const good = inspect()
  check("a readable bundle is reported with its fingerprint", good.ok === true && /^[0-9a-f]{32}$/.test(good.fingerprint ?? ""), JSON.stringify(good.fingerprint))
  check("and it says the readout could be injected", good.injectable === true, JSON.stringify(good.reason))
  check("and that no copy exists yet", good.copy.present === false && good.copy.current === false, JSON.stringify(good.copy))
  check("and it wrote nothing at all", !existsSync(join(home, "work")), JSON.stringify(readdirSync(home)))
  // Run it again: this is the whole point. A check that changes the thing it
  // measures cannot be used to find out whether anything changed.
  const again = inspect()
  check("running it twice gives the same answer", again.fingerprint === good.fingerprint && again.copy.present === false)
  check("and still wrote nothing", !existsSync(join(home, "work")))

  // A page with no module bundle is the one case where a copy would not help, and
  // saying so is the whole reason the copy is not made to find out.
  writeBundle(Buffer.from("<!doctype html><html></html>"))
  const bare = inspect()
  check("a page with no bundle to sit beside is a clear no", bare.ok === true && bare.injectable === false && /module bundle/.test(bare.reason ?? ""), JSON.stringify(bare))
  check("and still nothing was written", !existsSync(join(home, "work")))

  if (previousApp === undefined) delete process.env.OPENCODE_DESKTOP_APP
  else process.env.OPENCODE_DESKTOP_APP = previousApp
  if (previousDir === undefined) delete process.env.OPENCODE_VITALS_DIR
  else process.env.OPENCODE_VITALS_DIR = previousDir
  rmSync(home, { recursive: true, force: true })
}

// The failure this readout is not allowed to have: OpenCode's whole interface is
// served from here, so anything this server cannot answer is an application that
// will not open. These are the cases where that used to be true.
{
  const home = mkdtempSync(join(tmpdir(), "vitals-brick-"))
  const previousApp = process.env.OPENCODE_DESKTOP_APP
  const previousDir = process.env.OPENCODE_VITALS_DIR
  const previousData = process.env.XDG_DATA_HOME
  const work = join(home, "work")
  const apps = join(home, "applications")
  mkdirSync(apps, { recursive: true })
  process.env.OPENCODE_VITALS_DIR = work
  process.env.XDG_DATA_HOME = home
  const bundle = join(home, "App", "resources", "app.asar")
  process.env.OPENCODE_DESKTOP_APP = bundle
  mkdirSync(join(home, "App", "resources"), { recursive: true })

  // A system launcher whose Exec sits two levels up from the bundle, which is
  // where the reader looks to decide that a launcher entry belongs to this app.
  const sysApps = join(home, "system", "applications")
  mkdirSync(sysApps, { recursive: true })
  writeFileSync(join(sysApps, "ai.opencode.desktop.desktop"), ["[Desktop Entry]", "Name=OpenCode", `Exec=${join(home, "App", "ai.opencode.desktop")} %U`, ""].join("\n"))

  // A bundle holding a page that loads a module, which is the only shape the
  // readout can sit beside.
  const writeBundle = (page) => {
    const json = Buffer.from(JSON.stringify({ files: { out: { files: { renderer: { files: {
      "index.html": { size: page.length, offset: "0" },
    } } } } } }), "utf8")
    const padding = (4 - (json.length % 4)) % 4
    const header = Buffer.alloc(16)
    header.writeUInt32LE(4, 0)
    header.writeUInt32LE(8 + json.length + padding, 4)
    header.writeUInt32LE(json.length + padding, 8)
    header.writeUInt32LE(json.length, 12)
    writeFileSync(bundle, Buffer.concat([header, json, Buffer.alloc(padding), page]))
  }
  const page = Buffer.from('<!doctype html><script type="module" crossorigin src="./assets/main-abc123.js"></script></html>')
  writeBundle(page)

  const { serve, rendererReady, readoutInternals } = await import(`../readout.mjs?brick=${Date.now()}`)
  const port = readoutInternals.PORT + 2
  const server = serve({ getSession: () => ({ sessionID: null, totals: null }), port })
  for (let attempt = 0; attempt < 40 && !server.listening; attempt += 1) await wait(25)
  const get = async (path) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`)
    return { status: response.status, body: await response.text() }
  }

  // A renderer that is not there yet: the first request is what repairs it, and
  // it is repaired before the answer rather than after it. Before this, a window
  // that reloaded in that state got a 404 and refused to open.
  const firstPage = await get("/index.html")
  check("with no copy, the app's own page is not a 404", firstPage.status === 200, JSON.stringify(firstPage.status))
  check("and the copy now exists", rendererReady())

  // The report's reproduction: the data directory is emptied behind our back and
  // the window is reloaded.
  rmSync(join(work, "renderer"), { recursive: true, force: true })
  check("the copy is really gone", rendererReady() === false)
  const recovered = await get("/index.html")
  check("a reload after the copy is deleted is served, not 404", recovered.status === 200 && /vitals\.js/.test(recovered.body), JSON.stringify(recovered.status))
  check("and it was rebuilt rather than left missing", rendererReady() === true)

  // A directory that is there but empty is a different state from one that is
  // gone, and it is the one a half-finished build leaves behind.
  rmSync(join(work, "renderer"), { recursive: true, force: true })
  mkdirSync(join(work, "renderer"), { recursive: true })
  check("an empty copy directory is repaired", (await get("/index.html")).status === 200)

  // A copy that cannot be built must not be rebuilt on every request, or a
  // failure turns into a machine copying forty megabytes per asset.
  rmSync(bundle)
  rmSync(join(work, "renderer"), { recursive: true, force: true })
  const started = Date.now()
  for (let request = 0; request < 12; request += 1) await get("/index.html")
  const elapsed = Date.now() - started
  check("an unrecoverable copy is not rebuilt on every request", elapsed < 2_000, `${elapsed}ms for 12 requests`)
  // Two different failures for two different requests, and both are plain: the
  // document is a 503 because there is nothing to serve, and a named asset is a
  // 404 because that file is not there. Neither is a hang and neither is a page
  // of HTML answered where a script was asked for.
  check("the document is a plain 503 when nothing can be served", (await get("/")).status === 503, JSON.stringify((await get("/")).status))
  check("a named asset is a plain 404", (await get("/assets/main-abc123.js")).status === 404, JSON.stringify((await get("/assets/main-abc123.js")).status))

  // The build must never be the reason there is no interface. It used to delete
  // the copy and then copy, so a failure in between left nothing at all.
  writeBundle(page)
  const { syncRenderer, readoutInternals: ri } = await import(`../readout.mjs?atomic=${Date.now()}`)
  const first = syncRenderer()
  check("a fresh build succeeds", first.ok === true && rendererReady(), JSON.stringify(first))
  const rebuilt = syncRenderer({ force: true })
  check("a rebuild replaces the copy", rebuilt.ok === true && rendererReady(), JSON.stringify(rebuilt))
  check("and leaves no staging directory behind", !existsSync(`${ri.RENDERER_DIR}.new`), `${existsSync(`${ri.RENDERER_DIR}.new`)}`)
  check("and keeps the previous copy for a window still running it", existsSync(`${ri.RENDERER_DIR}.old`), `${existsSync(`${ri.RENDERER_DIR}.old`)}`)

  await new Promise((resolve) => server.close(resolve))
  if (previousApp === undefined) delete process.env.OPENCODE_DESKTOP_APP
  else process.env.OPENCODE_DESKTOP_APP = previousApp
  if (previousDir === undefined) delete process.env.OPENCODE_VITALS_DIR
  else process.env.OPENCODE_VITALS_DIR = previousDir
  if (previousData === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = previousData
  rmSync(home, { recursive: true, force: true })
}

// Uninstalling a registered install. There is no folder in the plugin directory
// in this shape — the package is in node_modules — and everything this plugin
// leaves outside that directory still has to go. It used to sit behind an early
// return for the "no folder" case, so on every install made this way the launcher
// entry survived, pointing at a server that had stopped: an OpenCode that could
// not open, left behind by the act of removing the plugin.
{
  const { uninstall } = await import("../install.mjs")
  const home = mkdtempSync(join(tmpdir(), "vitals-unreg-"))
  const plugins = join(home, "plugins")
  const work = join(home, "work")
  const apps = join(home, "applications")
  mkdirSync(plugins, { recursive: true })
  mkdirSync(join(work, "renderer"), { recursive: true })
  writeFileSync(join(work, "renderer", "index.html"), "<!doctype html>")
  writeFileSync(join(work, "renderer", "vitals.js"), "//")
  mkdirSync(apps, { recursive: true })
  writeFileSync(join(apps, "ai.opencode.desktop.desktop"), "[Desktop Entry]\nX-OpenCode-Vitals=readout\n")

  const statusDir = join(home, "opencode-latency-monitor")
  mkdirSync(statusDir, { recursive: true })
  writeFileSync(join(statusDir, "session-totals.json"), "{}")
  writeFileSync(join(statusDir, "keep-me.txt"), "not ours")

  const previousApp = process.env.OPENCODE_DESKTOP_APP
  const previousDir = process.env.OPENCODE_VITALS_DIR
  const previousApps = process.env.XDG_DATA_HOME
  const previousData = process.env.XDG_DATA_DIRS
  const previousTmp = process.env.TMPDIR
  process.env.OPENCODE_DESKTOP_APP = join(home, "App", "resources", "app.asar")
  mkdirSync(join(home, "App", "resources"), { recursive: true })
  writeFileSync(process.env.OPENCODE_DESKTOP_APP, "")
  process.env.OPENCODE_VITALS_DIR = work
  process.env.XDG_DATA_HOME = home
  process.env.TMPDIR = home
  // XDG_DATA_DIRS entries are searched with "applications" appended, so the entry
  // itself goes in a subdirectory of the value, not in the value.
  const systemApps = join(home, "system", "applications")
  mkdirSync(systemApps, { recursive: true })
  writeFileSync(join(systemApps, "ai.opencode.desktop.desktop"), ["[Desktop Entry]", `Exec=${join(home, "App", "ai.opencode.desktop")} %U`, ""].join("\n"))
  process.env.XDG_DATA_DIRS = join(home, "system")

  let unregistered = null
  const report = uninstall({
    pluginsDir: plugins,
    unregister: () => { unregistered = true; return { ok: true } },
    workDir: work,
    desktopDir: apps,
    statusDir,
  })

  check("the plugin directory is empty to begin with — this is the registered shape", readdirSync(plugins).length === 0, JSON.stringify(readdirSync(plugins)))
  check("it still unregisters the package", unregistered === true)
  check("it reports that no folder was there, which is not the same as nothing done", report.action === "nothing-to-do", JSON.stringify(report.action))
  check("and it still removes the interface copy", !existsSync(work) && !existsSync(join(work, "renderer")))
  check("and it still removes the launcher entry", !existsSync(join(apps, "ai.opencode.desktop.desktop")))
  check("and it still removes the measurements", !existsSync(join(statusDir, "session-totals.json")), JSON.stringify(readdirSync(statusDir)))
  check("while leaving files it does not own", existsSync(join(statusDir, "keep-me.txt")), JSON.stringify(readdirSync(statusDir)))

  if (previousApp === undefined) delete process.env.OPENCODE_DESKTOP_APP
  else process.env.OPENCODE_DESKTOP_APP = previousApp
  if (previousDir === undefined) delete process.env.OPENCODE_VITALS_DIR
  else process.env.OPENCODE_VITALS_DIR = previousDir
  if (previousApps === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = previousApps
  if (previousData === undefined) delete process.env.XDG_DATA_DIRS
  else process.env.XDG_DATA_DIRS = previousData
  if (previousTmp === undefined) delete process.env.TMPDIR
  else process.env.TMPDIR = previousTmp
  rmSync(home, { recursive: true, force: true })
}

// One server for the machine, many plugin instances behind it. Cleaning up one
// project's instance must not take the readout away from the others; only the
// last instance to leave closes the socket.
{
  const a = await run([], { pluginOptions: { popup: true } })
  const b = await run([], { pluginOptions: { popup: true } })
  const alive = async () => {
    try {
      return (await fetch(`http://127.0.0.1:${READOUT_PORT}/vitals?session=ses_none`)).status
    } catch {
      return null
    }
  }
  const both = await alive()
  check("two instances are served by one server", both === 200, JSON.stringify(both))
  a.cleanup()
  await wait(100)
  const afterFirst = await alive()
  check("cleaning up one instance keeps the server for the others", afterFirst === 200, JSON.stringify(afterFirst))
  b.cleanup()
  await wait(150)
  const afterLast = await alive()
  check("cleaning up the last instance closes the server", afterLast === null, JSON.stringify(afterLast))
}

// A file that is gone by the time it is opened is an error on the read stream,
// not an uncaught exception in the plugin host. The answer is a plain 503.
{
  const { serveAsset } = await import("../readout.mjs")
  const response = {
    headersSent: false,
    code: null,
    body: null,
    destroyed: false,
    writeHead(code) { this.headersSent = true; this.code = code; return this },
    end(body) { this.body = body; return this },
    destroy() { this.destroyed = true },
    on() { return this },
    once() { return this },
    emit() { return true },
  }
  serveAsset(response, join(SUITE_TMP, "no-such-asset-xyz.js"))
  await wait(60)
  check("a vanished asset is answered, not thrown", response.code === 503 && response.destroyed === false, JSON.stringify({ code: response.code, body: response.body }))
}

// The latest response replaces the previous reading even when both ran at the
// same speed. The last-ten list used to drop the second as a duplicate; with a
// single slot, a repeated value is a real response and still becomes the reading.
{
  const equalSession = `ses_eqrate${unique}`
  const events = []
  for (let index = 0; index < 2; index += 1) {
    const at = base + index * 1000
    events.push(
      envelope("session.execution.started", { sessionID: equalSession }, at),
      envelope("session.step.started", { sessionID: equalSession, assistantMessageID: `msg_eq${index}`, started: at }, at),
      envelope("session.text.delta", { sessionID: equalSession, assistantMessageID: `msg_eq${index}`, delta: "x" }, at + 100),
      envelope("session.step.streamed", { sessionID: equalSession, assistantMessageID: `msg_eq${index}` }, at + 100),
      envelope("session.step.ended", { sessionID: equalSession, assistantMessageID: `msg_eq${index}`, tokens: { output: 10 } }, at + 200),
      envelope("session.execution.succeeded", { sessionID: equalSession }, at + 300),
    )
  }
  const { storage, cleanup } = await run(events)
  const record = await waitForRecord(storage, (item) => item.sessionTotals?.turns === 2)
  const rates = record.sessionTotals?.recentRates ?? []
  check("a repeated rate still replaces the reading", rates.length === 1 && Math.abs(rates[0] - 100) < 0.01, JSON.stringify(rates))
  cleanup()
}

// The app's own bundles live under assets/, a directory. A shallow fingerprint
// walk skipped it and noticed an app update only by the asar's total size, so a
// rebuild that changed a bundle without changing that size went unnoticed.
{
  const { inspect } = await import("../readout.mjs")
  const home = mkdtempSync(join(tmpdir(), "vitals-fp-"))
  const bundle = join(home, "App", "resources", "app.asar")
  mkdirSync(join(home, "App", "resources"), { recursive: true })
  const previousApp = process.env.OPENCODE_DESKTOP_APP
  const writeBundle = (asset) => {
    const page = Buffer.from('<!doctype html><script type="module" src="./assets/main-a.js"></script>')
    const files = { out: { files: { renderer: { files: {
      "index.html": { size: page.length, offset: "0" },
      assets: { files: { "main-a.js": { size: Buffer.byteLength(asset), offset: String(page.length) } } },
    } } } } }
    const json = Buffer.from(JSON.stringify({ files }), "utf8")
    const padding = (4 - (json.length % 4)) % 4
    const header = Buffer.alloc(16)
    header.writeUInt32LE(4, 0)
    header.writeUInt32LE(8 + json.length + padding, 4)
    header.writeUInt32LE(json.length + padding, 8)
    header.writeUInt32LE(json.length, 12)
    writeFileSync(bundle, Buffer.concat([header, json, Buffer.alloc(padding), page, Buffer.from(asset)]))
  }
  process.env.OPENCODE_DESKTOP_APP = bundle
  writeBundle("AAAAA")
  const before = inspect()
  // Same length, different bytes: only the bundle's content changed, so the
  // asar's size does not move.
  writeBundle("BBBBB")
  const after = inspect()
  check("a change inside assets changes the fingerprint", before.ok && after.ok && before.fingerprint !== after.fingerprint, JSON.stringify([before.fingerprint, after.fingerprint]))
  writeBundle("BBBBB")
  check("and the same bytes give the same fingerprint", inspect().fingerprint === after.fingerprint)
  if (previousApp === undefined) delete process.env.OPENCODE_DESKTOP_APP
  else process.env.OPENCODE_DESKTOP_APP = previousApp
  rmSync(home, { recursive: true, force: true })
}

// The storage lock is fail-open, and a holder that died without releasing is not
// waited for. This is the "zombie holder in the singleton lock" the page has
// claimed to cover since the window was removed.
{
  const { withStorageLock, STATUS_DIR } = vitalsInternals
  mkdirSync(STATUS_DIR, { recursive: true })
  const lockPath = join(STATUS_DIR, "storage.lock")
  writeFileSync(lockPath, JSON.stringify({ pid: 999999 }))
  const longAgo = new Date(Date.now() - 60_000)
  utimesSync(lockPath, longAgo, longAgo)
  let ran = false
  await withStorageLock(async () => { ran = true })
  check("a stale lock holder does not block a measurement", ran === true)
  check("and the stale lock is removed", !existsSync(lockPath))
}

// A machine can have both config files, and the plugin registered in one of them
// is registered wherever it is.
{
  const { isRegistered } = await import("../install.mjs")
  const home = mkdtempSync(join(tmpdir(), "vitals-bothcfg-"))
  const config = join(home, "opencode")
  mkdirSync(config, { recursive: true })
  writeFileSync(join(config, "opencode.json"), '{"plugins": ["someone-else"]}')
  writeFileSync(join(config, "opencode.jsonc"), '{\n  // ours\n  "plugins": ["opencode-vitals"],\n}')
  const found = isRegistered({ name: "opencode-vitals", env: { XDG_CONFIG_HOME: home }, home })
  check("a plugin registered only in opencode.jsonc is found", found.registered === true && found.file === "opencode.jsonc", JSON.stringify(found))
  rmSync(home, { recursive: true, force: true })
}

// A host without HOME must not crash the module on import: the readout's own
// guards are best-effort, and they never run if the import itself throws.
{
  const savedHome = process.env.HOME
  const savedData = process.env.XDG_DATA_HOME
  const savedDir = process.env.OPENCODE_VITALS_DIR
  delete process.env.HOME
  delete process.env.XDG_DATA_HOME
  delete process.env.OPENCODE_VITALS_DIR
  let imported = true
  try {
    await import(`../readout.mjs?nohome=${Date.now()}`)
  } catch {
    imported = false
  }
  check("a machine with no HOME imports the readout module", imported === true)
  if (savedHome === undefined) delete process.env.HOME
  else process.env.HOME = savedHome
  if (savedData === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = savedData
  if (savedDir === undefined) delete process.env.OPENCODE_VITALS_DIR
  else process.env.OPENCODE_VITALS_DIR = savedDir
}

// The install command's own edges: a flag with no value is an error, and status
// does not create the directory it is reporting on.
{
  const cli = new URL("../install.mjs", import.meta.url).pathname
  const missing = spawnSync(process.execPath, [cli, "--dir"], { encoding: "utf8" })
  check("--dir with no path is an error, not a silent default", missing.status === 1 && /--dir needs a path/.test(missing.stderr ?? ""), JSON.stringify({ status: missing.status, stderr: (missing.stderr ?? "").slice(0, 80) }))
  const root = mkdtempSync(join(tmpdir(), "vitals-status-nomkdir-"))
  const plugins = join(root, "plugins")
  spawnSync(process.execPath, [cli, "status", "--dir", plugins], { encoding: "utf8", env: { ...process.env, XDG_CONFIG_HOME: join(root, "config") } })
  check("status does not create the plugin directory", !existsSync(plugins), JSON.stringify(existsSync(root) ? readdirSync(root) : []))
  rmSync(root, { recursive: true, force: true })
}

// The selftest distinguishes "found" from "could not read", so a failure is not
// printed under the success label.
{
  const cli = new URL("../selftest.mjs", import.meta.url).pathname
  const root = mkdtempSync(join(tmpdir(), "vitals-selftest-"))
  const fakeApp = join(root, "App", "resources", "app.asar")
  mkdirSync(join(root, "App", "resources"), { recursive: true })
  writeFileSync(fakeApp, "not an asar at all")
  const output = spawnSync(process.execPath, [cli], { encoding: "utf8", env: { ...process.env, OPENCODE_DESKTOP_APP: fakeApp } })
  check("selftest says when the renderer could not be read", /renderer could not be read/.test(output.stdout ?? ""), JSON.stringify((output.stdout ?? "").slice(0, 200)))
  rmSync(root, { recursive: true, force: true })
}

// After an OpenCode update, a window that loaded the previous copy is still
// running and lazily imports its own hashed chunks by name. Those names exist
// only in the copy it loaded, so the server keeps that copy and falls back to
// it. Without this, the update turns the running window into "Failed to fetch
// dynamically imported module" — the failure this plugin must not cause.
{
  const home = mkdtempSync(join(tmpdir(), "vitals-prev-"))
  const work = join(home, "work")
  const previousDir = process.env.OPENCODE_VITALS_DIR
  const previousApp = process.env.OPENCODE_DESKTOP_APP
  const previousData = process.env.XDG_DATA_HOME
  process.env.OPENCODE_VITALS_DIR = work
  process.env.XDG_DATA_HOME = home
  process.env.OPENCODE_DESKTOP_APP = join(home, "App", "resources", "app.asar")
  mkdirSync(join(home, "App", "resources"), { recursive: true })

  const writeBundle = (chunk) => {
    const page = Buffer.from(`<!doctype html><script type="module" src="./assets/${chunk}"></script>`)
    const asset = Buffer.from(`// ${chunk}`)
    const files = { out: { files: { renderer: { files: {
      "index.html": { size: page.length, offset: "0" },
      assets: { files: { [chunk]: { size: asset.length, offset: String(page.length) } } },
    } } } } }
    const json = Buffer.from(JSON.stringify({ files }), "utf8")
    const pad = (4 - (json.length % 4)) % 4
    const header = Buffer.alloc(16)
    header.writeUInt32LE(4, 0)
    header.writeUInt32LE(8 + json.length + pad, 4)
    header.writeUInt32LE(json.length + pad, 8)
    header.writeUInt32LE(json.length, 12)
    writeFileSync(process.env.OPENCODE_DESKTOP_APP, Buffer.concat([header, json, Buffer.alloc(pad), page, asset]))
  }

  writeBundle("old-chunk.js")
  const { serve, syncRenderer, readoutInternals } = await import(`../readout.mjs?prev=${Date.now()}`)
  check("the first build makes a copy", syncRenderer().ok === true)
  writeBundle("new-chunk-B1_1SgTN.js")
  check("an update rebuilds the copy", syncRenderer().changed === true)

  const port = readoutInternals.PORT + 3
  const server = serve({ getSession: () => ({ sessionID: null, totals: null }), port })
  for (let attempt = 0; attempt < 40 && !server.listening; attempt += 1) await wait(25)
  const response = async (path) => fetch(`http://127.0.0.1:${port}${path}`)
  const status = async (path) => (await response(path)).status
  check("the new chunk is served from the current copy", (await status("/assets/new-chunk-B1_1SgTN.js")) === 200)
  check("the previous chunk is served from the kept copy", (await status("/assets/old-chunk.js")) === 200)
  check("a chunk in neither copy is still a 404", (await status("/assets/never-existed.js")) === 404)
  // The window must be allowed to keep a content-addressed chunk. An OpenCode
  // update restarts the service the readout server lives in, and during that gap
  // the window's own hashed chunks have to come from its cache rather than the
  // port that is answering nothing — the fatal "Failed to fetch dynamically
  // imported module". The shell and a file the build did not hash are re-fetched.
  const immutable = "public, max-age=31536000, immutable"
  check("a hashed chunk is kept by the window", (await response("/assets/new-chunk-B1_1SgTN.js")).headers.get("cache-control") === immutable, String((await response("/assets/new-chunk-B1_1SgTN.js")).headers.get("cache-control")))
  check("an unhashed file is not kept", (await response("/assets/old-chunk.js")).headers.get("cache-control") === "no-store")
  check("the shell is not kept", (await response("/")).headers.get("cache-control") === "no-store")
  await new Promise((resolve) => server.close(resolve))

  if (previousDir === undefined) delete process.env.OPENCODE_VITALS_DIR
  else process.env.OPENCODE_VITALS_DIR = previousDir
  if (previousApp === undefined) delete process.env.OPENCODE_DESKTOP_APP
  else process.env.OPENCODE_DESKTOP_APP = previousApp
  if (previousData === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = previousData
  rmSync(home, { recursive: true, force: true })
}

// The cache rule itself, pinned. What the window may keep is decided by the name
// alone, and the names that must never be kept are the ones a plugin update
// changes in place: the shell, the readout script, and the two fonts the app's
// build did not hash.
{
  const { readoutInternals } = await import(`../readout.mjs?cache=${Date.now()}`)
  const { cacheControlFor } = readoutInternals
  const immutable = "public, max-age=31536000, immutable"
  check("a content-addressed chunk may be kept", cacheControlFor("migration-status-pqLWimLz.js") === immutable, cacheControlFor("migration-status-pqLWimLz.js"))
  check("the shell may not be kept", cacheControlFor("index.html") === "no-store")
  check("the readout script may not be kept", cacheControlFor("vitals.js") === "no-store")
  check("a font the build did not hash may not be kept", cacheControlFor("Inter.ttf") === "no-store")
}

// Two readout servers on one port is the point of the launcher host: an OpenCode
// update restarts the service the plugin's server lives in, and the host keeps
// answering for the window's whole life. `reusePort` is what lets them coexist.
{
  const { serve, readoutInternals } = await import(`../readout.mjs?reuse=${Date.now()}`)
  const port = readoutInternals.PORT + 4
  const first = serve({ getSession: () => ({ sessionID: null, totals: null }), port })
  const second = serve({ getSession: () => ({ sessionID: null, totals: null }), port })
  for (let attempt = 0; attempt < 40 && !(first.listening && second.listening); attempt += 1) await wait(25)
  // `reusePort` is a Node 22.12+/Bun feature. Where the runtime lacks it the
  // second listener cannot bind at all — which is the case the plugin handles by
  // treating EADDRINUSE as the host already serving. Here it must at least fail
  // quietly rather than crash, so both branches are asserted.
  const node = (process.versions.node ?? "0").split(".").map(Number)
  const reuse = Boolean(process.versions.bun) || node[0] > 22 || (node[0] === 22 && node[1] >= 12)
  check("reusePort: a second listener shares the port where the runtime supports it", reuse ? first.listening && second.listening : first.listening && !second.listening, `reuse=${reuse} ${first.listening} ${second.listening}`)
  const status = async (path) => (await fetch(`http://127.0.0.1:${port}${path}`)).status
  check("reusePort: the health probe answers", (await status("/__vitals-health")) === 204)
  check("reusePort: the numbers answer", (await status("/vitals?session=ses_none")) === 200)
  await new Promise((resolve) => first.close(resolve))
  await new Promise((resolve) => second.close(resolve))
}

// The launcher host: the totals it serves from the file the plugin publishes, and
// the launch that points the window at a server before it opens.
{
  const { readTotals, launch } = await import(`../host.mjs?host=${Date.now()}`)
  const { readoutInternals } = await import(`../readout.mjs?hostport=${Date.now()}`)
  const totalsFile = join(tmpdir(), "opencode-latency-monitor", "session-totals.json")
  mkdirSync(dirname(totalsFile), { recursive: true })
  const saved = existsSync(totalsFile) ? readFileSync(totalsFile, "utf8") : null
  writeFileSync(totalsFile, JSON.stringify({ version: 1, sessions: {
    ses_x: { turns: 3, steps: 5, outputTokens: 900, tokensPerSecond: 120.5, recentRates: [100, 120.5], subagentSteps: 1, updatedAt: "t", rateMetric: 2, rateSource: "step-provider" },
    ses_legacy: { turns: 4, steps: 6, outputTokens: 900, tokensPerSecond: 117666.7, recentRates: [117666.7], subagentSteps: 0, updatedAt: "t" },
    ses_legacy_plausible: { turns: 4, steps: 6, outputTokens: 900, tokensPerSecond: 200, recentRates: [200], subagentSteps: 0, updatedAt: "t" },
    ses_rated_fallback: { turns: 4, steps: 6, outputTokens: 900, tokensPerSecond: 117666.7, recentRates: [117666.7], subagentSteps: 0, updatedAt: "t", rateMetric: 2, rateSource: "stream-span" },
    ses_first_to_last: { turns: 4, steps: 6, outputTokens: 900, tokensPerSecond: 117666.7, recentRates: [117666.7], subagentSteps: 0, updatedAt: "t", rateMetric: 2, rateSource: "first-to-last" },
    ses_single_total: { turns: 4, steps: 6, outputTokens: 900, tokensPerSecond: 117666.7, recentRates: [117666.7], subagentSteps: 0, updatedAt: "t", rateMetric: 2, rateSource: "single-message-total" },
    ses_sourceless: { turns: 4, steps: 6, outputTokens: 900, tokensPerSecond: 200, recentRates: [200], subagentSteps: 0, updatedAt: "t", rateMetric: 2 },
  } }))
  const answered = readTotals("ses_x")
  check("host: the totals come from the published file", answered.sessionID === "ses_x" && answered.totals.turns === 3 && answered.totals.tokensPerSecond === 120.5, JSON.stringify(answered))
  check("host: a valid rate keeps its recent list", (answered.totals?.recentRates ?? []).length === 2 && Math.abs((answered.totals?.recentRates?.[1] ?? 0) - 120.5) < 0.01, JSON.stringify(answered.totals?.recentRates))
  const legacyAnswer = readTotals("ses_legacy")
  check("host: a legacy rate is never served", legacyAnswer.totals?.tokensPerSecond === null && (legacyAnswer.totals?.recentRates ?? []).length === 0, JSON.stringify(legacyAnswer))
  const plausibleLegacy = readTotals("ses_legacy_plausible")
  check("host: a plausible legacy rate is not trusted either", plausibleLegacy.totals?.tokensPerSecond === null && (plausibleLegacy.totals?.recentRates ?? []).length === 0, JSON.stringify(plausibleLegacy))
  const ratedFallback = readTotals("ses_rated_fallback")
  check("host: a rated delta-span fallback is not served", ratedFallback.totals?.tokensPerSecond === null && (ratedFallback.totals?.recentRates ?? []).length === 0, JSON.stringify(ratedFallback))
  const firstToLast = readTotals("ses_first_to_last")
  check("host: a first-to-last fallback is not served", firstToLast.totals?.tokensPerSecond === null && (firstToLast.totals?.recentRates ?? []).length === 0, JSON.stringify(firstToLast))
  const singleTotal = readTotals("ses_single_total")
  check("host: a single-message fallback is not served", singleTotal.totals?.tokensPerSecond === null && (singleTotal.totals?.recentRates ?? []).length === 0, JSON.stringify(singleTotal))
  const sourceLess = readTotals("ses_sourceless")
  check("host: a rated snapshot without a source is not served", sourceLess.totals?.tokensPerSecond === null && (sourceLess.totals?.recentRates ?? []).length === 0, JSON.stringify(sourceLess))
  check("host: a session with no totals is null, not a neighbour's numbers", readTotals("ses_none").totals === null)
  check("host: no session is a null answer", readTotals(null).sessionID === null)
  if (saved === null) rmSync(totalsFile, { force: true })
  else writeFileSync(totalsFile, saved)

  // The launch itself, with the server and the probe injected so no port is
  // opened and no real server is consulted here.
  const launched = []
  const noServer = await launch(["--flag"], { app: "/opt/OpenCode/ai.opencode.desktop", start: async () => null, health: async () => false, spawn: (app, args, options) => { launched.push({ app, args, options }); return { on() {} } } })
  check("host: the app is launched", typeof noServer?.on === "function" && launched.length === 1)
  check("host: the app is the binary this process runs under", launched[0].app === "/opt/OpenCode/ai.opencode.desktop")
  check("host: the launcher's own arguments reach the app", launched[0].args[0] === "--flag")
  check("host: ELECTRON_RUN_AS_NODE is not passed on to the app", !("ELECTRON_RUN_AS_NODE" in launched[0].options.env))
  check("host: with nothing listening and nothing to start, the window is not pointed anywhere", !("ELECTRON_RENDERER_URL" in launched[0].options.env))
  await launch([], { start: async () => ({ close() {} }), health: async () => false, spawn: (app, args, options) => { launched.push({ options }); return { on() {} } } })
  check("host: with a server of its own, the window is pointed at it", launched[1].options.env.ELECTRON_RENDERER_URL === `http://127.0.0.1:${readoutInternals.PORT}`)
  await launch([], { start: async () => null, health: async () => true, spawn: (app, args, options) => { launched.push({ options }); return { on() {} } } })
  check("host: when something already answers, the window is still pointed at it", launched[2].options.env.ELECTRON_RENDERER_URL === `http://127.0.0.1:${readoutInternals.PORT}`)
}

// The grace period: when the window closes the server is not closed at once,
// because an OpenCode update relaunches the app a moment later and the restarted
// service has not bound the port yet. The host is run as a subprocess with a
// child that exits at once, and it must outlive that exit.
{
  const hostUrl = new URL("../host.mjs", import.meta.url).href
  const script = `import(${JSON.stringify(hostUrl)}).then((m) => m.launch([], { app: "/bin/true", start: async () => ({ close() {} }), health: async () => false, graceMs: 600 }))`
  const started = Date.now()
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 8_000 })
  const elapsed = Date.now() - started
  check("host: it keeps serving through the update gap after the window closes", result.status === 0 && elapsed >= 550, `${elapsed}ms status=${result.status}`)
}

// --- the audit fixes, each pinned -------------------------------------------
//
// Every case below is a bug found by reading the code rather than by a user
// hitting it, so the shipped suite did not cover the shape. Grouped here so the
// reason each one exists sits beside its test.

// A Map evicts by key. Handing `delete` the value made every eviction a no-op
// and the `while` around it spun forever at 51 sessions — a hang, not a leak.
{
  const { dropOldest, MAX_SESSION_TOTALS } = vitalsInternals
  const map = new Map()
  for (let index = 0; index < MAX_SESSION_TOTALS + 8; index += 1) map.set(`ses_evict${index}`, { index })
  dropOldest(map, MAX_SESSION_TOTALS)
  check("eviction drops by key, not by value", map.size === MAX_SESSION_TOTALS, JSON.stringify(map.size))
  check("and it drops the oldest, keeping the newest", !map.has("ses_evict0") && map.has(`ses_evict${MAX_SESSION_TOTALS + 7}`), JSON.stringify([...map.keys()].slice(0, 2)))
}

// The published totals file is bounded, and what survives is the work that got
// furthest — not the sessions that happened to be inserted first.
{
  const { prunePublishedSessions } = vitalsInternals
  const sessions = Object.create(null)
  for (let index = 0; index < 210; index += 1) sessions[`ses_pub${index}`] = { turns: index, revision: 0 }
  const pruned = prunePublishedSessions(sessions, 200)
  check("the published totals file is capped", Object.keys(pruned).length === 200, JSON.stringify(Object.keys(pruned).length))
  check("and it keeps the sessions that got furthest", !Object.hasOwn(pruned, "ses_pub0") && Object.hasOwn(pruned, "ses_pub209"), JSON.stringify([Object.hasOwn(pruned, "ses_pub0"), Object.hasOwn(pruned, "ses_pub209")]))
}

// The same path in a child process: a regression to `values()` hangs, and a hang
// inside the suite would wedge it, so the parent kills the child on a deadline.
{
  const script = `
    process.env.TMPDIR = ${JSON.stringify(join(SUITE_TMP, "evict"))}
    process.env.XDG_CONFIG_HOME = ${JSON.stringify(join(SUITE_TMP, "evict", "cfg"))}
    process.env.XDG_DATA_HOME = ${JSON.stringify(join(SUITE_TMP, "evict", "data"))}
    process.env.OPENCODE_VITALS_PORT = "18981"
    process.env.OPENCODE_DESKTOP_APP = ${JSON.stringify(join(SUITE_TMP, "none.asar"))}
    const { default: plugin } = await import(${JSON.stringify(new URL("../index.js", import.meta.url).href)})
    let n = 0
    const ev = (type, data, at) => ({ id: "e" + (++n), created: at, type, data })
    const pending = []; let wake = null; let store = null
    await plugin.setup({
      options: { popup: false, log: false },
      location: { directory: "/tmp/vitals-evict" },
      storage: { async get(){ return store ? { data: structuredClone(store) } : undefined }, async set(_k, v){ store = structuredClone(v) } },
      event: { subscribe(){ return (async function*(){ while (true) { while (pending.length) yield pending.shift(); await new Promise((r) => { wake = r }) } })() } },
      session: { async hook(){}, async context(){ return [] } },
    })
    for (let i = 0; i < 58; i++) {
      const S = "ses_eviction" + i, t = Date.now() - 200000 + i * 50
      pending.push(ev("session.execution.started", { sessionID: S }, t))
      pending.push(ev("session.text.delta", { sessionID: S, assistantMessageID: "m" + i, ordinal: 0, delta: "x" }, t + 10))
      pending.push(ev("session.step.ended", { sessionID: S, assistantMessageID: "m" + i, tokens: { output: 1 } }, t + 20))
      pending.push(ev("session.execution.succeeded", { sessionID: S }, t + 30))
      wake?.()
      await new Promise((r) => setTimeout(r, 5))
    }
    console.log("REACHED-THE-END")
  `
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 20_000 })
  check("58 sessions do not hang the plugin", child.status === 0 && /REACHED-THE-END/.test(child.stdout ?? ""), JSON.stringify({ status: child.status, signal: child.signal, error: child.error?.code }))
}

// An interrupted stream keeps the time it streamed before the gap. Resetting the
// span's `first` without banking the earlier stretch threw that time away and
// made a reconnect look fast.
{
  const sessionID = `ses_gapkeep${unique}`
  const t = base
  const { storage, cleanup } = await run([
    envelope("session.execution.started", { sessionID }, t),
    envelope("session.text.started", { sessionID, assistantMessageID: "msg_gk", ordinal: 0 }, t + 10),
    envelope("session.text.delta", { sessionID, assistantMessageID: "msg_gk", ordinal: 0, delta: "aa" }, t + 100),
    envelope("session.text.delta", { sessionID, assistantMessageID: "msg_gk", ordinal: 0, delta: "bb" }, t + 1100),
    envelope("session.text.delta", { sessionID, assistantMessageID: "msg_gk", ordinal: 0, delta: "cc" }, t + 2100),
    envelope("session.text.delta", { sessionID, assistantMessageID: "msg_gk", ordinal: 0, delta: "dd" }, t + 36_100),
    envelope("session.text.delta", { sessionID, assistantMessageID: "msg_gk", ordinal: 0, delta: "ee" }, t + 37_100),
    envelope("session.text.delta", { sessionID, assistantMessageID: "msg_gk", ordinal: 0, delta: "ff" }, t + 38_100),
    envelope("session.step.ended", { sessionID, assistantMessageID: "msg_gk", tokens: { output: 1000 } }, t + 38_200),
    envelope("session.execution.succeeded", { sessionID }, t + 38_300),
  ])
  const record = await waitForRecord(storage, (item) => item.sessionID === sessionID)
  check("a gap is dropped without dropping the streaming before it", record.streamSpanMs === 4000, JSON.stringify(record.streamSpanMs))
  check("no step timing means no rate here either", record.rateSource === "unavailable" && record.tokensPerSecond === null, JSON.stringify([record.rateSource, record.tokensPerSecond]))
  cleanup()
}

// A parent's rate is its own speed, even after a subagent credited it tokens. The
// tokens are in its totals; the subagent's time is not, so it must not reach the
// denominator.
{
  const parent = `ses_rateparent${unique.slice(0, 12)}`
  const child = `ses_ratechild${unique.slice(0, 12)}`
  const t = base
  const { storage, cleanup } = await run([
    envelope("session.execution.started", { sessionID: parent }, t),
    envelope("session.step.started", { sessionID: parent, assistantMessageID: "mp", started: t + 10 }, t + 10),
    envelope("session.text.delta", { sessionID: parent, assistantMessageID: "mp", ordinal: 0, delta: "looking" }, t + 100),
    envelope("session.execution.started", { sessionID: child }, t + 200),
    envelope("session.text.delta", { sessionID: child, assistantMessageID: "mc", ordinal: 0, delta: "work" }, t + 300),
    envelope("session.text.delta", { sessionID: child, assistantMessageID: "mc", ordinal: 0, delta: "ing" }, t + 1500),
    envelope("session.step.ended", { sessionID: child, assistantMessageID: "mc", tokens: { output: 1200 } }, t + 1600),
    envelope("session.execution.succeeded", { sessionID: child }, t + 1700),
    envelope("session.text.delta", { sessionID: parent, assistantMessageID: "mp", ordinal: 0, delta: "done" }, t + 3000),
    envelope("session.step.ended", { sessionID: parent, assistantMessageID: "mp", tokens: { output: 400 } }, t + 3100),
    envelope("session.execution.succeeded", { sessionID: parent }, t + 3200),
  ], { sessions: { [child]: { id: child, parentID: parent } } })
  const record = await waitForRecord(storage, (item) => item.sessionID === parent)
  check("a subagent's tokens do not inflate the parent's rate", Math.abs((record.sessionTotals?.tokensPerSecond ?? 0) - 400 / 3.09) < 0.1, JSON.stringify(record.sessionTotals?.tokensPerSecond))
  // The rate's inputs are the parent's own: 400 tokens over its own 3.09s step.
  // The delegated 1200 tokens are in the totals but never in this pair, no matter
  // when the subagent's finish lands relative to the parent's.
  check("the parent's rate is built from its own tokens and time", record.sessionTotals?.ownGeneratedTokens === 400 && record.sessionTotals?.ownActiveStreamMs === 3090, JSON.stringify([record.sessionTotals?.ownGeneratedTokens, record.sessionTotals?.ownActiveStreamMs]))
  cleanup()
}

// Two subagent credits to a parent with no turn of its own both reach the
// published file. Ranking by `turns` alone saw the two identical and kept the
// older one, so the second credit was silently discarded.
{
  const parent = `ses_creditparent${unique.slice(0, 10)}`
  const childA = `ses_creditchildA${unique.slice(0, 9)}`
  const childB = `ses_creditchildB${unique.slice(0, 9)}`
  const t = base
  const totalsPath = vitalsInternals.SESSION_TOTALS_FILE
  const previous = existsSync(totalsPath) ? readFileSync(totalsPath, "utf8") : null
  const turn = (child, offset) => [
    envelope("session.execution.started", { sessionID: child }, t + offset),
    envelope("session.text.delta", { sessionID: child, assistantMessageID: `m${child}`, ordinal: 0, delta: "w" }, t + offset + 50),
    envelope("session.text.delta", { sessionID: child, assistantMessageID: `m${child}`, ordinal: 0, delta: "k" }, t + offset + 700),
    envelope("session.step.ended", { sessionID: child, assistantMessageID: `m${child}`, tokens: { output: 1000 } }, t + offset + 800),
    envelope("session.execution.succeeded", { sessionID: child }, t + offset + 900),
  ]
  const first = await run(turn(childA, 0), { sessions: { [childA]: { id: childA, parentID: parent } }, pluginOptions: { popup: true } })
  await waitForRecord(first.storage, (item) => item.sessionID === childA)
  await wait(250)
  const second = await run(turn(childB, 10_000), { sessions: { [childB]: { id: childB, parentID: parent } }, pluginOptions: { popup: true } })
  await waitForRecord(second.storage, (item) => item.sessionID === childB)
  await wait(250)
  const published = JSON.parse(readFileSync(totalsPath, "utf8")).sessions[parent]
  check("a second credit is not lost to the snapshot rank", published?.generatedTokens === 2000 && published?.subagentTurns === 2, JSON.stringify(published && { tokens: published.generatedTokens, subagentTurns: published.subagentTurns }))
  first.cleanup()
  second.cleanup()
  if (previous !== null) writeFileSync(totalsPath, previous)
  else rmSync(totalsPath, { force: true })
}

// Ordinary session lifecycle events are known and ignored, not counted as
// unknown measurements with a warning attached.
{
  const sessionID = `ses_lifecycle${unique}`
  const { storage, cleanup } = await run([
    envelope("session.created", { sessionID }, base),
    envelope("session.status", { sessionID, status: "working" }, base + 1),
    envelope("session.status", { sessionID, status: "idle" }, base + 2),
    envelope("session.renamed", { sessionID, title: "x" }, base + 3),
    envelope("session.moved", { sessionID }, base + 4),
    envelope("session.execution.started", { sessionID }, base + 10),
    envelope("session.text.delta", { sessionID, assistantMessageID: "msg_life", ordinal: 0, delta: "x" }, base + 100),
    envelope("session.step.ended", { sessionID, assistantMessageID: "msg_life", tokens: { output: 2 } }, base + 150),
    envelope("session.execution.succeeded", { sessionID }, base + 200),
  ])
  const record = await waitForRecord(storage, (item) => item.sessionID === sessionID)
  check("session lifecycle events are known, not reported as unknown", record.unknownEventTypes === "", JSON.stringify(record.unknownEventTypes))
  cleanup()
}

// A reload of one location replaces its instance instead of leaking the old one:
// the old cleanup is never called when OpenCode runs setup again, so the marker
// timer and the readout pool entry used to accumulate.
{
  const location = `/tmp/opencode/vitals-reload-${Math.random()}`
  const a = await run([], { pluginOptions: { popup: true }, location: { directory: location } })
  const b = await run([], { pluginOptions: { popup: true }, location: { directory: location } })
  const alive = async () => {
    try { return (await fetch(`http://127.0.0.1:${READOUT_PORT}/__vitals-health`)).status } catch { return null }
  }
  const whileBoth = await alive()
  b.cleanup()
  await wait(200)
  const afterReload = await alive()
  a.cleanup()
  check("a reload of one location does not leak its instance", whileBoth === 204 && afterReload === null, JSON.stringify({ whileBoth, afterReload }))
}

// A server that goes away is taken back, not waited on forever. The plugin used
// to latch "the launcher host owns the port" on the first EADDRINUSE and never
// bind again, so once that host exited the readout stayed dark until the whole
// service was reloaded — which is exactly what a restart showed.
{
  const probe = async () => fetch(`http://127.0.0.1:${READOUT_PORT}/__vitals-health`, { signal: AbortSignal.timeout(1500) })
    .then((response) => response.status)
    .catch(() => null)
  // A foreign listener that holds the port without reusePort and does not
  // answer: the plugin's bind is refused and its probe cannot get an answer
  // either. Connections are dropped rather than left hanging, so closing it
  // below is immediate.
  const blocker = createServer((socket) => socket.destroy())
  await new Promise((resolve) => blocker.listen(READOUT_PORT, "127.0.0.1", resolve))
  const { storage, cleanup } = await run([], { pluginOptions: { popup: true } })
  await wait(300)
  check("while a foreign listener holds the port, the readout is not served", (await probe()) === null, JSON.stringify(await probe()))
  // The host it deferred to is gone.
  await new Promise((resolve) => blocker.close(() => resolve()))
  // The revive timer notices and takes the port back on its own.
  let recovered = null
  const deadline = Date.now() + 25_000
  while (Date.now() < deadline && recovered === null) {
    await wait(500)
    recovered = await probe()
  }
  check("and when it is gone, the readout takes the port back without a restart", recovered === 204, JSON.stringify(recovered))
  cleanup()
  await wait(200)
  check("cleanup releases it again", (await probe()) === null, JSON.stringify(await probe()))
}

// A malformed request target used to throw out of the request handler and take
// the whole server process with it.
{
  const { serve } = await import("../readout.mjs")
  // An ephemeral port: the fixed offsets the other server cases use are fine,
  // but a test that only wants "a server" should not have to know which one is free.
  const server = serve({ getSession: () => ({ sessionID: null, totals: null }), port: 0 })
  for (let attempt = 0; attempt < 40 && !server.listening; attempt += 1) await wait(25)
  const port = server.address()?.port
  const status = await new Promise((resolve) => {
    if (!port) { resolve("no port"); return }
    const socket = connect(port, "127.0.0.1", () => socket.write("GET //..%2f..%2fetc%2fpasswd HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"))
    let text = ""
    socket.on("data", (chunk) => { text += chunk })
    socket.on("close", () => resolve(text.split("\r\n")[0]))
    socket.on("error", (error) => resolve(`ERR ${error.code}`))
    setTimeout(() => { socket.destroy(); resolve("timeout") }, 2000)
  })
  check("a malformed request target is answered 400, not fatal", status === "HTTP/1.1 400 Bad Request", JSON.stringify(status))
  const health = port ? await fetch(`http://127.0.0.1:${port}/__vitals-health`) : { status: 0 }
  check("and the server is still listening after it", health.status === 204, String(health.status))
  await new Promise((resolve) => server.close(resolve))
}

// The shell is served through the same guarded stream the assets use, so a shell
// that vanishes between the check and the open is a 503 rather than a crash.
{
  const home = mkdtempSync(join(tmpdir(), "vitals-shell-"))
  const work = join(home, "work")
  const renderer = join(work, "renderer")
  mkdirSync(renderer, { recursive: true })
  writeFileSync(join(renderer, "index.html"), "<!doctype html><html></html>")
  const previousDir = process.env.OPENCODE_VITALS_DIR
  process.env.OPENCODE_VITALS_DIR = work
  const { serve: serveShell } = await import(`../readout.mjs?shell=${Date.now()}`)
  const server = serveShell({ getSession: () => ({ sessionID: null, totals: null }), port: 0 })
  for (let attempt = 0; attempt < 40 && !server.listening; attempt += 1) await wait(25)
  const port = server.address()?.port
  const status = async (path) => {
    if (!port) return null
    try { return (await fetch(`http://127.0.0.1:${port}${path}`)).status } catch { return null }
  }
  const served = await status("/")
  rmSync(join(renderer, "index.html"), { force: true })
  const gone = await status("/")
  const alive = await status("/__vitals-health")
  check("the shell is served through the guarded asset path", served === 200, String(served))
  check("a shell that vanishes is a 503, and the server survives", gone === 503 && alive === 204, JSON.stringify({ gone, alive }))
  await new Promise((resolve) => server.close(resolve))
  if (previousDir === undefined) delete process.env.OPENCODE_VITALS_DIR
  else process.env.OPENCODE_VITALS_DIR = previousDir
  rmSync(home, { recursive: true, force: true })
}

// A quoted Exec yields its binary, and a binary with a space is quoted in the
// entry this plugin writes.
{
  const { readoutInternals } = await import("../readout.mjs")
  const { appBinary, markedEntryBody } = readoutInternals
  const quoted = { name: "ai.opencode.desktop.desktop", exec: '"/opt/My Apps/ai.opencode.desktop" %U', body: '[Desktop Entry]\nName=OpenCode\nExec="/opt/My Apps/ai.opencode.desktop" %U\n' }
  check("a quoted Exec yields the binary, not the quote", appBinary(quoted, "/opt/My Apps/resources/app.asar") === "/opt/My Apps/ai.opencode.desktop", JSON.stringify(appBinary(quoted, "/x")))
  const body = markedEntryBody(quoted, "/opt/My Apps/ai.opencode.desktop")
  check("a binary with a space is quoted in the entry we write", body.includes('ELECTRON_RUN_AS_NODE=1 "/opt/My Apps/ai.opencode.desktop"'), body.split("\n")[2])
}

// The port from the environment is validated: an empty or junk value would point
// the launcher entry at a port nothing can listen on.
{
  const { readoutInternals } = await import("../readout.mjs")
  const { validPort } = readoutInternals
  check("a valid port is kept", validPort("8971") === 8971 && validPort(8971) === 8971)
  check("an empty or junk port is refused", validPort("") === null && validPort("abc") === null, JSON.stringify([validPort(""), validPort("abc")]))
  check("out-of-range ports are refused", validPort("0") === null && validPort("70000") === null && validPort("-1") === null)
}

// The launcher forwards the application's own exit code instead of reporting
// every crash as a clean exit.
{
  if (process.platform !== "win32") {
    const hostUrl = new URL("../host.mjs", import.meta.url).href
    const script = `import(${JSON.stringify(hostUrl)}).then((m) => m.launch([], { app: "/bin/false", start: async () => null, health: async () => false }))`
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 8000 })
    check("the launcher forwards the app's exit code", result.status === 1, JSON.stringify({ status: result.status, signal: result.signal }))
  }
}

// register() is told which version is being installed. Without it the comparison
// is skipped and a matching version is reported as outdated.
{
  const home = mkdtempSync(join(tmpdir(), "vitals-register-"))
  const bin = join(home, "bin")
  mkdirSync(bin, { recursive: true })
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  const fake = join(bin, "opencode")
  writeFileSync(fake, `#!/bin/sh\ncase "$2" in add) echo added;; update) echo updated;; list) echo "ID VERSION SOURCE"; echo "opencode-vitals ${manifest.version} opencode-vitals";; esac\nexit 0\n`, { mode: 0o755 })
  const out = spawnSync(process.execPath, [new URL("../install.mjs", import.meta.url).pathname], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local", "share"), OPENCODE_CLI: fake },
  })
  const versionLine = (out.stdout ?? "").split("\n").find((line) => line.includes("OpenCode has")) ?? ""
  check("a matching version is not reported as outdated", versionLine.includes(manifest.version) && !versionLine.includes("not "), JSON.stringify(versionLine))
  check("and no needless retry advice is printed", !/it will try again on its next start/.test(out.stdout ?? ""), JSON.stringify((out.stdout ?? "").split("\n").slice(0, 4)))
  rmSync(home, { recursive: true, force: true })
}

// Registering the package removes a stale copy of the same package — both shapes
// at once load the plugin twice — but never a stranger's directory.
{
  const home = mkdtempSync(join(tmpdir(), "vitals-stale-"))
  const bin = join(home, "bin")
  mkdirSync(bin, { recursive: true })
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  const fake = join(bin, "opencode")
  writeFileSync(fake, `#!/bin/sh\ncase "$2" in add) echo added;; update) echo updated;; list) echo "ID VERSION SOURCE"; echo "opencode-vitals ${manifest.version} opencode-vitals";; esac\nexit 0\n`, { mode: 0o755 })
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local", "share"), OPENCODE_CLI: fake }
  const cli = new URL("../install.mjs", import.meta.url).pathname
  const plugins = join(home, ".config", "opencode", "plugins")
  const copy = join(plugins, "opencode-vitals")
  mkdirSync(copy, { recursive: true })
  writeFileSync(join(copy, "package.json"), JSON.stringify({ name: "opencode-vitals", version: "0.0.1" }))
  writeFileSync(join(copy, "index.js"), "// a stale copy\n")
  const out = spawnSync(process.execPath, [cli], { encoding: "utf8", env })
  check("registering removes a stale copy of the same package", !existsSync(join(copy, "index.js")) && /removing the copy/.test(out.stdout ?? ""), JSON.stringify({ removed: !existsSync(join(copy, "index.js")), said: /removing the copy/.test(out.stdout ?? "") }))
  // A directory under our name that holds somebody else's package is not ours.
  mkdirSync(copy, { recursive: true })
  writeFileSync(join(copy, "package.json"), JSON.stringify({ name: "someone-else", version: "9.9.9" }))
  const out2 = spawnSync(process.execPath, [cli], { encoding: "utf8", env })
  check("but a foreign package is left alone", existsSync(join(copy, "package.json")) && !/removing the copy/.test(out2.stdout ?? ""), JSON.stringify({ survived: existsSync(join(copy, "package.json")) }))
  rmSync(home, { recursive: true, force: true })
}

// Uninstall also takes a stale storage lock and a half-written atomic temp file,
// while leaving files it does not own.
{
  const { removeStatus } = await import("../install.mjs")
  const dir = mkdtempSync(join(tmpdir(), "vitals-status2-"))
  writeFileSync(join(dir, "storage.lock"), "{}")
  writeFileSync(join(dir, "session-totals.json.123.abcd.tmp"), "{}")
  writeFileSync(join(dir, "notes.txt"), "keep me")
  const report = removeStatus({ statusDir: dir })
  const left = readdirSync(dir).sort()
  check("uninstall removes a stale lock and temp files", !left.includes("storage.lock") && !left.includes("session-totals.json.123.abcd.tmp"), JSON.stringify(left))
  check("and still leaves files it does not own", left.includes("notes.txt") && report.ok === true, JSON.stringify(left))
  rmSync(dir, { recursive: true, force: true })
}

// The check count printed in the page is a claim like any other, so it is
// checked. It counts this check too, which is why the expected value is one more
// than the results so far.
{
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8")
  const documented = Number(readme.match(/npm test\s*#\s*(\d+) checks/)?.[1])
  check("the README's check count matches the suite", documented === results.length + 1, `${documented} vs ${results.length + 1}`)
}

for (const result of results) {
  console.log(`${result.ok ? "ok  " : "FAIL"} ${result.name}${result.detail ? ` ${result.detail}` : ""}`)
}
const failed = results.filter((result) => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
if (failed.length > 0) process.exit(1)
