import { createHash, randomUUID } from "node:crypto"
import { mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { PORT, installDesktopEntry, removeDesktopEntry, serve, syncRenderer } from "./readout.mjs"
import { START_DELAY_MS, updateIfNeeded } from "./update.mjs"

const PLUGIN_ID = "opencode-vitals"
// The status directory keeps the name this plugin had before it was called
// opencode-vitals. Renaming it here would orphan every measurement file an
// installed copy has already written. The OPENCODE_LATENCY_* variables this
// comment used to claim to preserve have not existed for some time, and the
// README documented them for just as long — a variable that is only named in a
// comment and a manual is indistinguishable from one that works until somebody
// tries it.
// PLUGIN_ID only ever appears in a log line, so it carries the name people
// actually recognise.
const STORAGE_KEY = "history-v2"
const DEFAULT_HISTORY_LIMIT = 20
const MAX_HISTORY_LIMIT = 100
// How many sessions one process keeps in memory, and how many it lets the totals
// file carry. The in-memory cap is the working set the readout can answer for;
// the on-disk cap is only there so a machine that has opened thousands of
// sessions over months does not accumulate one entry each forever.
const MAX_SESSION_TOTALS = 50
const MAX_PUBLISHED_SESSIONS = 200
const STATUS_DIR = join(tmpdir(), "opencode-latency-monitor")
const SESSION_TOTALS_FILE = join(STATUS_DIR, "session-totals.json")
const RESPONSE_MARKER_TTL_MS = 10 * 60 * 1000
const STORAGE_LOCK_TTL_MS = 5 * 1000
const MAX_IGNORED_MESSAGE_IDS = 500
const MAX_CLOSED_TURNS = 500
const MAX_INBOX_TYPES = 200
const MARKER_PRUNE_INTERVAL_MS = 60 * 1000
// The readout used to be a window this plugin spawned, retried, and supervised.
// It is now served from inside this process, so there is no child to start, no
// lock to lose and no backoff to get wrong. What is left is a sync of the app's
// renderer copy, which is cheap and happens only when the app itself changes.
const READOUT_SYNC_INTERVAL_MS = 10 * 60 * 1000
// How often to check that a server is actually answering, and take the port back
// if it is not. A plugin that bound once and stayed bound never needed this; a
// plugin that deferred to the launcher host and then watched it go away did — and
// without it the readout stayed dark until the whole service was reloaded.
const READOUT_REVIVE_INTERVAL_MS = 5 * 1000
// How long a liveness probe waits before it decides the port is not answering.
// Generous, because a server that is up but briefly busy is not a server that is
// gone, and closing the readout over a slow moment is the mistake to avoid.
const READOUT_PROBE_TIMEOUT_MS = 5 * 1000
const SESSION_CONTEXT_TIMEOUT_MS = 3000
// A stream that stops for longer than this and then continues under the same
// message id was interrupted (a reconnect, a resumed generation). The idle gap
// is not model time, so it must not end up in the denominator of tok/s.
const STREAM_GAP_LIMIT_MS = 30 * 1000
// The status directory lives in a temporary directory, which on Linux is
// world-writable and shared. 0700 keeps another local user out of the files.
const STATUS_DIR_MODE = 0o700
const UNKNOWN_TYPE_LIMIT = 50
const UNKNOWN_TYPE_LOG_INTERVAL_MS = 5 * 60 * 1000

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))
const now = () => Date.now()
// Runtimes and companions are keyed on globalThis so repeated module evaluation shares them.
const RUNTIME_KEY = Symbol.for("opencode.latency-monitor.runtimes")

// OpenCode runs plugin setup once per location and may evaluate this module more
// than once in the same process, so the companion state lives on globalThis.
const COMPANIONS_KEY = Symbol.for("opencode.latency-monitor.companions")
// Shared across every plugin instance in the process, because OpenCode loads
// this plugin once per project and they all prune the same marker directory.
// Its nine fields used to track a spawned bar's retry state; one is left.
const companions = globalThis[COMPANIONS_KEY] ?? (globalThis[COMPANIONS_KEY] = {
  lastMarkerPruneAt: 0,
})

// The bar's lock file used to live here. The readout is drawn by the app's own
// window, so there is no second process to own anything; the name is kept out of
// the code entirely and a stale lock from an older copy is simply ignored.
const PLUGIN_VERSION_FILE = join(STATUS_DIR, "plugin-version.json")
// How many recent responses the readout keeps for its "last1" reading. The
// session average answers "is this session fast"; the latest rate answers "was
// the work I just watched fast", which is the question a long session's average
// stops being able to answer. One value is all that reading is.
const RECENT_RATE_COUNT = 1
// The denominator changed in 0.2.3: a response's rate now comes from the
// provider-active time of its steps, not from the arrival times of deltas. Old
// snapshots carry a rate measured the old way; their rate inputs are reset on
// load instead of being averaged with the new definition. Their turns, steps and
// tokens still carry over.
const RATE_METRIC = 3
// Only denominators that measure the model's own work belong in a rate.
// `stream-span` and `first-to-last` were delivery-event spans; a provider that
// batches output can make them a few milliseconds wide. They are useful as
// diagnostics, never as a divisor.
const RATE_SOURCES = new Set(["step-stream", "step-provider", "step-ended"])
// Mirrors SUBAGENT_FIELDS in bar.py: the delegated-work counters travel with the
// snapshot, so a bar from another version still keeps them.
const SUBAGENT_FIELDS = ["subagentTurns", "subagentSteps"]
// A slow or absent session API must not hold a finished measurement open: the
// turn is already complete and its numbers are already known.
const SESSION_LOOKUP_TIMEOUT_MS = 2000
// Every OpenCode instance on the machine shares one status directory, so a
// session number is only meaningful next to the project it belongs to. The
// canonical project root is preferred over this instance's own directory, so a
// worktree or a nested package files under the project it belongs to.
function projectKeyFor(location) {
  const canonical = location?.project?.canonical
  const directory = typeof canonical === "string" && canonical ? canonical : location?.directory
  return typeof directory === "string" && directory ? directory : null
}

function runtimeFor(location, project = null) {
  const root = globalThis[RUNTIME_KEY] ?? (globalThis[RUNTIME_KEY] = new Map())
  const key = location || "__global__"
  let runtime = root.get(key)
  if (!runtime) {
    runtime = { controller: null, companionTimer: null, markerTimer: null, project: null }
    root.set(key, runtime)
  }
  if (project) runtime.project = project
  return runtime
}

// A host call that does not answer must not hold a measurement open. The
// deadline is the point: the numbers are already known, so a slow lookup should
// cost nothing rather than delay the turn that produced them.
function withTimeout(promise, milliseconds) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${milliseconds}ms`)), milliseconds)
    timer.unref?.()
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

// -- the in-app readout ------------------------------------------------------
//
// The numbers used to be drawn by a window this plugin spawned: a Python process
// with a lock file, a backoff ladder, a script-change handshake and four
// platform-specific ways of asking whether the app was still open. All of that
// existed because the drawing happened outside the app.
//
// The readout is now served from this process. There is no child to supervise
// and no lock to lose; what remains is keeping a copy of the app's renderer in
// step with the app, and answering for the session the window says it is showing.
let readoutServer = null
// Set when this process could not bind the readout port because the launcher
// host already owns it. That is not a failure, but it is also not permanent: the
// host lives only as long as the window it opened, so this is a claim about now
// and is re-checked (see reviveReadout) rather than believed forever.
let readoutHostServing = false
// True while a revive probe is in flight, so the timer cannot stack them.
let readoutReviving = false
// Latches so a persistent failure is reported once rather than every second.
let readoutPlacementWarned = false
// The same latch for the launcher entry: a machine with no desktop app is a
// machine that will never get one, and being told so on every launch is noise.
let readoutEntryWarned = false

// One server for the machine, many plugin instances behind it: OpenCode loads
// this plugin once per project and they all share a process. The server cannot
// belong to whichever instance happened to start it, or the projects that loaded
// later would find no numbers at all. Session ids are unique across the machine,
// so the answer is simply the one state that knows the session.
const readoutStates = new Set()

function totalsForSession(sessionID) {
  const answer = { sessionID: typeof sessionID === "string" && sessionID ? sessionID : null, totals: null }
  for (const state of readoutStates) {
    const found = state.totalsFor(sessionID)
    if (found.totals) return found
  }
  return answer
}

function syncReadout() {
  try {
    return syncRenderer()
  } catch (error) {
    return { ok: false, reason: String(error) }
  }
}

// One decision, made wherever the plugin finds out something changed: the entry
// exists exactly while the app can actually be served. Kept in one place because
// the two mistakes it prevents are the same mistake, and because a second copy of
// this rule is a second thing to get wrong.
//
// "Serving" is not "a copy exists". After an OpenCode update the copy on disk is
// the previous version's interface, and the launcher entry hands the whole
// application to it — so a stale copy is not a missing readout, it is an
// application that will not open. The copy has to be current for the installed
// app (`syncRenderer` says so by succeeding) and the server has to be listening.
// When either half is missing the entry comes out, and OpenCode starts with its
// own UI: the readout degrades to nothing, never to a broken editor.
async function ensureReadoutEntry(state, ctx, synced) {
  const result = synced ?? syncReadout()
  const serving = result.ok && (Boolean(readoutServer) || readoutHostServing)
  if (serving) {
    const entry = installDesktopEntry()
    if (entry.ok) {
      readoutEntryWarned = false
      return { serving: true, entry }
    }
    if (entry.reason !== "no app" && !readoutEntryWarned) {
      // "no app" is not a fault: a headless or TUI-only machine measures the same
      // numbers and simply has no window to draw them in. Warning about it on
      // every launch would teach people to ignore this plugin's warnings.
      readoutEntryWarned = true
      state.warn(null, `readout launcher entry not installed: ${entry.reason}`)
    }
    // A copy is current and the server is up, but the entry that starts the app
    // pointed at them could not be written. Ours is removed rather than left
    // half-right: the app has to be able to start.
    const removed = removeDesktopEntry()
    return { serving: false, entry, removed }
  }
  // Not serving, so nothing may point at us. An entry left behind here is the
  // one state in which the application cannot start, and leaving it behind is
  // what an app update or a `rm -rf` of the data directory used to do.
  const removed = removeDesktopEntry()
  if (removed.removed > 0 && !readoutEntryWarned) {
    readoutEntryWarned = true
    state.warn(ctx, "readout removed its launcher entry: it could not serve, so OpenCode was left to start itself")
  }
  return { serving: false, entry: removed }
}

function startReadout(state) {
  // The two halves are independent and are treated as such. The server answers
  // for the numbers whether or not a copy of the app's renderer can be made, and
  // the copy can be made whether or not anything is listening yet. Gating the
  // server on the copy meant that on a machine with no desktop app — a headless
  // box, a TUI-only install — the numbers had nowhere to go at all.
  if (!readoutServer) {
    readoutServer = serve({
      getSession: totalsForSession,
      // Our own socket is listening, whatever we believed a moment ago.
      onListen: () => { readoutHostServing = false },
      onStatus: ({ placed, detail }) => {
        // Once, and only when it is wrong. This is the only signal that the app
        // renamed the slot the readout hangs on, and the symptom is a row that
        // silently is not there.
        if (!placed && !readoutPlacementWarned) {
          readoutPlacementWarned = true
          state.warn(null, `readout not shown: ${detail}`)
        }
        if (placed) readoutPlacementWarned = false
      },
      onError: (error) => {
        // The launcher host owns the same port for the window's whole life, so a
        // bind failure here means it is already serving. Removing the entry over
        // that would take the readout away for every launch after this one. But
        // this server never bound, so it is not the one that answers — the flag
        // says who is, and `readoutServer` has to stay null for reviveReadout to
        // know it has something to do.
        if (error?.code === "EADDRINUSE") {
          readoutHostServing = true
          readoutServer = null
          return
        }
        readoutServer = null
        state.warn(null, `readout server stopped: ${String(error)}`)
        // Nothing may point at a server that is not listening.
        try { removeDesktopEntry() } catch {}
      },
    })
  }
  return syncReadout()
}

// Does something actually answer on the readout port? A bind that was refused
// once ("the host owns it") is a claim about the moment, and the host it named
// may be gone by the next moment. This is what tells the two apart.
async function readoutAnswers({ timeoutMs = READOUT_PROBE_TIMEOUT_MS } = {}) {
  try {
    const response = await fetch(`http://127.0.0.1:${PORT}/__vitals-health`, {
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    })
    return Boolean(response?.ok)
  } catch {
    return false
  }
}

// If nobody is answering, take the port back. This runs on its own short timer
// rather than only on the ten-minute sync, because the failure it repairs — the
// readout going dark while a window is open — is one a person notices at once.
async function reviveReadout(state, ctx) {
  if (readoutServer || readoutReviving) return
  readoutReviving = true
  try {
    if (await readoutAnswers()) {
      // The launcher host is genuinely serving; leave it alone.
      readoutHostServing = true
      return
    }
    // Nothing is listening. Stop trusting the host and try to bind ourselves.
    readoutHostServing = false
    const synced = startReadout(state)
    try {
      await ensureReadoutEntry(state, ctx, synced)
    } catch (error) {
      state.warn(ctx, `readout launcher entry: ${String(error)}`)
    }
  } finally {
    readoutReviving = false
  }
}

// -- a reply in flight --------------------------------------------------------
//
// Records used to be written only when a response finished, so the readout sat
// on the previous reply's numbers for the whole of the current one — the one
// moment the numbers are actually worth watching. The turn already holds
// everything needed to describe itself mid-flight, and the readout asks for it
// when it polls, so there is nothing to write and nothing to keep fresh.
//
// This never touches the totals. A reply in progress has a rate that will
// change, and a turn that has not ended has not been counted; folding a
// provisional figure into a session's own numbers would make them mean two
// things at once. The readout shows the completed session and, beside it, the
// reply in flight.

// The status directory sits in a temporary directory, which on Linux is
// world-writable and shared between users. Creating it 0700 keeps another local
// account out of the measurement files; the mode is only applied when the
// directory is created, so an existing one is left alone.
async function ensureStatusDir() {
  try {
    await mkdir(STATUS_DIR, { recursive: true, mode: STATUS_DIR_MODE })
  } catch (error) {
    if (error?.code !== "EEXIST") throw error
  }
}

async function writeJsonAtomic(path, value) {
  await ensureStatusDir()
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, JSON.stringify(value), { encoding: "utf8", mode: 0o600 })
    await rename(temporary, path)
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
}

// An update is a new module evaluation, so the plugin can notice the change by
// reading its own version: no registry call, no network, nothing to trust.
function readOwnVersion() {
  try {
    const raw = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "package.json"), "utf8")
    const value = JSON.parse(raw)
    return typeof value?.version === "string" && value.version ? value.version : "unknown"
  } catch {
    return "unknown"
  }
}

async function notePluginVersion() {
  const version = readOwnVersion()
  let previous = null
  try {
    previous = JSON.parse(await readFile(PLUGIN_VERSION_FILE, "utf8"))
  } catch {
    previous = null
  }
  const known = typeof previous?.version === "string" ? previous.version : null
  if (known === version) return { version, changed: false, previous: null }
  const payload = {
    version,
    previous: known,
    updatedAt: now(),
    path: dirname(fileURLToPath(import.meta.url)),
  }
  // The bar marks an announcement as seen in this same file. Carrying the
  // marker over keeps a second instance of the plugin from resurrecting a notice
  // the readout has already shown.
  if (Number.isFinite(previous?.seenAt)) payload.seenAt = previous.seenAt
  await writeJsonAtomic(PLUGIN_VERSION_FILE, payload).catch(() => {})
  return { version, changed: true, previous: known }
}

// Pruning is throttled on a timestamp shared by every plugin instance in the
// process, so one instance's sweep also covers the others. `force` skips the
// throttle, which the tests need and a first run at startup may want.
async function pruneResponseMarkers({ force = false } = {}) {
  const attemptedAt = now()
  if (!force && attemptedAt - companions.lastMarkerPruneAt < MARKER_PRUNE_INTERVAL_MS) return
  companions.lastMarkerPruneAt = attemptedAt
  try {
    const names = await readdir(STATUS_DIR)
    for (const name of names) {
      if (!name.endsWith(".marker")) continue
      const path = join(STATUS_DIR, name)
      try {
        const info = await stat(path)
        if (attemptedAt - info.mtimeMs > RESPONSE_MARKER_TTL_MS) await unlink(path)
      } catch {
        // Another instance already removed it.
      }
    }
  } catch {
    // Pruning is opportunistic; failing to prune never blocks a measurement.
  }
}

async function claimResponse(key) {
  if (!key) return true
  const digest = createHash("sha256").update(key).digest("hex")
  const marker = join(STATUS_DIR, `response-${digest}.marker`)
  try {
    await ensureStatusDir()
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const handle = await open(marker, "wx", 0o600)
        try {
          await handle.writeFile(JSON.stringify({ createdAt: now() }))
        } finally {
          await handle.close()
        }
        void pruneResponseMarkers()
        return true
      } catch (error) {
        if (error?.code !== "EEXIST") return true
        try {
          const info = await stat(marker)
          if (now() - info.mtimeMs <= RESPONSE_MARKER_TTL_MS) return false
          await unlink(marker)
        } catch {
          return true
        }
      }
    }
  } catch {
    return true
  }
  return true
}

async function withStorageLock(fn) {
  await ensureStatusDir().catch(() => {})
  const lockPath = join(STATUS_DIR, "storage.lock")
  // Five seconds of patience before the lock is considered abandoned. The path
  // stays fail-open on purpose: losing a measurement matters less than blocking
  // the plugin, but it only happens after this long wait, never immediately.
  // The deadline sits past the TTL on purpose. When both expired at the same
  // instant, a waiter could give up at the exact moment the holder was declared
  // abandoned, and the two would then run the read-modify-write of the same
  // records at once and lose one.
  const deadline = now() + STORAGE_LOCK_TTL_MS + 2000
  while (now() < deadline) {
    let handle
    try {
      handle = await open(lockPath, "wx", 0o600)
    } catch (error) {
      if (error?.code !== "EEXIST") return fn()
      try {
        const info = await stat(lockPath)
        if (now() - info.mtimeMs > STORAGE_LOCK_TTL_MS) {
          await unlink(lockPath).catch(() => {})
          continue
        }
      } catch {
        continue
      }
      await delay(20)
      continue
    }
    try {
      return await fn()
    } finally {
      await handle.close().catch(() => {})
      await unlink(lockPath).catch(() => {})
    }
  }
  return fn()
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function numberOrNull(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

// A stored rate is only a rate when it is a positive finite number. `Number(null)`
// is 0, which used to turn an explicit "unavailable" into "0 tok/s" after a
// restart.
function positiveRateOrNull(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null
  return value
}

function eventTimestamp(event) {
  const created = isRecord(event) ? numberOrNull(event.created) : null
  return created !== null && created > 0 ? created : now()
}

// A session's totals are one snapshot, not eight independent numbers. Ranking
// whole snapshots is what keeps a reader from dividing a token count taken at
// one moment by a stream time taken at another and calling the result a
// measurement. `turns` only ever grows inside a session, so it is the primary
// key. A revision counter comes next, for a session whose turn count does not
// move — a parent credited with delegated subagent work never takes a turn of
// its own, so two credits look identical to `turns` alone and the older snapshot
// won. The timestamp is the last resort, for snapshots written before revisions.
function snapshotRank(values) {
  if (!isRecord(values)) return null
  const turns = numberOrNull(values.turns)
  const revision = numberOrNull(values.revision)
  const updatedAt = typeof values.updatedAt === "string" ? Date.parse(values.updatedAt) : numberOrNull(values.updatedAt)
  return [turns ?? -1, revision ?? 0, Number.isFinite(updatedAt) ? updatedAt : 0]
}

function newerSnapshot(current, candidate) {
  if (!isRecord(candidate)) return current
  if (!isRecord(current)) return candidate
  const left = snapshotRank(current)
  const right = snapshotRank(candidate)
  if (!right) return current
  if (!left) return candidate
  for (let index = 0; index < left.length; index += 1) {
    if (right[index] !== left[index]) return right[index] > left[index] ? candidate : current
  }
  // Equal on every key: the candidate is not demonstrably newer, so the incumbent
  // stays rather than being replaced by an indistinguishable copy.
  return current
}

// A Map evicts by key, never by value. Handing `delete` the value — which this
// used to do, via `values().next().value` — makes every delete a no-op, and the
// `while` around it then spins forever the moment the cap is reached. `keys()`
// is the whole fix; the function exists so the two callers cannot drift apart.
function dropOldest(map, limit) {
  while (map.size > limit) {
    const oldest = map.keys().next()
    if (oldest.done) break
    map.delete(oldest.value)
  }
}

// Bound what one publish writes. Sessions are ranked exactly as snapshots are, so
// what survives is the work that got furthest, not the work that happened to be
// inserted first.
function prunePublishedSessions(sessions, limit) {
  const entries = Object.entries(sessions)
  if (entries.length <= limit) return sessions
  entries.sort((left, right) => {
    const a = snapshotRank(left[1])
    const b = snapshotRank(right[1])
    if (!a || !b) return 0
    for (let index = 0; index < a.length; index += 1) {
      if (a[index] !== b[index]) return b[index] - a[index]
    }
    return 0
  })
  const kept = Object.create(null)
  for (const [sessionID, snapshot] of entries.slice(0, limit)) kept[sessionID] = snapshot
  return kept
}

function normalizeOptions(raw) {
  const requestedLimit = Number(raw?.historyLimit)
  const historyLimit = Number.isFinite(requestedLimit)
    ? Math.min(MAX_HISTORY_LIMIT, Math.max(1, Math.floor(requestedLimit)))
    : DEFAULT_HISTORY_LIMIT
  const popup = raw?.popup !== false
  return {
    enabled: raw?.enabled !== false,
    historyLimit,
    // Off by default: one line per completed turn in somebody else's log file
    // is noise, and the numbers are on the readout. Errors and version changes are
    // printed whatever this says.
    log: raw?.log === true,
    popup,
  }
}

// The event names this plugin depends on. Anything outside this list is counted
// rather than dropped in silence: a renamed or removed event would otherwise
// delete a measurement with no error anywhere, which is the one failure mode
// that cannot be noticed from the outside.
const HANDLED_TYPES = new Set([
  "session.viewed",
  "session.inbox.enqueued",
  "session.inbox.delivered",
  "session.compaction.started",
  "session.compaction.ended",
  "session.compaction.failed",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.step.started",
  "session.step.streamed",
  "session.step.ended",
  "session.step.failed",
  "session.retry.scheduled",
  "session.text.started",
  "session.text.delta",
  "session.text.ended",
  "session.reasoning.started",
  "session.reasoning.ended",
  "session.reasoning.delta",
  "session.usage.updated",
  // The model writing a tool call's arguments. These are model output exactly
  // like text is, and they are the only place their generation time is visible:
  // a step's output tokens include its tool call, so ignoring these events left
  // tokens in the numerator with no time in the denominator.
  "session.tool.input.started",
  "session.tool.input.delta",
  "session.tool.input.ended",
])
// Known and deliberately not measured: synthetic inbox items, usage records,
// session lifecycle and single bookkeeping events are somebody else's business,
// and none of them is model output. Before these names were listed, an ordinary
// `session.status` or `session.created` was counted as an unknown event and
// reported on every record and in a warning — which is precisely the noise the
// unknown-event mechanism exists to avoid, aimed at the events it should trust.
const IGNORED_TYPES = new Set([
  "session.synthetic",
  "session.usage.recorded",
  "session.idle",
  "session.metadata.updated",
  "session.model.selected",
  "session.agent.selected",
  "session.compaction.delta",
  "session.created",
  "session.deleted",
  "session.moved",
  "session.renamed",
  "session.forked",
  "session.archived",
  "session.unarchived",
  "session.status",
  "session.permissions",
  "session.compacted",
  "session.inbox.cancelled",
  "session.inbox.delivery.changed",
])
// Whole families OpenCode emits around work this plugin does not measure: tool
// execution (as opposed to session.tool.input.*, which is the model writing the
// arguments), shells, skills and interface state. Naming the family keeps a new
// event inside it from being reported as an unknown measurement event, while a
// rename of an event this plugin does depend on still shows up as unknown.
const IGNORED_PREFIXES = [
  "session.tool.",
  "session.shell.",
  "session.skill.",
  "session.tab.",
  "session.form.",
  "session.commands.",
  "session.permission.",
  "session.revert.",
  "session.title.",
  "session.child.",
  "session.message.",
  "session.pending.",
  "session.instructions.",
  "session.sidebar.",
  "session.composer.",
  "session.copy.",
  "session.pin.",
  "session.toggle.",
  "session.page.",
  "session.line.",
  "session.half.",
  "session.input.",
  "session.new.",
]

function isIgnoredEventType(type) {
  return IGNORED_TYPES.has(type) || IGNORED_PREFIXES.some((prefix) => type.startsWith(prefix))
}

function normalizeEvent(event) {
  if (!isRecord(event)) return { type: undefined, value: {} }
  const data = isRecord(event.properties)
    ? event.properties
    : isRecord(event.data)
      ? event.data
      : event
  const nested = isRecord(data.properties)
    ? data.properties
    : isRecord(data.data)
      ? data.data
      : data
  const rawType = typeof event.type === "string" ? event.type : nested.type
  return { type: typeof rawType === "string" ? rawType : undefined, value: nested }
}

function readSessionID(value) {
  return value?.sessionID ?? value?.properties?.sessionID ?? value?.data?.sessionID
}

function readOutputTokens(value) {
  const candidates = [
    value?.tokens?.output,
    value?.tokens?.outputTokens,
    value?.usage?.tokens?.output,
    value?.usage?.output,
    value?.outputTokens,
  ]
  for (const candidate of candidates) {
    const number = Number(candidate)
    if (Number.isFinite(number) && number >= 0) return number
  }
  return null
}

function contextOutputTokens(value, targetMessageID) {
  let latest = null
  const visit = (node, depth = 0) => {
    if (depth > 8 || node === null || node === undefined) return
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1)
      return
    }
    if (!isRecord(node)) return
    const id = node.id ?? node.messageID
    const role = node.role ?? node.info?.role
    if ((!targetMessageID || id === targetMessageID) && (role === "assistant" || id === targetMessageID)) {
      const direct = readOutputTokens(node) ?? readOutputTokens(node.info) ?? readOutputTokens(node.message)
      if (direct !== null) latest = direct
    }
    for (const key of ["data", "messages", "info", "message", "parts"]) {
      if (key in node) visit(node[key], depth + 1)
    }
  }
  visit(value)
  return latest
}

function firstNonWhitespaceIndex(text) {
  for (let index = 0; index < text.length; index += 1) {
    if (!/\s/u.test(text[index])) return index
  }
  return -1
}

function formatMs(value) {
  return value === null || value === undefined ? "unavailable" : `${value.toFixed(2)} ms`
}

function createState(rawOptions, context = {}) {
  const options = normalizeOptions(rawOptions)
  const project = typeof context.project === "string" && context.project ? context.project : null
  const active = new Map()
  const finishing = new Set()
  const finishQueues = new Map()
  const compactingSessions = new Set()
  const ignoredSessions = new Set()
  // Sessions with an execution open, tracked even while compaction ignores the
  // turn itself. Without it, "stop ignoring when the compaction ends" could not
  // tell a compaction that runs inside an execution from one that does not.
  const executions = new Set()
  const inboxTypes = new Map()
  const seenEventIDs = new Set()
  const unknownEventTypes = new Map()
  let unknownEventTotal = 0
  let unknownLoggedAt = 0
  const ignoredMessageIDs = new Set()
  const completedResponseKeys = new Set()
  const closedTurns = new Map()
  const sessionTotals = new Map()
  // sessionID -> the session that delegated to it, or null when it is a root
  // session. A subagent runs as a child session, so its work is invisible to the
  // session that asked for it unless the link is followed.
  const sessionParents = new Map()
  const parentLookups = new Map()
  let storage
  let persistChain = Promise.resolve()
  let currentSession = { known: false, id: null }

  function writeLine(ctx, line, level) {
    // One sink, not two: OpenCode's own logger when the host offers it, the
    // console otherwise. Writing the same line to both duplicated every
    // measurement in the log and in the terminal.
    const app = ctx?.app
    if (app && typeof app.log === "function") {
      try {
        void Promise.resolve(app.log({
          body: { service: PLUGIN_ID, level, message: line },
        })).catch(() => {})
        return
      } catch {
        // Fall through to the console.
      }
    }
    try {
      if (level === "info") console.log(line)
      else console.warn(line)
    } catch {
      // A missing console never blocks a measurement.
    }
  }

  // The per-measurement line, off unless it was asked for.
  function log(ctx, message) {
    if (!options.log) return
    writeLine(ctx, `[${PLUGIN_ID}] ${message}`, "info")
  }

  // Everything that says something is wrong, or that something changed. These
  // ignore the `log` option, because a silent failure is the one outcome this
  // plugin must not have.
  function warn(ctx, message) {
    writeLine(ctx, `[${PLUGIN_ID}] ${message}`, "warn")
  }

  function noteUnknownType(ctx, type) {
    unknownEventTotal += 1
    unknownEventTypes.set(type, (unknownEventTypes.get(type) ?? 0) + 1)
    while (unknownEventTypes.size > UNKNOWN_TYPE_LIMIT) {
      unknownEventTypes.delete(unknownEventTypes.keys().next().value)
    }
    // Once every few minutes at most, so a busy session cannot turn this into
    // the noise it was introduced to avoid.
    const stamp = now()
    if (stamp - unknownLoggedAt < UNKNOWN_TYPE_LOG_INTERVAL_MS) return
    unknownLoggedAt = stamp
    warn(ctx, `${unknownEventTotal} event(s) of unknown type ignored: ${summarizeUnknownEvents()}`)
  }

  function summarizeUnknownEvents() {
    return [...unknownEventTypes.entries()]
      .sort((left, right) => right[1] - left[1])
      .slice(0, 5)
      .map(([type, count]) => `${type}×${count}`)
      .join(", ")
  }

  // One entry per project. This file used to hold a single session, so the last
  // OpenCode instance on the machine to publish won it, and its numbers were
  // shown under whichever project the session belonged to. Each instance now writes
  // only its own key and merges the rest, so a bar can ask for its project.
  // The session on screen, held in memory. It used to be published to a file,
  // because a separate process had to be told; the readout is asked directly now,
  // so there is nothing to publish — and writing it out cost a storage-lock
  // acquisition on every prompt.
  function setCurrentSessionId(sessionID) {
    if (typeof sessionID !== "string" || !sessionID) return
    currentSession = { known: true, id: sessionID }
  }

  // A reply in progress, described without pretending to be finished. The
  // streaming span is the same denominator the finished record uses, and it
  // stays null until something has actually streamed: a rate before the first
  // token would divide by almost nothing.
  async function load() {
    if (!storage) return
    try {
      const response = await storage.get(STORAGE_KEY)
      const stored = response?.data ?? response
      if (Array.isArray(stored?.records)) {
        for (const record of stored.records) {
          if (!isRecord(record) || typeof record.sessionID !== "string") continue
          sessionTotals.set(record.sessionID, mergeSeededTotals(sessionTotals.get(record.sessionID), record))
        }
        log(null, `loaded ${stored.records.length} saved measurements`)
      }
    } catch {
      log(null, "could not load saved measurements; continuing with an empty history")
    }
    // History is capped, so a rebuilt session can be behind the totals this or
    // another instance already published. The totals file is the further-along
    // record of the session, and starting from it is what stops a restart from
    // walking a session's numbers — and its last-rate reading — backwards.
    try {
      const raw = JSON.parse(await readFile(SESSION_TOTALS_FILE, "utf8"))
      const sessions = isRecord(raw?.sessions) ? raw.sessions : {}
      for (const [sessionID, snapshot] of Object.entries(sessions)) {
        if (typeof sessionID !== "string" || !isRecord(snapshot)) continue
        sessionTotals.set(sessionID, mergeSeededTotals(sessionTotals.get(sessionID), { sessionTotals: snapshot }))
      }
    } catch {
      // No totals file yet (or it is unreadable): history alone is what there is.
    }
    // Publish what was just rebuilt, so the readout gets the merged view — including
    // the last-rate reading history supplied — without waiting for a new response.
    void publishSessionTotals().catch(() => {})
  }

  function emptyTotals() {
    return {
      turns: 0,
      steps: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      generatedTokens: 0,
      activeStreamMs: 0,
      // The rate's own numerator and denominator. `generatedTokens` and
      // `activeStreamMs` above include work this session delegated to subagents,
      // and a delegated token arrived with no streaming time of its own here — so
      // dividing it by the parent's own time prints a speed the session never ran
      // at. These two counters are this session's own turns alone.
      ownGeneratedTokens: 0,
      ownActiveStreamMs: 0,
      // Work this session delegated to subagents. A subagent runs as a child
      // session with its own stream time, so its tokens are counted here but
      // its time is not: adding them to the parent's rate would print a speed
      // the session never produced.
      subagentTurns: 0,
      subagentSteps: 0,
      project,
      tokensPerSecond: null,
      // Which denominator the rate fields were measured with. Older snapshots
      // carry a rate from the delta-arrival span; that number is not comparable
      // with the step-time one and must not be averaged into it.
      rateMetric: RATE_METRIC,
      rateSource: null,
      // The rate of the most recent response, so the readout can show the reply
      // that just finished instead of the whole session. A response without a
      // rate contributes nothing rather than a zero.
      recentRates: [],
      // Bumped on every change to these totals. `turns` cannot rank a parent that
      // has only been credited with delegated work, so the revision is what makes
      // the newer of two such snapshots win instead of the older.
      revision: 0,
      updatedAt: null,
    }
  }

  function pushRecentRate(totals, rate) {
    // Every finished response contributes its rate. A replayed response never
    // reaches here — the response marker and the completed-turn set refuse it
    // first — so a value that merely equals the previous one is a real response
    // that happened to run at the same speed, and it still replaces the reading.
    if (!Number.isFinite(rate) || rate <= 0) return
    totals.recentRates.push(Math.round(rate * 10) / 10)
    while (totals.recentRates.length > RECENT_RATE_COUNT) totals.recentRates.shift()
  }

  function readRecentRates(value) {
    if (!Array.isArray(value)) return []
    return value
      .filter((rate) => Number.isFinite(rate) && rate > 0)
      .map((rate) => Math.round(rate * 10) / 10)
      .slice(-RECENT_RATE_COUNT)
  }

  function mergeSeededTotals(existing, record) {
    const totals = existing ?? emptyTotals()
    const snapshot = isRecord(record.sessionTotals) ? record.sessionTotals : null
    if (snapshot) {
      // Keep one snapshot whole. Taking the maximum of each field separately
      // can build a pair that never coexisted, and every reader divides one by
      // the other.
      const winner = newerSnapshot(totals, snapshot)
      if (winner === snapshot) {
        for (const field of ["turns", "steps", "outputTokens", "reasoningTokens", "generatedTokens", "activeStreamMs"]) {
          totals[field] = numberOrNull(snapshot[field]) ?? 0
        }
        for (const field of SUBAGENT_FIELDS) {
          totals[field] = numberOrNull(snapshot[field]) ?? 0
        }
        // A snapshot from before this field existed has no delegated-token
        // history to separate, so its own totals are all of it.
        const source = typeof snapshot.rateSource === "string" ? snapshot.rateSource : null
        const storedRate = positiveRateOrNull(snapshot.tokensPerSecond)
        const ownGenerated = numberOrNull(snapshot.ownGeneratedTokens) ?? numberOrNull(snapshot.generatedTokens) ?? 0
        const ownActive = numberOrNull(snapshot.ownActiveStreamMs) ?? numberOrNull(snapshot.activeStreamMs) ?? 0
        const rated = (numberOrNull(snapshot.rateMetric) ?? 0) >= RATE_METRIC &&
          RATE_SOURCES.has(source) &&
          storedRate !== null &&
          ownGenerated > 0 &&
          ownActive > 0
        totals.ownGeneratedTokens = rated ? ownGenerated : 0
        totals.ownActiveStreamMs = rated ? ownActive : 0
        totals.revision = numberOrNull(snapshot.revision) ?? 0
        if (typeof snapshot.project === "string" && snapshot.project) totals.project = snapshot.project
        totals.tokensPerSecond = rated ? storedRate : null
        totals.rateSource = rated ? source : null
        // An explicitly empty list is newer information too: it must be able to
        // clear a rate that came from the old denominator. A rated snapshot with
        // no list is treated as empty rather than inheriting a stale one.
        totals.recentRates = rated && Array.isArray(snapshot.recentRates) ? readRecentRates(snapshot.recentRates) : []
        totals.rateMetric = RATE_METRIC
        totals.updatedAt = typeof snapshot.updatedAt === "string" ? snapshot.updatedAt : totals.updatedAt
      }
    } else {
      totals.turns += 1
      totals.steps += Number.isFinite(record.stepCount) ? record.stepCount : 0
      for (const field of ["outputTokens", "reasoningTokens", "generatedTokens"]) {
        if (Number.isFinite(record[field]) && record[field] > 0) totals[field] += record[field]
      }
      if (Number.isFinite(record.activeStreamMs) && record.activeStreamMs > 0) {
        totals.activeStreamMs += record.activeStreamMs
      }
      // The rate accumulators only accept records measured with a denominator
      // that means model time. Old history still contributes turns, steps and
      // tokens; its rate is not comparable and is dropped. A record with no rate
      // contributes no time either — its tokens must not enter the numerator
      // alone.
      const source = typeof record.rateSource === "string" ? record.rateSource : null
      const storedRate = positiveRateOrNull(record.tokensPerSecond)
      const rated = (numberOrNull(record.rateMetric) ?? 0) >= RATE_METRIC &&
        RATE_SOURCES.has(source) &&
        storedRate !== null &&
        Number.isFinite(record.generatedTokens) && record.generatedTokens > 0 &&
        Number.isFinite(record.activeStreamMs) && record.activeStreamMs > 0
      if (rated) {
        totals.ownGeneratedTokens += record.generatedTokens
        totals.ownActiveStreamMs += record.activeStreamMs
        totals.tokensPerSecond = totals.ownGeneratedTokens / (totals.ownActiveStreamMs / 1000)
        totals.rateSource = source
      }
      totals.revision += 1
      totals.rateMetric = RATE_METRIC
      totals.updatedAt = typeof record.completedAt === "string" ? record.completedAt : totals.updatedAt
    }
    // Deliberately no pushRecentRate here. A rate measured before the tool-call
    // arguments were counted as model time is a different quantity — that is the
    // 4686 tok/s that started all this — and mixing the two would put a number
    // nobody can defend in front of the user. The list starts with the first
    // response measured the current way; a rated snapshot that already carries a
    // list keeps it.
    return totals
  }

  async function persist(record) {
    if (!storage) return
    persistChain = persistChain
      .catch(() => {})
      .then(() => withStorageLock(async () => {
        let existing = []
        try {
          const response = await storage.get(STORAGE_KEY)
          const stored = response?.data ?? response
          if (isRecord(stored) && Array.isArray(stored.records)) {
            existing = stored.records.filter(isRecord)
          }
        } catch {
          existing = []
        }
        const maxSequence = existing.reduce((maximum, item) => Math.max(maximum, numberOrNull(item.sequence) ?? 0), 0)
        record.sequence = maxSequence + 1
        const merged = [...existing.filter((item) => item.id !== record.id), record]
          .sort((left, right) => (numberOrNull(left.sequence) ?? 0) - (numberOrNull(right.sequence) ?? 0))
          .slice(-options.historyLimit)
        await storage.set(STORAGE_KEY, { version: 1, records: merged })
      }))
      .catch(() => {})
    await persistChain
  }

  function responseKey(sessionID, messageID) {
    return messageID ? `${sessionID}:${messageID}` : null
  }

  function responseWasCompleted(sessionID, messageID) {
    const key = responseKey(sessionID, messageID)
    return key !== null && completedResponseKeys.has(key)
  }

  function rememberTurn(turn) {
    const keys = [
      responseKey(turn.sessionID, turn.assistantMessageID),
      responseKey(turn.sessionID, turn.messageID),
      `${turn.sessionID}:@${turn.startedAt}`,
    ].filter((key) => key !== null)
    const uniqueKeys = [...new Set(keys)]
    for (const key of uniqueKeys) {
      completedResponseKeys.add(key)
      while (completedResponseKeys.size > 2000) {
        completedResponseKeys.delete(completedResponseKeys.values().next().value)
      }
    }
    // Refresh insertion order on every close, so eviction drops the session that
    // closed longest ago rather than the one that happened to close first: a
    // `Map.set` on an existing key keeps its original position.
    closedTurns.delete(turn.sessionID)
    closedTurns.set(turn.sessionID, uniqueKeys)
    while (closedTurns.size > MAX_CLOSED_TURNS) closedTurns.delete(closedTurns.keys().next().value)
    return true
  }

  function ignoreMessageID(messageID) {
    if (!messageID) return
    ignoredMessageIDs.add(messageID)
    while (ignoredMessageIDs.size > MAX_IGNORED_MESSAGE_IDS) {
      ignoredMessageIDs.delete(ignoredMessageIDs.values().next().value)
    }
  }

  function rememberInboxType(inboxID, type) {
    if (!inboxID || !type) return
    inboxTypes.set(inboxID, type)
    while (inboxTypes.size > MAX_INBOX_TYPES) inboxTypes.delete(inboxTypes.keys().next().value)
  }

  function createTurn(sessionID, messageID, startedAt, startSource) {
    return {
      sessionID,
      messageID: messageID ?? null,
      assistantMessageID: null,
      assistantMessageIDs: new Set(),
      startedAt,
      startSource,
      hasEvidence: false,
      firstTokenAt: null,
      firstTextAt: null,
      firstCharAt: null,
      lastTextAt: null,
      lastAnyAt: null,
      characterCount: 0,
      reasoningCharacterCount: 0,
      deltaCount: 0,
      reasoningDeltaCount: 0,
      toolArgCharacters: 0,
      toolArgDeltaCount: 0,
      toolInputs: new Map(),
      snapshotLengths: new Map(),
      spans: new Map(),
      // One timing record per assistant message (one model step). The provider
      // boundary is the honest denominator: step.started carries the request
      // dispatch time, and step.streamed is emitted when the provider's response
      // body ends, before any tool starts running.
      stepTimings: new Map(),
      // First live delta by assistant message. Kept apart from stepTimings so a
      // text-only turn with no step events does not look like a timed step.
      liveOutputs: new Map(),
      untimedSteps: 0,
      stepCount: 0,
      stepOutputTokens: 0,
      stepReasoningTokens: 0,
      agentStats: new Map(),
      messageOutputTokens: null,
      usageBaseline: null,
      usageLatest: null,
      model: null,
      agent: null,
      compaction: false,
      ignored: false,
    }
  }

  function begin(sessionID, messageID, startedAt = now(), startSource = "execution") {
    if (!options.enabled || !sessionID) return undefined
    if (messageID && ignoredMessageIDs.has(messageID)) return undefined
    if (compactingSessions.has(sessionID) || ignoredSessions.has(sessionID)) return undefined
    if (responseWasCompleted(sessionID, messageID)) return undefined
    const existing = active.get(sessionID)
    if (existing) {
      if (!existing.messageID && messageID) existing.messageID = messageID
      return existing
    }
    const closed = closedTurns.get(sessionID)
    if (closed) {
      const sameClosedResponse = messageID && closed.includes(responseKey(sessionID, messageID))
      if (sameClosedResponse) return undefined
      closedTurns.delete(sessionID)
    }
    const turn = createTurn(sessionID, messageID, startedAt, startSource)
    active.set(sessionID, turn)
    return turn
  }

  function ensureTurn(sessionID, messageID, startedAt = now(), startSource = "delta") {
    if (!options.enabled || !sessionID) return undefined
    if (messageID && ignoredMessageIDs.has(messageID)) return undefined
    if (compactingSessions.has(sessionID) || ignoredSessions.has(sessionID)) return undefined
    if (responseWasCompleted(sessionID, messageID)) return undefined
    let turn = active.get(sessionID)
    if (!turn) {
      const closed = closedTurns.get(sessionID)
      if (closed) {
        const knownClosed = messageID && closed.includes(responseKey(sessionID, messageID))
        if (knownClosed || !messageID) return undefined
        closedTurns.delete(sessionID)
      }
      turn = createTurn(sessionID, messageID, startedAt, startSource)
      active.set(sessionID, turn)
    } else if (!turn.messageID && messageID) {
      turn.messageID = messageID
    }
    return turn
  }

  function noteAssistantMessage(turn, messageID) {
    if (!turn || !messageID) return
    turn.assistantMessageID = messageID
    turn.assistantMessageIDs.add(messageID)
  }

  function setMetadata(turn, value) {
    if (!turn) return
    const model = value?.model ?? value
    if (model?.providerID && model?.modelID) {
      turn.model = `${model.providerID}/${model.modelID}`
    } else if (model?.providerID && model?.id) {
      turn.model = `${model.providerID}/${model.id}`
    }
    if (typeof value?.agent === "string") turn.agent = value.agent
  }

  function updateSpan(turn, messageID, at) {
    const key = messageID ?? "unknown"
    const span = turn.spans.get(key)
    if (!span) {
      turn.spans.set(key, { first: at, last: at, total: 0 })
      return
    }
    // A long silence under one message id is an interrupted stream that came
    // back, not the model thinking. The silence is not model time and must not be
    // counted, but the streaming before it is: the earlier stretch is banked and
    // the span starts again, so only the gap is dropped. Resetting `first` without
    // banking threw the earlier time away and made a reconnect look fast.
    if (at - span.last > STREAM_GAP_LIMIT_MS) {
      if (span.last > span.first) span.total += span.last - span.first
      span.first = at
      span.last = at
      return
    }
    span.last = at
  }

  function recordTextDelta(turn, delta, receivedAt) {
    if (!turn || !delta) return
    const characters = [...delta].length
    turn.hasEvidence = true
    if (turn.firstTokenAt === null) turn.firstTokenAt = receivedAt
    if (turn.firstTextAt === null) turn.firstTextAt = receivedAt
    turn.lastTextAt = receivedAt
    turn.lastAnyAt = receivedAt
    turn.deltaCount += 1
    turn.characterCount += characters
    if (turn.firstCharAt === null && firstNonWhitespaceIndex(delta) >= 0) {
      turn.firstCharAt = receivedAt
    }
  }

  function snapshotKey(value) {
    return `${value.assistantMessageID ?? value.messageID ?? "text"}:${value.ordinal ?? 0}`
  }

  function appendSnapshot(turn, key, text, receivedAt, messageID) {
    if (!turn || typeof text !== "string") return
    const characters = [...text]
    const previousLength = turn.snapshotLengths.get(key) ?? 0
    if (characters.length > previousLength) {
      turn.snapshotLengths.set(key, characters.length)
      recordTextDelta(turn, characters.slice(previousLength).join(""), receivedAt)
    } else {
      turn.snapshotLengths.set(key, previousLength)
    }
    // A final snapshot is still output arriving late. It must extend the
    // diagnostic span even when it repeats text the deltas already delivered —
    // otherwise the common "deltas first, identical text.ended" case kept the
    // span at the last delta.
    if (characters.length > 0) updateSpan(turn, messageID, receivedAt)
  }

  function consumeTextDelta(turn, value, receivedAt) {
    const delta = value.delta
    if (typeof delta !== "string" || delta.length === 0) return
    const key = snapshotKey(value)
    const characters = [...delta].length
    turn.snapshotLengths.set(key, (turn.snapshotLengths.get(key) ?? 0) + characters)
    recordTextDelta(turn, delta, receivedAt)
    updateSpan(turn, value.assistantMessageID, receivedAt)
    noteStepLiveOutput(turn, value.assistantMessageID, receivedAt)
  }

  function consumeReasoningDelta(turn, value, receivedAt) {
    const delta = value.delta
    if (typeof delta !== "string" || delta.length === 0) return
    turn.hasEvidence = true
    if (turn.firstTokenAt === null) turn.firstTokenAt = receivedAt
    turn.lastAnyAt = receivedAt
    turn.reasoningDeltaCount += 1
    turn.reasoningCharacterCount += [...delta].length
    updateSpan(turn, value.assistantMessageID, receivedAt)
    noteStepLiveOutput(turn, value.assistantMessageID, receivedAt)
  }

  // The model writing out a tool call's arguments. These events carry the same
  // assistantMessageID as the text of the step they belong to, so they extend
  // that message's span instead of starting a new one: a step is text and
  // thinking and tool call together, and the step's tokens cover all three.
  function consumeToolInput(turn, value, receivedAt) {
    turn.hasEvidence = true
    if (turn.firstTokenAt === null) turn.firstTokenAt = receivedAt
    turn.lastAnyAt = receivedAt
    const key = typeof value.id === "string" && value.id ? value.id : (value.assistantMessageID ?? "unknown")
    const previous = turn.toolInputs.get(key) ?? 0
    const delta = typeof value.delta === "string" ? value.delta : ""
    // `ended` carries the finished input as `text`, which is what a tool call
    // whose arguments never streamed has instead of a series of deltas.
    const characters = delta.length > 0
      ? previous + [...delta].length
      : typeof value.text === "string"
        ? Math.max(previous, [...value.text].length)
        : previous
    if (characters !== previous) {
      turn.toolInputs.set(key, characters)
      turn.toolArgCharacters += characters - previous
    }
    if (delta.length > 0) {
      turn.toolArgDeltaCount += 1
      noteStepLiveOutput(turn, value.assistantMessageID, receivedAt)
    }
    updateSpan(turn, value.assistantMessageID, receivedAt)
  }

  function stepTiming(turn, messageID) {
    let timing = turn.stepTimings.get(messageID)
    if (!timing) {
      timing = { startedAt: null, streamedAt: null, endedAt: null, terminalAt: null, firstLiveOutputAt: turn.liveOutputs.get(messageID) ?? null, counted: false, failed: false, retryScheduled: false, awaitingStream: false, retried: false, hasTokenRecord: false, outputTokens: 0, reasoningTokens: 0, agentKey: null }
      turn.stepTimings.set(messageID, timing)
    }
    return timing
  }

  // A retry starts the same assistant message again: its previous failed attempt
  // must not leave tokens behind in the totals while the new attempt supplies a
  // fresh duration. This is the one place a step's tokens are removed.
  function subtractStepStats(turn, timing) {
    if (!timing.counted) return
    turn.stepCount = Math.max(0, turn.stepCount - 1)
    turn.stepOutputTokens = Math.max(0, turn.stepOutputTokens - timing.outputTokens)
    turn.stepReasoningTokens = Math.max(0, turn.stepReasoningTokens - timing.reasoningTokens)
    const stats = timing.agentKey === null ? null : turn.agentStats.get(timing.agentKey)
    if (stats) {
      stats.steps = Math.max(0, stats.steps - 1)
      stats.outputTokens = Math.max(0, stats.outputTokens - timing.outputTokens)
      stats.reasoningTokens = Math.max(0, stats.reasoningTokens - timing.reasoningTokens)
      if (stats.steps === 0) turn.agentStats.delete(timing.agentKey)
    }
    timing.counted = false
    timing.terminalAt = null
  }

  function noteStepStarted(turn, messageID, startedAt) {
    if (!turn || typeof messageID !== "string" || !messageID) return
    const timing = stepTiming(turn, messageID)
    // Only a step that failed, or that OpenCode announced a retry for, may start
    // again. A redelivered start before the terminal, or a stray start after
    // success, must not erase tokens or boundaries that already arrived.
    if (timing.failed || timing.retryScheduled) {
      subtractStepStats(turn, timing)
      timing.streamedAt = null
      timing.endedAt = null
      timing.firstLiveOutputAt = null
      turn.liveOutputs.delete(messageID)
      timing.failed = false
      timing.retryScheduled = false
      // Step events carry no attempt id. Once a step restarts, an old terminal
      // and a new one are indistinguishable, so the turn is not rated at all.
      // A missing rate is honest; pairing the old tokens with the new interval
      // is not.
      timing.retried = true
      // A retry's attempt is not trusted until its provider boundary arrives.
      // Without one, a late terminal from the previous attempt could supply the
      // old tokens for a one-millisecond new interval.
      timing.awaitingStream = true
    } else if (timing.startedAt !== null || timing.counted || timing.streamedAt !== null || timing.endedAt !== null) {
      return
    }
    timing.startedAt = Number.isFinite(startedAt) && startedAt > 0 ? startedAt : null
  }

  function noteStepStreamed(turn, messageID, at) {
    if (!turn || typeof messageID !== "string" || !messageID) return
    const timing = stepTiming(turn, messageID)
    // A provider boundary after the accepted terminal is a duplicate/invalid
    // order. It must not erase a counted terminal or move the denominator.
    if (timing.counted) return
    // A retried step is not rated; still record the boundary for diagnostics but
    // never let a late old stream clear the waiting state of a new attempt.
    timing.streamedAt = timing.streamedAt === null ? at : Math.max(timing.streamedAt, at)
    timing.awaitingStream = false
  }

  function noteStepEnded(turn, messageID, at, failed = false) {
    if (!turn || typeof messageID !== "string" || !messageID) return
    const timing = stepTiming(turn, messageID)
    // The terminal's time is stored by addStepTokens only when that terminal is
    // the one accepted for this attempt. A redelivered older terminal must not
    // stretch the denominator, and a newer replacement must move it.
    // A failed attempt stays failed until a real retry starts. A late success
    // event must not resurrect it; a successful attempt clears only the retry
    // announcement, not a failure that preceded it.
    if (failed) timing.failed = true
    else timing.retryScheduled = false
  }

  function noteRetryScheduled(turn, messageID) {
    if (!turn || typeof messageID !== "string" || !messageID) return
    stepTiming(turn, messageID).retryScheduled = true
  }

  // The first live delta is the model's first generated token. A final
  // `text.ended` snapshot is not live: it may carry a whole reply that was
  // generated before the first event the plugin saw.
  function noteStepLiveOutput(turn, messageID, at) {
    if (!turn || typeof messageID !== "string" || !messageID) return
    const previous = turn.liveOutputs.get(messageID)
    const first = previous === undefined ? at : Math.min(previous, at)
    turn.liveOutputs.set(messageID, first)
    const timing = turn.stepTimings.get(messageID)
    if (timing) timing.firstLiveOutputAt = timing.firstLiveOutputAt === null ? first : Math.min(timing.firstLiveOutputAt, first)
  }

  function addStepTokens(turn, tokens, messageID, at) {
    if (!turn) return
    const record = isRecord(tokens) ? tokens : null
    if (typeof messageID === "string" && messageID) {
      const timing = stepTiming(turn, messageID)
      // A restarted step is not measured. Its attempts cannot be told apart in
      // the event stream, so no token record from either attempt is trusted.
      if (timing.retried) return
      // A terminal that predates this attempt's start, or its provider boundary,
      // belongs to an earlier attempt. Never pair its tokens with this interval.
      if (timing.startedAt !== null && at < timing.startedAt) return
      if (timing.streamedAt !== null && at < timing.streamedAt) return
      // A second terminal for the same attempt is a duplicate, not a new
      // measurement. A real retry already reset `counted` and marks the turn
      // unrated, so there is no reason to replace a counted record here.
      if (timing.counted) return
      timing.counted = true
      timing.terminalAt = at
      timing.endedAt = at
      timing.hasTokenRecord = record !== null
      timing.outputTokens = record ? numberOrNull(record.output) ?? 0 : 0
      timing.reasoningTokens = record ? numberOrNull(record.reasoning) ?? 0 : 0
      timing.agentKey = turn.agent ?? "unknown"
    } else {
      // A step without an assistant message id cannot be matched to a start or
      // streamed boundary. It still counts as a step, but it makes the timing
      // incomplete instead of silently sharing another step's duration.
      turn.untimedSteps += 1
    }
    // A tokenless step is still a model step, and OpenCode's own rate includes
    // its duration with zero tokens. Dropping it from both sides made a turn
    // with one failed tokenless step look faster than it was.
    const output = record ? numberOrNull(record.output) : null
    const reasoning = record ? numberOrNull(record.reasoning) : null
    turn.stepCount += 1
    if (output !== null) turn.stepOutputTokens += output
    if (reasoning !== null) turn.stepReasoningTokens += reasoning
    // Kept per agent, because a turn that ran a subagent has steps and tokens
    // that belong to somebody else and a single total hides that.
    const key = turn.agent ?? "unknown"
    let stats = turn.agentStats.get(key)
    if (!stats) {
      stats = { steps: 0, outputTokens: 0, reasoningTokens: 0 }
      turn.agentStats.set(key, stats)
    }
    stats.steps += 1
    if (output !== null) stats.outputTokens += output
    if (reasoning !== null) stats.reasoningTokens += reasoning
  }

  // Sum the model's streaming time for every step whose tokens are counted.
  // When a live delta exists, start at that first token: the wait before it is
  // prefill/TTFT, not generation. When a step arrived atomically, there is no
  // first token to subtract, so its provider interval is the honest fallback.
  // A complete result needs a positive duration for *every* counted step.
  function stepTimingTotal(turn) {
    let total = 0
    let providerTotal = 0
    let counted = 0
    let timed = 0
    let liveSteps = 0
    let allStreamed = true
    let uncountedBoundary = false
    for (const timing of turn.stepTimings.values()) {
      if (timing.retried) {
        // A restarted step has no attempt identity in the event stream. Its
        // tokens and its interval cannot be proven to belong together.
        uncountedBoundary = true
      }
      if (timing.awaitingStream) {
        // A retry that never reported its provider boundary cannot be paired
        // with a terminal from a previous attempt.
        uncountedBoundary = true
      }
      if (!timing.counted) {
        // A step that started/streamed but never produced a terminal token record
        // is an in-flight or interrupted step. Its known time cannot be paired
        // with a token count, so the complete denominator is not available.
        if (timing.startedAt !== null || timing.streamedAt !== null || timing.endedAt !== null) uncountedBoundary = true
        continue
      }
      counted += 1
      const start = timing.startedAt
      if (start === null) continue
      // `step.streamed` is the provider's response-body boundary and comes before
      // tool settlement. `step.ended` is the fallback for an older server that
      // did not send it, but it can include the time a tool took to settle.
      const streamedUsable = timing.streamedAt !== null &&
        timing.streamedAt > start &&
        (timing.endedAt === null || timing.streamedAt <= timing.endedAt)
      const end = streamedUsable ? timing.streamedAt : timing.endedAt
      if (end === null || end <= start) continue
      const providerMs = end - start
      providerTotal += providerMs
      const liveStart = timing.firstLiveOutputAt !== null &&
        timing.firstLiveOutputAt >= start &&
        timing.firstLiveOutputAt < end
        ? timing.firstLiveOutputAt
        : null
      if (liveStart !== null) {
        total += end - liveStart
        liveSteps += 1
      } else {
        // No live token was seen (an atomic reply, or an older event shape):
        // provider time is the only honest duration left.
        total += providerMs
      }
      timed += 1
      if (!streamedUsable) allStreamed = false
    }
    counted += turn.untimedSteps
    return {
      total,
      providerTotal,
      counted,
      timed,
      liveSteps,
      allStreamed,
      complete: counted > 0 && timed === counted && !uncountedBoundary && total > 0,
    }
  }

  function readUsageTokens(value) {
    const tokens = value?.tokens
    if (!isRecord(tokens)) return null
    const output = numberOrNull(tokens.output)
    const reasoning = numberOrNull(tokens.reasoning)
    if (output === null && reasoning === null) return null
    return { output: output ?? 0, reasoning: reasoning ?? 0 }
  }

  function spanStats(turn) {
    let total = 0
    let count = 0
    for (const span of turn.spans.values()) {
      let width = 0
      // Banked stretches count even when the live one has no width: a stream that
      // was interrupted and never resumed still streamed before the gap.
      if (Number.isFinite(span.total) && span.total > 0) width += span.total
      if (Number.isFinite(span.first) && Number.isFinite(span.last) && span.last > span.first) {
        width += span.last - span.first
      }
      if (width > 0) {
        total += width
        count += 1
      }
    }
    return { total, count }
  }

  function stepHasTokenRecord(turn) {
    for (const timing of turn.stepTimings.values()) {
      if (timing.counted && timing.hasTokenRecord) return true
    }
    return false
  }

  function tokenCounts(turn) {
    // A step can end without a token record (a failed step, an aborted stream).
    // Its known time cannot be paired with tokens from a message that never
    // reported them, and the host context is not tied to the timed step. Treat
    // that turn as unavailable rather than dividing one step's time into
    // another message's tokens.
    if (turn.stepCount > 0) {
      if (!stepHasTokenRecord(turn)) return { output: null, reasoning: null, source: "unavailable" }
      return { output: turn.stepOutputTokens, reasoning: turn.stepReasoningTokens, source: "step" }
    }
    if (turn.messageOutputTokens !== null) {
      return { output: turn.messageOutputTokens, reasoning: 0, source: "message" }
    }
    if (turn.usageBaseline !== null && turn.usageLatest !== null) {
      return {
        output: Math.max(0, turn.usageLatest.output - turn.usageBaseline.output),
        reasoning: Math.max(0, turn.usageLatest.reasoning - turn.usageBaseline.reasoning),
        source: "usage-delta",
      }
    }
    return { output: null, reasoning: null, source: "unavailable" }
  }

  // A subagent's events carry the child's session id, so the parent's totals
  // never saw the work it delegated. The link is asked of the server once per
  // session and remembered; a failure resolves to null, which leaves the child
  // counted on its own rather than guessing at a parent.
  async function resolveParent(ctx, sessionID) {
    // Every project spawns sessions of its own, and only a session that has
    // already been measured needs its parent asked for.
    if (sessionParents.has(sessionID)) return sessionParents.get(sessionID)
    if (typeof ctx?.session?.get !== "function") {
      sessionParents.set(sessionID, null)
      return null
    }
    const pending = parentLookups.get(sessionID)
    if (pending) return pending
    const lookup = (async () => {
      let parent = null
      try {
        const info = await withTimeout(Promise.resolve(ctx.session.get({ sessionID })), SESSION_LOOKUP_TIMEOUT_MS)
        const candidate = isRecord(info) ? info.parentID ?? info.parentId : null
        if (typeof candidate === "string" && candidate && candidate !== sessionID) parent = candidate
      } catch {
        // No session API, or it did not answer: the child keeps its own totals.
      }
      sessionParents.set(sessionID, parent)
      parentLookups.delete(sessionID)
      return parent
    })()
    parentLookups.set(sessionID, lookup)
    return lookup
  }

  // What the readout should show for a session. The window asks for the session
  // it is displaying, so this answers for exactly that session and no other: a
  // session with no totals gets nulls rather than a neighbour's numbers, which
  // is the mistake that made a fresh tab display someone else's turns.
  function totalsFor(sessionID) {
    const totals = typeof sessionID === "string" && sessionID ? sessionTotals.get(sessionID) : null
    return {
      sessionID: typeof sessionID === "string" && sessionID ? sessionID : null,
      totals: totals
        ? {
            turns: totals.turns,
            steps: totals.steps,
            outputTokens: totals.outputTokens,
            tokensPerSecond: totals.tokensPerSecond,
            recentRates: [...(totals.recentRates ?? [])],
            subagentSteps: totals.subagentSteps,
            updatedAt: totals.updatedAt,
          }
        : null,
    }
  }

  function updateSessionTotals(sessionID, record) {
    let totals = sessionTotals.get(sessionID)
    if (!totals) {
      totals = emptyTotals()
      sessionTotals.set(sessionID, totals)
    }
    totals.turns += 1
    totals.steps += Number.isFinite(record.stepCount) ? record.stepCount : 0
    for (const field of ["outputTokens", "reasoningTokens", "generatedTokens"]) {
      if (Number.isFinite(record[field]) && record[field] > 0) totals[field] += record[field]
    }
    if (Number.isFinite(record.activeStreamMs) && record.activeStreamMs > 0) {
      totals.activeStreamMs += record.activeStreamMs
    }
    // The rate is taken from this session's own turns only. Tokens a subagent
    // contributed are in `generatedTokens` above for the totals, but they have no
    // time of their own on this session, so they must not reach the denominator.
    // A response with no honest rate contributes no numerator either; counting
    // its tokens without its time would make the next average meaningless.
    const source = typeof record.rateSource === "string" ? record.rateSource : null
    const storedRate = positiveRateOrNull(record.tokensPerSecond)
    const rated = (numberOrNull(record.rateMetric) ?? 0) >= RATE_METRIC &&
      RATE_SOURCES.has(source) &&
      storedRate !== null &&
      Number.isFinite(record.generatedTokens) && record.generatedTokens > 0 &&
      Number.isFinite(record.activeStreamMs) && record.activeStreamMs > 0
    if (rated) {
      totals.ownGeneratedTokens += record.generatedTokens
      totals.ownActiveStreamMs += record.activeStreamMs
      totals.tokensPerSecond = totals.ownGeneratedTokens / (totals.ownActiveStreamMs / 1000)
      totals.rateSource = source
      pushRecentRate(totals, storedRate)
    }
    totals.revision += 1
    totals.rateMetric = RATE_METRIC
    totals.updatedAt = record.completedAt
    // Eviction is by least recently updated, not least recently created, so an
    // active long-running session is not dropped while an idle newer one stays.
    sessionTotals.delete(sessionID)
    sessionTotals.set(sessionID, totals)
    dropOldest(sessionTotals, MAX_SESSION_TOTALS)
    return { ...totals, recentRates: [...totals.recentRates] }
  }

  // Credit a parent session with work it delegated. A subagent runs as a child
  // session and streams at its own speed, so its steps and tokens are added to
  // the parent while its stream time is not: the parent's rate is
  // generatedTokens over activeStreamMs, and a subagent's tokens without its
  // seconds would print a speed the parent never ran at. The subagent's own rate
  // stays on its own session, where its own time is known. Delegated work is
  // counted in the parent's steps so "steps" means the work the session caused.
  function creditParentWithSubagent(parentID, record) {
    if (!parentID || parentID === record.sessionID) return
    let parent = sessionTotals.get(parentID)
    if (!parent) {
      parent = emptyTotals()
      sessionTotals.set(parentID, parent)
    }
    parent.steps += Number.isFinite(record.stepCount) ? record.stepCount : 0
    for (const field of ["outputTokens", "reasoningTokens", "generatedTokens"]) {
      if (Number.isFinite(record[field]) && record[field] > 0) parent[field] += record[field]
    }
    parent.subagentTurns += 1
    parent.subagentSteps += Number.isFinite(record.stepCount) ? record.stepCount : 0
    // activeStreamMs, tokensPerSecond and recentRates are deliberately untouched:
    // a delegated token has no delegated time on this session. The revision is
    // bumped so a serialized publish replaces the older on-disk snapshot — the two
    // rank equal on `turns` alone, since this parent may take no turn of its own.
    parent.revision += 1
    sessionTotals.delete(parentID)
    sessionTotals.set(parentID, parent)
    dropOldest(sessionTotals, MAX_SESSION_TOTALS)
  }

  // OpenCode runs setup once per project directory, so several instances of this
  // plugin share one totals file. Writing only what this instance knows would
  // erase the other projects' sessions from the file the readout reads, so the
  // on-disk sessions are merged in first and the newest snapshot per session
  // wins whole.
  async function publishSessionTotals() {
    // The read-merge-write is a lost-update race without the lock: every project
    // instance shares this one file and writes only the sessions it knows, so
    // two of them finishing a turn at once could each write over the other. The
    // same lock `persist` takes is taken here for the same reason.
    await withStorageLock(async () => {
      // `Object.create(null)`: a session id is server-generated, but a plain
      // object would let an id like `__proto__` rewire the map instead of
      // storing a session in it, and a null prototype costs nothing.
      const sessions = Object.create(null)
      for (const [sessionID, totals] of sessionTotals) sessions[sessionID] = totals
      let existing = null
      try {
        const record = JSON.parse(await readFile(SESSION_TOTALS_FILE, "utf8"))
        if (isRecord(record?.sessions)) existing = record.sessions
      } catch {
        existing = null
      }
      if (existing) {
        for (const [sessionID, snapshot] of Object.entries(existing)) {
          if (!Object.hasOwn(sessions, sessionID)) sessions[sessionID] = snapshot
          else sessions[sessionID] = newerSnapshot(sessions[sessionID], snapshot)
        }
      }
      await writeJsonAtomic(SESSION_TOTALS_FILE, {
        version: 1,
        sessions: prunePublishedSessions(sessions, MAX_PUBLISHED_SESSIONS),
        updatedAt: new Date().toISOString(),
      })
    })
  }

  function enqueueFinish(sessionID, ctx, completedAt, turn) {
    const previous = finishQueues.get(sessionID) ?? Promise.resolve()
    const next = previous
      .catch(() => {})
      .then(() => finishTurn(sessionID, ctx, completedAt, turn))
    finishQueues.set(sessionID, next.catch(() => {}))
    while (finishQueues.size > 100) finishQueues.delete(finishQueues.keys().next().value)
    return next
  }

  async function finishTurn(sessionID, ctx, completedAt, turn) {
    // Once a step has been observed, its timing and token record are the source
    // of truth. A session context lookup cannot be tied to that step, so it must
    // not supply the token count for a tokenless step.
    if (turn.stepTimings.size === 0 && turn.untimedSteps === 0 && typeof ctx?.session?.context === "function") {
      try {
        // An API call into the host, so it gets a deadline: a call that never
        // answers must not hold this session's finish queue forever.
        const context = await withTimeout(ctx.session.context({ sessionID }), SESSION_CONTEXT_TIMEOUT_MS)
        const outputTokens = context === undefined ? null : contextOutputTokens(context, turn.assistantMessageID)
        if (outputTokens !== null) turn.messageOutputTokens = outputTokens
      } catch {
        // Step tokens are the primary source; the context lookup is a fallback.
      }
    }
    await finish(sessionID, ctx, completedAt, turn)
  }

  function complete(sessionID, ctx, completedAt = now()) {
    const turn = active.get(sessionID)
    compactingSessions.delete(sessionID)
    ignoredSessions.delete(sessionID)
    executions.delete(sessionID)
    if (!turn || finishing.has(turn)) return Promise.resolve()
    finishing.add(turn)
    if (active.get(sessionID) === turn) active.delete(sessionID)
    // Close the turn immediately so late events cannot merge into it while queued.
    rememberTurn(turn)
    if (turn.compaction || turn.ignored) {
      finishing.delete(turn)
      return Promise.resolve()
    }
    return enqueueFinish(sessionID, ctx, completedAt, turn)
      .catch((error) => {
        warn(ctx, `could not finish measurement: ${String(error)}`)
      })
      .finally(() => {
        finishing.delete(turn)
      })
  }

  async function finish(sessionID, ctx, completedAt = now(), capturedTurn = null) {
    if (!options.enabled) return
    const turn = capturedTurn ?? active.get(sessionID)
    if (!turn) return
    if (active.get(sessionID) === turn) active.delete(sessionID)
    const producedSomething = turn.characterCount > 0 ||
      turn.stepCount > 0 ||
      turn.stepTimings.size > 0 ||
      turn.firstTokenAt !== null ||
      turn.firstTextAt !== null
    if (!producedSomething) {
      rememberTurn(turn)
      return
    }
    rememberTurn(turn)
    const responseIdentity = turn.assistantMessageID ?? turn.messageID ?? `@${turn.startedAt}`
    if (!(await claimResponse(`${sessionID}:${responseIdentity}`))) return

    const tokens = tokenCounts(turn)
    const generatedTokens = tokens.output === null ? null : tokens.output + (tokens.reasoning ?? 0)
    const spans = spanStats(turn)
    const measuredStreamMs = spans.count > 0 ? spans.total : null
    const stepTiming = stepTimingTotal(turn)
    const firstToLastMs = turn.firstTokenAt === null || turn.lastAnyAt === null
      ? null
      : turn.lastAnyAt - turn.firstTokenAt
    const totalMs = turn.lastAnyAt !== null ? turn.lastAnyAt - turn.startedAt : null
    // The step's own boundaries are the honest denominator. Deltas are delivery
    // events, not a clock: a provider that sends one final chunk (or a few
    // bursty ones) can produce a span of a few milliseconds for a reply that took
    // seconds. The step boundaries come from OpenCode itself and cover every
    // token the step reported, so they are preferred whenever every counted step
    // has one.
    //
    // Only a complete set of step boundaries is a denominator. A wall-clock
    // fallback looks tempting for a one-piece reply, but when the plugin joined
    // mid-turn that "wall time" is measured from the first delta it happened to
    // see — the exact 6 ms span this release exists to remove. No step timing
    // means no rate, not an invented one.
    let activeStreamMs = null
    let rateSource = "unavailable"
    if (stepTiming.complete) {
      activeStreamMs = stepTiming.total
      rateSource = stepTiming.liveSteps === stepTiming.counted
        ? "step-stream"
        : stepTiming.allStreamed
          ? "step-provider"
          : "step-ended"
    }
    if (generatedTokens === null) {
      // A denominator without a token count is not a rate, and must not be
      // published as one.
      activeStreamMs = null
      rateSource = "unavailable"
    }
    const streamSeconds = activeStreamMs !== null && activeStreamMs > 0 ? activeStreamMs / 1000 : null
    const totalSeconds = totalMs !== null && totalMs > 0 ? totalMs / 1000 : null
    const record = {
      id: `${PLUGIN_ID}-${now()}-${randomUUID().slice(0, 8)}`,
      kind: "response",
      sessionID: turn.sessionID,
      currentSessionID: currentSession.known ? currentSession.id : null,
      currentSessionKnown: currentSession.known,
      messageID: turn.assistantMessageID ?? turn.messageID,
      model: turn.model,
      agent: turn.agent,
      startSource: turn.startSource,
      inferredStart: turn.startSource === "delta",
      firstTokenMs: turn.firstTokenAt === null ? null : turn.firstTokenAt - turn.startedAt,
      firstTextMs: turn.firstTextAt === null ? null : turn.firstTextAt - turn.startedAt,
      firstCharMs: turn.firstCharAt === null ? null : turn.firstCharAt - turn.startedAt,
      firstToLastMs,
      totalMs,
      activeStreamMs,
      streamSpanMs: measuredStreamMs,
      stepTimingMs: stepTiming.providerTotal,
      streamTimingMs: stepTiming.total,
      stepTimingCount: stepTiming.timed,
      stepLiveCount: stepTiming.liveSteps,
      stepTimingComplete: stepTiming.complete,
      rateMetric: RATE_METRIC,
      characterCount: turn.characterCount,
      reasoningCharacterCount: turn.reasoningCharacterCount,
      outputTokens: tokens.output,
      reasoningTokens: tokens.output === null ? null : tokens.reasoning,
      generatedTokens,
      outputTokenSource: tokens.source,
      deltaCount: turn.deltaCount,
      reasoningDeltaCount: turn.reasoningDeltaCount,
      toolArgCharacters: turn.toolArgCharacters,
      toolArgDeltaCount: turn.toolArgDeltaCount,
      stepCount: turn.stepCount,
      agents: Object.fromEntries(turn.agentStats),
      rateSource,
      unknownEventTypes: summarizeUnknownEvents(),
      observedCharactersPerSecond: streamSeconds !== null
        ? (turn.characterCount + turn.toolArgCharacters) / streamSeconds
        : firstToLastMs !== null && firstToLastMs > 0
          ? (turn.characterCount + turn.toolArgCharacters) / (firstToLastMs / 1000)
          : null,
      tokensPerSecond: generatedTokens === null || streamSeconds === null
        ? null
        : generatedTokens / streamSeconds,
      endToEndTokensPerSecond: generatedTokens === null || totalSeconds === null
        ? null
        : generatedTokens / totalSeconds,
      completedAt: new Date(completedAt).toISOString(),
    }
    record.sessionTotals = updateSessionTotals(sessionID, record)
    // Work this session delegated is credited to whoever asked for it, so a
    // parent session's steps are the work it caused and not only the replies it
    // typed. Skipped when the session is a root one.
    const parentID = await resolveParent(ctx, sessionID)
    if (parentID) {
      record.parentSessionID = parentID
      creditParentWithSubagent(parentID, record)
    }
    await persist(record)
    log(
      ctx,
      `session=${record.sessionID} start=${record.startSource} first_token=${formatMs(record.firstTokenMs)} ` +
        `first_to_last=${formatMs(record.firstToLastMs)} total=${formatMs(record.totalMs)} ` +
        `stream=${formatMs(record.activeStreamMs)} (${record.rateSource}) chars=${record.characterCount} deltas=${record.deltaCount} ` +
        `tokens=${record.outputTokens ?? "n/a"}+${record.reasoningTokens ?? "n/a"} (${record.outputTokenSource}) ` +
        `session_turns=${record.sessionTotals.turns} session_tps=${record.sessionTotals.tokensPerSecond?.toFixed?.(1) ?? "n/a"}` +
        (unknownEventTotal > 0 ? ` unknown_events=${unknownEventTotal} [${record.unknownEventTypes}]` : ""),
    )
    if (options.popup) {
      // Written after the credit above, so the parent this record delegated to is
      // in the file the readout reads and not only in memory until the next turn.
      // The readout reads the totals from memory, so this file is mostly for the
      // author's own post-mortem — and it is written once per finished turn, not
      // once per event.
      void publishSessionTotals().catch((error) => {
        warn(ctx, `could not publish session totals: ${String(error)}`)
      })
    }
  }

  function handle(event, ctx) {
    if (!options.enabled) return
    const eventID = isRecord(event) && typeof event.id === "string" ? event.id : null
    if (eventID) {
      if (seenEventIDs.has(eventID)) return
      seenEventIDs.add(eventID)
      while (seenEventIDs.size > 2000) seenEventIDs.delete(seenEventIDs.values().next().value)
    }
    const receivedAt = eventTimestamp(event)
    const { type, value } = normalizeEvent(event)
    if (!type || !isRecord(value)) return
    if (!HANDLED_TYPES.has(type) && !isIgnoredEventType(type)) {
      noteUnknownType(ctx, type)
      return
    }
    const sessionID = readSessionID(value)
    if (!sessionID) return

    if (type === "session.viewed") {
      setCurrentSessionId(sessionID)
      return
    }
    if (type === "session.inbox.enqueued") {
      const inboxID = value.inboxID
      const itemType = value.item?.type
      rememberInboxType(inboxID, itemType)
      if (itemType === "synthetic" || itemType === "move") {
        ignoreMessageID(inboxID)
        return
      }
      if (itemType === "compaction") {
        compactingSessions.add(sessionID)
        return
      }
      if (itemType === "user") {
        setCurrentSessionId(sessionID)
        // A synthetic or move item used to mute the session until some execution
        // completed, which swallowed the next real prompt. A new user prompt is
        // the point at which measuring starts again.
        ignoredSessions.delete(sessionID)
        begin(sessionID, inboxID, receivedAt, "enqueue")
        return
      }
      return
    }
    if (type === "session.inbox.delivered") {
      const itemType = value.inboxID ? inboxTypes.get(value.inboxID) : undefined
      if (value.inboxID) inboxTypes.delete(value.inboxID)
      if (itemType === "compaction") {
        compactingSessions.add(sessionID)
      } else if (itemType === "synthetic" || itemType === "move") {
        ignoredSessions.add(sessionID)
        const turn = active.get(sessionID)
        if (turn && !turn.hasEvidence) {
          active.delete(sessionID)
        } else if (turn) {
          turn.ignored = true
        }
      }
      return
    }
    if (type === "session.compaction.started") {
      compactingSessions.add(sessionID)
      const turn = active.get(sessionID)
      if (turn) turn.compaction = true
      return
    }
    if (type === "session.compaction.ended" || type === "session.compaction.failed") {
      // A compaction that ends without an execution completing used to keep the
      // session muted forever (the flag was only cleared by complete()), and the
      // next response was lost silently: measured 0 records after a failed
      // compaction. If an execution is still open, stay muted until it completes.
      if (!executions.has(sessionID)) compactingSessions.delete(sessionID)
      return
    }
    if (type === "session.synthetic" || type === "session.usage.recorded") return
    if (type === "session.execution.started") {
      // Two executions producing at once in one session means parallel work or
      // a subagent, not one turn. Merging them reported a single turn that never
      // happened and mixed one agent's tokens into another's total, so the first
      // is closed and the second starts clean. complete() is called first
      // because it clears the session's own bookkeeping, including the
      // executions entry added below.
      const open = active.get(sessionID)
      if (open && open.hasEvidence) void complete(sessionID, ctx, receivedAt)
      executions.add(sessionID)
      while (executions.size > 200) executions.delete(executions.values().next().value)
      const turn = begin(sessionID, undefined, receivedAt, "execution")
      if (turn && turn.startSource === "enqueue" && !turn.hasEvidence) {
        turn.startedAt = receivedAt
        turn.startSource = "execution"
      }
      return
    }
    if (
      type === "session.execution.succeeded" ||
      type === "session.execution.failed" ||
      type === "session.execution.interrupted"
    ) {
      void complete(sessionID, ctx, receivedAt)
      return
    }
    if (type === "session.retry.scheduled") {
      // A retry can be announced before the next step.started, and some
      // providers do not emit step.failed for it. Treat it as the signal that a
      // new attempt may begin; a stray duplicate start after success still will
      // not reset a completed step.
      const turn = active.get(sessionID)
      if (!turn) return
      noteAssistantMessage(turn, value.assistantMessageID)
      noteRetryScheduled(turn, value.assistantMessageID)
      return
    }
    if (type === "session.step.started") {
      if (compactingSessions.has(sessionID)) return
      const rawStartedAt = numberOrNull(value.started)
      // `Number(null)` is 0; a malformed timestamp must not become epoch zero.
      const stepStartedAt = rawStartedAt !== null && rawStartedAt > 0 ? rawStartedAt : null
      const turn = ensureTurn(sessionID, value.assistantMessageID, stepStartedAt ?? receivedAt, "step")
      if (!turn) return
      noteAssistantMessage(turn, value.assistantMessageID)
      noteStepStarted(turn, value.assistantMessageID, stepStartedAt)
      setMetadata(turn, { model: value.model, agent: value.agent })
      if (!turn.hasEvidence && turn.startSource !== "execution" && stepStartedAt !== null) {
        turn.startedAt = Math.max(turn.startedAt, stepStartedAt)
        turn.startSource = "step"
      }
      return
    }
    if (type === "session.step.streamed") {
      const turn = ensureTurn(sessionID, value.assistantMessageID, receivedAt, "step")
      if (!turn) return
      noteAssistantMessage(turn, value.assistantMessageID)
      noteStepStreamed(turn, value.assistantMessageID, receivedAt)
      return
    }
    if (type === "session.step.ended" || type === "session.step.failed") {
      const turn = ensureTurn(sessionID, value.assistantMessageID, receivedAt, "step")
      if (!turn) return
      noteAssistantMessage(turn, value.assistantMessageID)
      setMetadata(turn, { model: value.model, agent: value.agent })
      noteStepEnded(turn, value.assistantMessageID, receivedAt, type === "session.step.failed")
      addStepTokens(turn, value.tokens, value.assistantMessageID, receivedAt)
      return
    }
    if (type === "session.text.started") {
      if (compactingSessions.has(sessionID)) return
      const turn = ensureTurn(sessionID, value.assistantMessageID, receivedAt, "text")
      if (!turn) return
      noteAssistantMessage(turn, value.assistantMessageID)
      return
    }
    if (type === "session.text.delta") {
      if (compactingSessions.has(sessionID)) return
      const turn = ensureTurn(sessionID, value.assistantMessageID, receivedAt, "delta")
      if (!turn) return
      noteAssistantMessage(turn, value.assistantMessageID)
      consumeTextDelta(turn, value, receivedAt)
      return
    }
    if (type === "session.text.ended") {
      if (compactingSessions.has(sessionID)) return
      if (typeof value.text !== "string") return
      const turn = ensureTurn(sessionID, value.assistantMessageID, receivedAt, "text")
      if (!turn) return
      noteAssistantMessage(turn, value.assistantMessageID)
      appendSnapshot(turn, snapshotKey(value), value.text, receivedAt, value.assistantMessageID)
      return
    }
    if (type === "session.reasoning.started" || type === "session.reasoning.ended") {
      if (compactingSessions.has(sessionID)) return
      const turn = ensureTurn(sessionID, value.assistantMessageID, receivedAt, "reasoning")
      if (!turn) return
      noteAssistantMessage(turn, value.assistantMessageID)
      if (type === "session.reasoning.ended") updateSpan(turn, value.assistantMessageID, receivedAt)
      return
    }
    if (type === "session.reasoning.delta") {
      if (compactingSessions.has(sessionID)) return
      const turn = ensureTurn(sessionID, value.assistantMessageID, receivedAt, "delta")
      if (!turn) return
      noteAssistantMessage(turn, value.assistantMessageID)
      consumeReasoningDelta(turn, value, receivedAt)
      return
    }
    if (
      type === "session.tool.input.started" ||
      type === "session.tool.input.delta" ||
      type === "session.tool.input.ended"
    ) {
      if (compactingSessions.has(sessionID)) return
      const turn = ensureTurn(sessionID, value.assistantMessageID, receivedAt, "tool-input")
      if (!turn) return
      noteAssistantMessage(turn, value.assistantMessageID)
      consumeToolInput(turn, value, receivedAt)
      return
    }
    if (type === "session.usage.updated") {
      const turn = active.get(sessionID)
      const usage = readUsageTokens(value)
      if (turn && usage) {
        if (turn.usageBaseline === null && turn.firstTokenAt === null && turn.stepCount === 0) {
          turn.usageBaseline = usage
        } else {
          turn.usageLatest = usage
        }
      }
      return
    }
  }

  return {
    options,
    setStorage(value) {
      storage = value
    },
    load,
    log,
    warn,
    begin,
    handle,
    setCurrentSessionId,
    totalsFor,
    unknownEventTypes: summarizeUnknownEvents,
  }
}

// Exported for the plugin's own test suite and the OpenCode compatibility
// check; OpenCode only uses the default export. Only what a test or that check
// actually reaches is listed here: an export nothing reads is a second copy of
// the truth, and it goes stale silently. The ignored sets are read by
// scripts/compat.mjs, which compares every name below against the event schema
// of a new OpenCode release.
export const vitalsInternals = {
  RESPONSE_MARKER_TTL_MS,
  HANDLED_TYPES,
  IGNORED_TYPES,
  IGNORED_PREFIXES,
  SESSION_TOTALS_FILE,
  STATUS_DIR,
  withStorageLock,
  readOwnVersion,
  notePluginVersion,
  claimResponse,
  pruneResponseMarkers,
  snapshotRank,
  newerSnapshot,
  dropOldest,
  prunePublishedSessions,
  MAX_SESSION_TOTALS,
  normalizeOptions,
}

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    const project = projectKeyFor(ctx.location)
    const runtime = runtimeFor(ctx.location?.directory, project)
    runtime.controller?.abort()
    if (runtime.companionTimer) clearInterval(runtime.companionTimer)
    // A reload of the same location reaches here with the previous instance still
    // holding its marker timer and its entry in the readout pool, because its own
    // cleanup is not called when OpenCode runs setup again. Both are released
    // here; the shared server is left alone, because other projects may use it.
    if (runtime.markerTimer) clearInterval(runtime.markerTimer)
    runtime.markerTimer = null
    if (runtime.reviveTimer) clearInterval(runtime.reviveTimer)
    runtime.reviveTimer = null
    if (runtime.state) readoutStates.delete(runtime.state)
    runtime.state = null
    const controller = new AbortController()
    runtime.controller = controller
    const state = createState(ctx.options, { project })
    let companionTimer = null
    let reviveTimer = null
    let markerTimer = null
    // The update check, deliberately late and deliberately cancellable. Late,
    // because a launch that stalls behind a package manager is a launch that
    // looks broken; cancellable, because a plugin that unloaded must not leave a
    // timer behind holding a reference to a state it no longer answers for.
    let updateTimer = null
    const later = (work) => {
      updateTimer = setTimeout(() => {
        updateTimer = null
        void work()
      }, START_DELAY_MS)
      // Unref'd so a plugin that has nothing else to do does not keep the
      // process alive for fifteen seconds waiting to check npm.
      updateTimer.unref?.()
    }
    const cleanup = () => {
      controller.abort()
      if (companionTimer && runtime.companionTimer === companionTimer) {
        clearInterval(companionTimer)
        runtime.companionTimer = null
      }
      if (reviveTimer) clearInterval(reviveTimer)
      if (runtime.reviveTimer === reviveTimer) runtime.reviveTimer = null
      if (markerTimer) clearInterval(markerTimer)
      if (runtime.markerTimer === markerTimer) runtime.markerTimer = null
      if (updateTimer) clearTimeout(updateTimer)
      // A reloaded instance must not keep answering for a session it no longer
      // measures, so it leaves the pool first — and the shared server is closed
      // only when it was the last instance still using it. Closing it for every
      // cleanup took the readout away from every other open project, and nothing
      // started it again until that project reloaded.
      readoutStates.delete(state)
      if (runtime.state === state) runtime.state = null
      if (readoutServer && readoutStates.size === 0) {
        // The listening socket, closed with the plugin that opened it. unref()
        // stops it holding the event loop open, which is a different thing: the
        // socket still held the port, so a reloaded plugin found 8971 taken by the
        // instance that was unloading, was refused the bind, and left with no
        // server at all — a readout that silently stops, on every reload, forever.
        // close() releases the port at once; the second call drops the keep-alive
        // connections the readout's own polling holds open.
        readoutServer.close(() => {})
        readoutServer.closeAllConnections?.()
        readoutServer = null
      }
      if (runtime.controller === controller) runtime.controller = null
    }
    // With the readout on, this process serves the numbers the app's own window
    // asks for, and keeps the copy of the app's renderer in step with the app.
    // Both are best-effort: if either fails the measurement is unaffected, so a
    // failure is reported once and then left alone.
    let initialSync = null
    if (state.options.popup) {
      try {
        readoutStates.add(state)
        runtime.state = state
        initialSync = startReadout(state)
        companionTimer = setInterval(() => {
          const synced = syncReadout()
          if (!synced.ok) {
            state.warn(ctx, `readout: ${synced.reason}`)
          }
          // Whatever the copy did, the entry has to agree with it. This is the
          // backstop for the case nobody can enumerate: anything that empties the
          // directory behind our back leaves an entry pointing at a server with
          // nothing to serve, and the next tick is the next chance to notice.
          void (async () => {
            try {
              await ensureReadoutEntry(state, ctx, synced)
            } catch (error) {
              state.warn(ctx, `readout launcher entry: ${String(error)}`)
            }
          })()
          // The copy is refreshed when OpenCode updates itself, but the open
          // window is still running the page it loaded before that — the old
          // app's code against the new service, with nothing on screen to say
          // so. Only a reload takes the new copy, only the user can reload, and
          // `changed` is true once per update rather than once per poll, so this
          // is said exactly when it is true.
          if (synced.changed) {
            state.warn(ctx, "OpenCode updated itself: reload the window (Ctrl+R) for the readout to match it")
          }
        }, READOUT_SYNC_INTERVAL_MS)
        companionTimer.unref?.()
        runtime.companionTimer = companionTimer
        // Kept apart from the sync on purpose: a liveness check is cheap and the
        // failure it repairs is not one to wait ten minutes for. It does nothing
        // while this process is serving.
        reviveTimer = setInterval(() => { void reviveReadout(state, ctx) }, READOUT_REVIVE_INTERVAL_MS)
        reviveTimer.unref?.()
        runtime.reviveTimer = reviveTimer
      } catch (error) {
        state.warn(ctx, `readout unavailable; measurement continues: ${String(error)}`)
      }
    }
    state.setStorage(ctx.storage)
    await state.load()
    // Markers used to be pruned only when a new response arrived, so a dormant
    // plugin — which is exactly what the long-lived service becomes once the app
    // is closed — kept every marker forever. The timer makes cleanup independent
    // of activity.
    markerTimer = setInterval(() => void pruneResponseMarkers(), MARKER_PRUNE_INTERVAL_MS)
    markerTimer.unref?.()
    runtime.markerTimer = markerTimer
    const version = await notePluginVersion()
    // The version line is rare and it is how a person finds out whether the
    // copy they are reading about is the copy that is running, so it is printed
    // whether or not per-turn logging is on.
    if (version.changed) state.warn(ctx, `updated ${version.previous ?? "none"} -> ${version.version}`)
    // The readout's own launcher entry is written here rather than only by the
    // installer, because the supported way to install this plugin is
    // `opencode plugin add`, which runs none of our code: the package is fetched
    // by OpenCode in the background and the first thing to execute is this file.
    // A plugin that only set itself up when its own installer ran would be a
    // plugin with no readout, which is the state this is here to prevent.
    //
    // It is written only when there is something to serve, and it is taken away
    // when there is not. That condition is the whole point. The entry is what
    // hands the entire application over to this server, so an entry pointing at a
    // server that cannot answer is not a missing readout — it is a window that
    // will not open, and the plugin's first rule is that it never breaks
    // OpenCode. Both halves are here because either alone leaves a window: write
    // only if serving, and the failure is a stale entry left from a previous
    // good state; remove only if not serving, and the failure is that the setup
    // never happened.
    if (state.options.popup) {
      void (async () => {
        try {
          await ensureReadoutEntry(state, ctx, initialSync)
        } catch (error) {
          state.warn(null, `readout launcher entry: ${String(error)}`)
        }
      })()
    } else {
      // popup:false means serve nothing to the app, so nothing may point at the
      // readout either. An entry a previous configuration left behind is removed,
      // so a disabled readout cannot stop OpenCode from opening.
      try { removeDesktopEntry() } catch {}
    }
    void later(() => updateIfNeeded({ onReport: (message) => state.warn(null, message) }))

    if (!ctx.event?.subscribe) {
      state.warn(ctx, "event subscription unavailable; measurement is disabled")
      return cleanup
    }

    void (async () => {
      let malformed = 0
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          // One hostile event must not end the subscription for the rest of the
          // process: a throw in here used to stop every later measurement.
          try {
            state.handle(event, ctx)
          } catch (error) {
            malformed += 1
            // A hostile event must be visible when it happens: the subscription
            // survives it, so nothing else would ever mention it.
            if (malformed <= 5) state.warn(ctx, `ignored a malformed event: ${String(error)}`)
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) state.warn(ctx, `event subscription stopped: ${String(error)}`)
      }
    })()

    if (typeof ctx.session?.hook === "function") {
      try {
        await ctx.session.hook("prompt", (event) => {
          const sessionID = event?.sessionID ?? event?.prompt?.sessionID
          const messageID = event?.messageID ?? event?.prompt?.messageID
          state.setCurrentSessionId(sessionID)
          state.begin(sessionID, messageID, now(), "hook")
        })
      } catch (error) {
        state.warn(ctx, `prompt hook unavailable; relying on session events: ${String(error)}`)
      }
    }

    return cleanup
  },
}
