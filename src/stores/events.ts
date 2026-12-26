import { create } from "zustand"
import { useConnections } from "./connections"
import { useTailscale } from "./tailscale"
import { useSessions, abortedSessions, scheduleRefreshMessages, compactionIDsOf, invalidateSessionPool } from "./sessions"
import { mergePaged } from "../lib/message-diff-merge"
import { send as notify } from "../lib/notifications"
import { sanitizeBody } from "../lib/notify-format"
import { statusFromPart } from "../lib/status-labels"
import { recordSuccessfulSession } from "../lib/store-review"
import { isAuthError } from "../lib/api-error"
import { errorText, isAbortedError } from "../lib/error-text"
import { isSessionActuallyIdle, sessionLooksBusy } from "../lib/session-status-reconcile"
import { planActivityInference } from "../lib/session-active"
import i18n from "../lib/i18n/config"
import * as Network from "expo-network"
import { mergePendingPermissions, pendingPermissionsSame, normalizePendingPermission, normalizePermissionEvent, type PendingPermission } from "../lib/permissions"
import { pendingQuestionsSame, type PendingQuestion } from "../lib/questions"
import {
  createOversizeResync,
  SSE_LIVENESS_EVENT_TYPE,
  SSE_OVERSIZE_DROPPED_EVENT_TYPE,
  streamNeedsReconnect,
} from "../lib/sse"
import type { Client, Part, Session, Message } from "../lib/sdk"

// Session status from the server
type SessionStatus = { type: "idle" } | { type: "busy" } | { type: "retry"; attempt: number; message: string }

// Transport liveness, distinct from "a connection is selected" (#186).
// `connected` flips only when a byte actually arrives on the stream; the
// finer distinction lives here so the UI can't show green over a stream that
// never delivered anything.
export type TransportState =
  /** No attempt in flight and nothing live. */
  | "idle"
  /** Attempting; nothing received yet. NOT the same as connected. */
  | "connecting"
  /** At least one event received on this attempt. */
  | "live"

interface EventsState {
  connected: boolean
  transport: TransportState
  // Set when the last connection attempt failed with 401/403 — the server
  // rejected our credentials, not a transient network issue. The reconnect
  // loop stops retrying in this case (see connect()) since hammering a
  // fixed-credential auth failure forever just drains the battery with no
  // path to recovery (issue #76). Cleared on the next connect() attempt,
  // e.g. after the user fixes their credentials on the connection edit screen.
  authError: boolean
  reconnectAttempts: number
  lastDisconnectAt: number | null
  // Last SSE disconnect reason as a short display string (issue #214 AF-4):
  // shown as the second line of the reconnect banner so the user sees *why*
  // the stream dropped, not just the attempt count. Set when a reconnect is
  // scheduled, cleared once the stream proves live again.
  lastDisconnectReason: string | null
  sessionStatus: Record<string, SessionStatus>
  statusText: Record<string, string>
  // "Possibly running" guesses computed from server data (v2 time.idle hints
  // / v1 message-tail probes). Written on cold start (loadSessions) AND after
  // each SSE reconnect (reconcileActiveSessions) — the stream never replays
  // the busy event of a run that started before the app opened or while the
  // connection was down, so this is the only marker those sessions get until
  // their next real status event, which retires the guess (see the
  // session.status case).
  inferredActive: Record<string, boolean>
  // Last error message per session id, set on session.error for ANY session
  // (unlike the viewed-session-only banner) so the subagent surface (#187)
  // can show a Failed row for a child the user never opened. Cleared when
  // the session next goes busy. Kept separate from erroredSessions, which
  // drives notification/review logic and stays untouched.
  sessionErrors: Record<string, string>
  // Permissions & questions (pending per session)
  permissions: Record<string, PendingPermission[]>
  questions: Record<
    string,
    Array<{
      id: string
      sessionID: string
      questions: Array<{
        question: string
        header: string
        options: Array<{ label: string; description: string }>
        multiple?: boolean
        custom?: boolean
      }>
      tool?: { messageID: string; callID: string }
    }>
  >

  connect: () => void
  disconnect: () => void
  // Replace the inference map wholesale. Computed by loadSessions (cold
  // start) and reconcileActiveSessions (post-reconnect); entries are
  // filtered against sessionStatus so busy/retry events that landed while
  // the caller was computing always win.
  setInferredActive: (map: Record<string, boolean>) => void
  // Force an immediate reconnect + full resync, bypassing the backoff loop.
  // Network-restore entry point; reconnectNow() stays deduped and only
  // redials when the stream is stale (see streamNeedsReconnect).
  reconnectNow: () => void
  // Foreground entry point (single AppState listener): reconnect + resync
  // when the stream went stale in the background, otherwise just reconcile
  // pending prompts. Keeping this separate from app/_layout's listener and
  // the old module-level AppState listener avoids a duplicate dirty run of
  // the all-pending reconcile on every return to the app.
  foregroundResume: () => void
}

let controller: AbortController | null = null
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
// True while a connect() attempt's stream loop is running. reconnectNow()
// (the single resume entry point) no-ops while this is set, so a foreground
// event racing a network-restore event cannot open a second stream. Guarded
// by attemptToken: connect() bumps the token, and a stale loop's finally only
// clears the flag when its token is still current — otherwise aborting an old
// attempt would clear the flag out from under the new one.
let attemptInFlight = false
let attemptToken = 0
// Wall-clock time a byte last arrived on the current attempt (any yielded
// event — liveness-only included). Lets reconnectNow() tell a stale-live
// half-open stream from a fresh one (Finding 3).
let lastByteAt: number | null = null
// When the current attempt started dialling. Lets reconnectNow() rescue an
// attempt parked in a hung dial beyond the dial bound (Finding 2).
let attemptStartedAt: number | null = null
// Last dead-forward self-heal request (see scheduleReconnect). Throttles
// client rebuilds so a prolonged outage (server down, not a dead forward)
// can't churn them on the retry cadence.
let lastForwardHealAt = 0
// Last stale-transport re-probe request (see scheduleReconnect). A server
// upgraded across the v1/v2 boundary leaves a wrong recorded `api` behind, so
// every request hits the wrong route set and the stream never goes live.
// Re-probing re-detects the transport and republishes the client.
let lastReprobeAt = 0

// Sessions that emitted session.error since they last went busy. SessionStatus
// has no error variant — an errored session still ends with a busy -> idle
// transition — so without this mark an errored run would count as a success
// toward the once-ever store review prompt.
const erroredSessions = new Set<string>()

// Incremented on disconnect() so an inference request that resolves after a
// connection switch can't write stale guesses into the new connection's
// state (setInferredActive itself is unconditional).
let inferenceEpoch = 0

const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 15000] as const
const PROLONGED_DISCONNECT_MS = 30_000
// Message-tail probes per inference pass — one bounded request per candidate.
const PROBE_LIMIT = 10
// Activity-inference probes are a background nicety (they only mark
// possibly-running rows the SSE never spoke for); they must not compete with
// the first conversation load or the list paint. Bounded concurrency keeps
// the burst off the server/network, and the short deferral pushes it out of
// the first-paint window entirely.
const INFER_PROBE_CONCURRENCY = 2
const INFER_PROBE_DEFER_MS = 300

// Short display form of an SSE disconnect reason for the reconnect banner
// (issue #214 AF-4). Errors stringify as "Error: <message>" — drop the
// redundant prefix so the banner reads like the design's example
// ("SSE stream closed (code 1006)"), and cap the length so a verbose
// transport error can't blow out the banner.
function disconnectReasonText(reason: unknown): string {
  return String(reason).replace(/^Error:\s*/, "").slice(0, 200)
}

// Re-fetch pending permissions and questions from the server for a session.
// Called when entering a session to recover from missed SSE events or failed
// optimistic removals.
export async function refreshPending(client: Client, sessionID: string) {
  try {
    // v2 permission/form lists are session-scoped — pass the session so
    // pending prompts are found regardless of the server's active location.
    const [perms, questions] = await Promise.all([client.permission.list(sessionID), client.question.list(sessionID)])
    const sessionPerms = (perms || []).map(normalizePendingPermission).filter((p): p is PendingPermission => !!p && p.sessionID === sessionID)
    const sessionQuestions = (questions || []).filter((q: Record<string, unknown>) => q.sessionID === sessionID)
    useEvents.setState((state) => {
      // Reference-stable reconcile: a foreground resume (or re-entering the
      // session) usually finds the SAME pending prompts the store already
      // holds. Replacing the arrays unconditionally gave every subscriber a
      // new reference each time and re-rendered both the chat screen and the
      // mounted-but-hidden sessions list. When content matches, keep the old
      // references — and when nothing at all changed, return the SAME state
      // object so zustand skips notifying subscribers entirely.
      const prevPerms = state.permissions[sessionID] || []
      const nextPerms = mergePendingPermissions([], sessionPerms)
      const prevQuestions = state.questions[sessionID] || []
      const permsSame = pendingPermissionsSame(prevPerms, nextPerms)
      const questionsSame = pendingQuestionsSame(prevQuestions, sessionQuestions as PendingQuestion[])
      if (permsSame && questionsSame) return state
      return {
        permissions: { ...state.permissions, [sessionID]: permsSame ? prevPerms : nextPerms },
        questions: { ...state.questions, [sessionID]: questionsSame ? prevQuestions : sessionQuestions },
      }
    })
  } catch (err) {
    console.warn("[Events] Failed to refresh pending:", err)
  }
}

// Single-flight for refreshAllPending: the oversize resync, the SSE
// reconnect path, and AppState activation can all request a reconcile
// in the same tick, and each run fans out per-client list fetches.
// Concurrent runs multiply identical fetches and contend with the
// resync body parse on the JS thread (hp4: ten concurrent reconcile
// timeouts during the resync stream). Calls during a flight set the
// dirty flag and share one trailing re-run, mirroring
// createOversizeResync's coalescing.
interface PendingScope {
  client: Client
  sessionID: string
}

let pendingRefreshFlight: Promise<void> | null = null
let pendingRefreshDirty = false
// Scoped refreshes requested before the next run, keyed by session so two
// concurrent resumes cannot overwrite each other. A trailing run triggered
// by an unscoped call inherits the run's scopes and refetches them, because
// the trailing wholesale global commit would otherwise wipe the scoped
// result for a session the location-global endpoint doesn't report.
const pendingScopes = new Map<string, PendingScope>()

function refreshAllPending(scope?: PendingScope): Promise<void> {
  if (scope) pendingScopes.set(scope.sessionID, scope)
  if (pendingRefreshFlight) {
    pendingRefreshDirty = true
    return pendingRefreshFlight
  }
  pendingRefreshFlight = (async () => {
    try {
      do {
        pendingRefreshDirty = false
        const runScopes = new Map(pendingScopes)
        pendingScopes.clear()
        await refreshAllPendingOnce([...runScopes.values()])
        if (pendingRefreshDirty || pendingScopes.size > 0) {
          for (const [sessionID, scope] of runScopes) {
            if (!pendingScopes.has(sessionID)) pendingScopes.set(sessionID, scope)
          }
        }
      } while (pendingRefreshDirty || pendingScopes.size > 0)
    } finally {
      pendingRefreshFlight = null
    }
  })()
  return pendingRefreshFlight
}

async function refreshAllPendingOnce(scopes: PendingScope[]) {
  const connectionState = useConnections.getState()
  // Dedupe by directory, not client identity: clientForDirectory mints
  // a fresh client per call, so an identity Set holds one client per
  // session and fans out duplicate list fetches for the same directory
  // (hp4: ~10 clients for one mock directory). One client per distinct
  // directory preserves the wholesale-replace semantics exactly.
  const clientsByDirectory = new Map<string, Client>()
  if (connectionState.client) {
    clientsByDirectory.set(connectionState.activeConnection?.directory ?? "", connectionState.client)
  }
  for (const session of useSessions.getState().sessions) {
    if (!session.directory || clientsByDirectory.has(session.directory)) continue
    const client = connectionState.clientForDirectory(session.directory)
    if (client) clientsByDirectory.set(session.directory, client)
  }
  const clients = [...clientsByDirectory.values()]
  // Server truth replaces per-session pending lists wholesale (#331 §5):
  // collect every client's lists first, then set — sessions absent from
  // all responses are cleared, so a dropped oversize permission/question
  // event cannot leave a stale prompt behind.
  const permissions = new Map<string, PendingPermission[]>()
  const questions = new Map<string, unknown[]>()
  // The foreground resume also refreshes the current session through the
  // session-scoped endpoint (v2 permission/form lists can be location
  // independent); collect it in the same flight and apply it last so it
  // wins for that session, instead of firing duplicate list requests and
  // racing two setState commits.
  const scopedResults = new Map<string, { permissions: PendingPermission[]; questions: unknown[] }>()
  await Promise.all([
    ...[...clients].map(async (client) => {
      try {
        const [pending, pendingQuestions] = await Promise.all([client.permission.list(), client.question.list()])
        for (const value of pending || []) {
          const normalized = normalizePendingPermission(value)
          if (normalized) permissions.set(normalized.sessionID, [...(permissions.get(normalized.sessionID) || []), normalized])
        }
        for (const value of pendingQuestions || []) {
          const sessionID = (value as { sessionID?: string })?.sessionID
          if (sessionID) questions.set(sessionID, [...(questions.get(sessionID) || []), value])
        }
      } catch (err) {
        console.warn("[Events] Failed to reconcile pending permissions:", err)
      }
    }),
    ...scopes.map((scope) =>
      (async () => {
        try {
          const [pending, pendingQuestions] = await Promise.all([
            scope.client.permission.list(scope.sessionID),
            scope.client.question.list(scope.sessionID),
          ])
          const scopedPermissions = (pending || [])
            .map(normalizePendingPermission)
            .filter((p): p is PendingPermission => !!p && p.sessionID === scope.sessionID)
          const scopedQuestions = (pendingQuestions || []).filter(
            (q) => (q as { sessionID?: string })?.sessionID === scope.sessionID,
          )
          scopedResults.set(scope.sessionID, { permissions: scopedPermissions, questions: scopedQuestions })
        } catch (err) {
          console.warn("[Events] Failed to reconcile session pending:", err)
        }
      })(),
    ),
  ])
  for (const [sessionID, scoped] of scopedResults) {
    if (scoped.permissions.length) permissions.set(sessionID, scoped.permissions)
    else permissions.delete(sessionID)
    if (scoped.questions.length) questions.set(sessionID, scoped.questions)
    else questions.delete(sessionID)
  }
  useEvents.setState({
    permissions: Object.fromEntries(
      [...permissions.entries()].map(([sessionID, items]) => [sessionID, mergePendingPermissions([], items)]),
    ),
    questions: Object.fromEntries(questions.entries()) as EventsState["questions"],
  })
}

// Re-sync any session currently marked "busy" against the server after an
// SSE reconnect. sessionStatus/sending are SSE-driven and there is normally
// no other path to idle — if the server's busy -> idle `session.status`
// event fired while the network was down, SSE reconnect resumes the stream
// from "now" (it does not replay missed events), so without this the busy
// flag would never clear and the UI would show a stuck 'processing' spinner
// forever (issue #123).
//
// Only ever CLEARS a busy flag the server confirms is stale via
// isSessionActuallyIdle — it never marks a session busy, so it can't
// clobber a genuinely still-busy session. Also re-checks sessionStatus right
// before writing, so a real session.status event that lands while the fetch
// is in flight (e.g. the session went busy again) wins over this resync.
async function resyncBusySessions() {
  const busySessionIDs = Object.entries(useEvents.getState().sessionStatus)
    .filter(([, status]) => status.type === "busy")
    .map(([sessionID]) => sessionID)
  if (busySessionIDs.length === 0) return

  await Promise.all(
    busySessionIDs.map(async (sessionID) => {
      try {
        const sessionsState = useSessions.getState()
        const session =
          sessionsState.sessions.find((s) => s.id === sessionID) ??
          (sessionsState.currentSession?.id === sessionID ? sessionsState.currentSession : undefined)
        const connState = useConnections.getState()
        const client = session?.directory
          ? connState.clientForDirectory(session.directory) ?? connState.client
          : connState.client
        if (!client) return

        const response = await client.session.messages(sessionID, { limit: 2 })
        const messages = (response || []).map((m) => m.info)
        if (!isSessionActuallyIdle(messages)) return // server says still busy - leave it alone

        // A fresh session.status event may have landed on the SSE stream
        // while this fetch was in flight — that's authoritative, don't
        // stomp on it.
        if (useEvents.getState().sessionStatus[sessionID]?.type !== "busy") return

        useEvents.setState((state) => ({
          sessionStatus: { ...state.sessionStatus, [sessionID]: { type: "idle" } },
          statusText: { ...state.statusText, [sessionID]: "" },
        }))
        useSessions.setState((state) => ({ sending: { ...state.sending, [sessionID]: false } }))
        // This session is the one on screen — fold the page we already fetched
        // in so the idle transition is reflected immediately rather than only
        // after the coalesced refresh reconnectNow already scheduled. Non-current
        // sessions have nothing to merge: their messages aren't held in the
        // store anyway.
        if (useSessions.getState().currentSession?.id === sessionID) {
          useSessions.setState((state) => {
            const { messages, parts } = mergePaged(state.messages, state.parts, response || [])
            return { messages, parts, compactionIDs: compactionIDsOf(parts) }
          })
        }
      } catch (err) {
        console.warn("[Events] Failed to resync session status for", sessionID, err)
      }
    }),
  )
}

// "Possibly running" inference for sessions the SSE stream hasn't spoken for:
//   * cold start — the stream starts at "now", so a session that went busy
//     before the app opened (desktop/CLI start, or the app was killed mid-run)
//     never delivers its busy event;
//   * reconnect — the stream does not replay missed events, so a busy event
//     lost to a dropped connection leaves a stale idle record behind.
// Called by loadSessions after each list fetch (cold start) and by
// reconcileActiveSessions after each reconnect:
//   * v2 timestamps answer most sessions for free (`updated > idle` hints a
//     run may still be in progress — same inference as the opencode web UI);
//   * the rest (v1 servers, or a v2 session without time.idle) get a
//     message-tail probe, bounded to the most recently updated few since a
//     running session keeps time.updated fresh.
// Entries are retired by the first real session.status event, and never
// stamped over a session SSE currently reports as busy/retry.
export async function inferActiveSessions(sessions: Session[]) {
  const epoch = inferenceEpoch
  const { inferred, probe } = planActivityInference(sessions, (id) => useEvents.getState().sessionStatus[id])

  // Defer past the transition/first-paint window before issuing any probe.
  await new Promise((resolve) => setTimeout(resolve, INFER_PROBE_DEFER_MS))
  // A switch happened during the deferral — its guesses belong elsewhere.
  if (epoch !== inferenceEpoch) return

  const connState = useConnections.getState()
  const ordered = probe.sort((a, b) => b.time.updated - a.time.updated).slice(0, PROBE_LIMIT)
  const probeOne = async (session: Session) => {
    try {
      const client = session.directory
        ? connState.clientForDirectory(session.directory) ?? connState.client
        : connState.client
      if (!client) return
      const response = await client.session.messages(session.id, { limit: 1 })
      if (sessionLooksBusy((response || []).map((m) => m.info))) {
        inferred[session.id] = true
      }
    } catch (err) {
      // A failed probe just means no marker — SSE stays the source of truth.
      console.warn("[Events] Failed to probe session tail for", session.id, err)
    }
  }
  // Run in bounded waves so a long list never fans out a request burst.
  for (let i = 0; i < ordered.length; i += INFER_PROBE_CONCURRENCY) {
    // A switch happened between waves — its guesses belong elsewhere.
    if (epoch !== inferenceEpoch) return
    await Promise.all(ordered.slice(i, i + INFER_PROBE_CONCURRENCY).map(probeOne))
  }
  // The connection was switched/disconnected while this inference was in
  // flight — its guesses belong to the old connection, drop them.
  if (epoch !== inferenceEpoch) return
  useEvents.getState().setInferredActive(inferred)
}

// Post-reconnect companion to resyncBusySessions: that one only CLEARS stale
// busy flags the server disproves; this one re-marks sessions whose busy
// event was LOST to the same dropped connection (the stream resumes from
// "now" and never replays it). Runs on a freshly fetched list — the store's
// copy predates the outage, so a session that started running mid-outage
// would still carry pre-outage timestamps there. Long-running subagent work
// is the typical victim: minutes of busy with no follow-up events to heal it.
export async function reconcileActiveSessions() {
  const connState = useConnections.getState()
  const client = connState.clientForDirectory(undefined) ?? connState.client
  if (!client) return
  try {
    const sessions = await client.session.list({ roots: true, limit: 50 })
    await inferActiveSessions(sessions)
  } catch (err) {
    console.warn("[Events] Failed to reconcile session activity:", err)
  }
}

// Oversize-drop resync (#331 §5): a dropped oversize SSE event (or a
// capped-parse failure) reconciles through the full resync set — busy
// sessions, pending permissions/questions, and the current session's
// messages — coalesced so repeated drops during a run schedule one
// trailing re-run instead of a storm.
const oversizeResync = createOversizeResync({
  resyncBusySessions,
  refreshAllPending,
  // Queues behind a cold load instead of no-oping: a drop during
  // hydration reconciles at the select commit (#331 §5).
  refreshCurrentSession: () => useSessions.getState().requestOversizeResync(),
})

export const useEvents = create<EventsState>((set, get) => ({
  connected: false,
  transport: "idle",
  authError: false,
  reconnectAttempts: 0,
  lastDisconnectAt: null,
  lastDisconnectReason: null,
  sessionStatus: {},
  statusText: {},
  inferredActive: {},
  sessionErrors: {},
  permissions: {},
  questions: {},

  connect: () => {
    controller?.abort()
    controller = null
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }

    const client = useConnections.getState().client
    if (!client) return

    controller = new AbortController()
    const currentController = controller
    const token = ++attemptToken
    attemptInFlight = true
    attemptStartedAt = Date.now()
    lastByteAt = null
    // `connected` is NOT set here: it flips only on the first received
    // evidence below, so "connecting" never reads as live (#186). It IS
    // cleared here, so a re-entry (manual Retry) cannot leave a stale
    // `connected: true` behind while the transport is "connecting" (LOW 5).
    set({ connected: false, transport: "connecting", authError: false })
    console.log("[SSE] Connecting to event stream...")

    // Run in background
    ;(async () => {
      let reconnectScheduled = false
      // True if this connect() call is resuming after a prior disconnect —
      // gates the one-time busy-session resync below so a cold app start
      // (sessionStatus is always empty then) never triggers it, and a run of
      // failed retries can't re-arm the check on every attempt.
      const isReconnect = get().reconnectAttempts > 0
      let resyncedAfterReconnect = false
      // True once this attempt has demonstrated liveness. The backoff reset
      // below keys off this, not a timer: a silently-failing connection used
      // to clear its own backoff after 10s whether or not anything arrived.
      // The SDK yields an `sse.liveness` event for heartbeat-only chunks,
      // so a healthy but idle server demonstrates liveness without any
      // session event (Finding 1); the idle watchdog already treats any
      // bytes on the wire as liveness at the transport layer.
      let sawLiveness = false

      const scheduleReconnect = (reason: unknown) => {
        if (reconnectScheduled || currentController.signal.aborted) return
        reconnectScheduled = true
        const state = get()
        const reconnectAttempts = state.reconnectAttempts + 1
        const lastDisconnectAt = state.lastDisconnectAt ?? Date.now()
        const disconnectedFor = Date.now() - lastDisconnectAt
        set({ connected: false, transport: "connecting", reconnectAttempts, lastDisconnectAt, lastDisconnectReason: disconnectReasonText(reason) })

        // Dead-forward self-heal: retries reuse the client object, so a
        // loopback port whose forward died (or was retargeted away by a
        // probe) while the node stayed connected would be hammered forever
        // with no rebuild trigger. After a couple of consecutive failures
        // over a relay-mode tailscale connection, ask the connections store
        // to rebuild the active client (throttled above); its rebuild
        // re-resolves a fresh forward and the layout effect re-runs
        // connect() on it. During a genuine server outage this repeats at
        // most once per window; a live forward is reused by the rebuild, so
        // the cost stays small.
        if (reconnectAttempts >= 2 && !useTailscale.getState().directMode) {
          const active = useConnections.getState().activeConnection
          const now = Date.now()
          if (active?.type === "tailscale" && now - lastForwardHealAt >= 30_000) {
            lastForwardHealAt = now
            void useConnections.getState().reconnectActiveTailscaleClient()
          }
        }

        // Stale-transport self-heal: a server that crossed the v1/v2 boundary
        // since the last probe keeps a wrong recorded `api`, so every request
        // lands on the wrong route set and the stream never proves live. After
        // a deeper run of failures, re-detect the transport (throttled) and
        // republish the client — the reconnect loop re-reads the store's
        // client on its next attempt and picks up the corrected transport.
        // During a genuine outage the probe fails and the current client is
        // kept, so the cost stays bounded.
        if (reconnectAttempts >= 4) {
          const now = Date.now()
          if (now - lastReprobeAt >= 60_000) {
            lastReprobeAt = now
            void useConnections.getState().reprobeActiveClient()
          }
        }

        if (disconnectedFor >= PROLONGED_DISCONNECT_MS) {
          notify({
            category: "connection",
            title: i18n.t("notifications.messages.connectionInterrupted"),
            body: sanitizeBody(undefined, i18n.t("notifications.messages.reconnectingFallback")),
            sessionId: "",
            dedupeKey: "sse-prolonged-disconnect",
            dedupeCooldownMs: 60_000,
          })
        }

        const baseDelay = RECONNECT_DELAYS_MS[Math.min(reconnectAttempts - 1, RECONNECT_DELAYS_MS.length - 1)]
        const jitteredDelay = Math.min(15_000, Math.round(baseDelay * (0.75 + Math.random() * 0.5)))
        console.warn(`[SSE] Connection lost, reconnecting in ${jitteredDelay}ms:`, reason)
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null
          get().connect()
        }, jitteredDelay)
      }

      try {
        for await (const event of client.global.events(currentController.signal)) {
          if (currentController.signal.aborted) break

          const payload = (event as any).payload || event
          const type = payload.type as string
          // Any yielded event — liveness-only or session — is proof of
          // bytes on the wire. Record it first: reconnectNow() keys its
          // stale-live rescue off this timestamp.
          lastByteAt = Date.now()

          // First byte of evidence: the stream is genuinely live, not just
          // dialled. This flips `connected`, marks the transport live, and
          // resets the backoff — the only reset path (no timer).
          if (!sawLiveness) {
            sawLiveness = true
            set({ connected: true, transport: "live", reconnectAttempts: 0, lastDisconnectAt: null, lastDisconnectReason: null })
            // A live stream proves the forward works; re-arm the heal.
            lastForwardHealAt = 0
            lastReprobeAt = 0
          }

          // The stream is genuinely live again (we're actually receiving
          // data, not just optimistically marked "connected") — resync once
          // per reconnect, not on every event. Runs on quiet reconnects
          // too: liveness events reach this point, so no session event is
          // needed to trigger the resync (Finding 1).
          if (isReconnect && !resyncedAfterReconnect) {
            resyncedAfterReconnect = true
            // Order matters: clear disproven busy flags first, then reconcile
            // activity on a freshly fetched list, so a just-cleared session's
            // new idle stamp can't be misread as "still running".
            void resyncBusySessions().then(() => reconcileActiveSessions())
            void refreshAllPending()
          }

          // Liveness-only: no session payload to dispatch.
          if (type === SSE_LIVENESS_EVENT_TYPE) continue

          // Oversize drop (#331 §5): the payload was discarded unparsed;
          // reconcile from server truth instead of dispatching.
          if (type === SSE_OVERSIZE_DROPPED_EVENT_TYPE) {
            oversizeResync()
            continue
          }

          const props = payload.properties || {}

          switch (type) {
            case "session.status": {
              const sessionID = props.sessionID as string
              const status = props.status as SessionStatus
              if (!sessionID) break

              // Detect busy → idle transition for completion notification.
              // A run whose busy event was lost to a dropped connection
              // leaves only the inferred "possibly running" guess behind —
              // treat its idle as a completion too, so the notification and
              // store-review path don't miss it.
              const previous = get().sessionStatus[sessionID]
              const wasGuessed = sessionID in get().inferredActive
              const completed = status.type === "idle" && (previous?.type === "busy" || wasGuessed)

              // A new run starts — forget any error/abort from the previous one
              if (status.type === "busy") {
                erroredSessions.delete(sessionID)
                abortedSessions.delete(sessionID)
              }

              set((state) => {
                // A real status event is authoritative — retire the cold-start
                // guess for this session, if any. The record is only copied
                // when a guess exists, so sessions without one keep the same
                // reference (no screen-level re-render).
                const guessed = state.inferredActive
                const inferredActive = sessionID in guessed
                  ? Object.fromEntries(Object.entries(guessed).filter(([id]) => id !== sessionID))
                  : guessed
                const sessionErrors =
                  status.type === "busy" && state.sessionErrors[sessionID]
                    ? Object.fromEntries(Object.entries(state.sessionErrors).filter(([id]) => id !== sessionID))
                    : state.sessionErrors
                return {
                  sessionStatus: { ...state.sessionStatus, [sessionID]: status },
                  // Clear status text when idle
                  statusText: status.type === "idle" ? { ...state.statusText, [sessionID]: "" } : state.statusText,
                  inferredActive,
                  sessionErrors,
                }
              })

              // SSE is the source of truth — update sending state unconditionally
              if (status.type === "idle") {
                useSessions.setState((state) => ({
                  sending: { ...state.sending, [sessionID]: false },
                }))
                // Refresh messages if this is the session the user is viewing
                const sessions = useSessions.getState()
                if (sessions.currentSession?.id === sessionID) {
                  scheduleRefreshMessages()
                }
              }

              if (completed) {
                // A user-cancelled run also ends busy -> idle; it is not a
                // review-worthy success.
                const aborted = abortedSessions.has(sessionID)
                // Only notify "Task completed" for a genuine completion — a
                // user-cancelled run didn't complete, and an errored run
                // already fired its own "Session error" notification (session.error
                // doesn't touch sessionStatus, so an errored session still lands
                // here via busy→idle). Without this guard the user gets a
                // misleading — or duplicate, contradictory — completion push.
                if (!aborted && !erroredSessions.has(sessionID)) {
                  const match = useSessions.getState().sessions.find((s) => s.id === sessionID)
                  notify({
                    category: "completed",
                    title: i18n.t("notifications.messages.taskCompleted"),
                    body: sanitizeBody(match?.title, i18n.t("notifications.messages.taskCompletedFallback")),
                    sessionId: sessionID,
                  })
                }
                // Genuinely positive moment — count it toward the one-time
                // store review prompt, but only if this run never errored
                // (session.error doesn't touch sessionStatus, so an errored
                // session still lands here via busy -> idle) and wasn't aborted.
                if (!aborted && !erroredSessions.has(sessionID)) void recordSuccessfulSession()
              }
              break
            }

            case "message.updated": {
              const info = props.info as Message | undefined
              if (!info) break
              useSessions.getState().handleEvent({ type, properties: { info } } as any)
              break
            }

            case "message.part.updated": {
              const part = props.part as Part | undefined
              if (!part) break

              // Update status text from the latest part
              const sessionID = (part as any).sessionID as string
              if (sessionID) {
                // Parts of a compaction round's summary answer show "Compacting..."
                // instead of the generic writing/thinking labels. Summary messages
                // never carry tool parts, so skip the transcript lookup for those.
                const isSummary =
                  part.type !== "tool" &&
                  useSessions.getState().messages.find((m) => m.id === part.messageID)?.summary === true
                set((state) => ({
                  statusText: { ...state.statusText, [sessionID]: statusFromPart(part, { isSummary }) },
                }))
              }

              useSessions.getState().handleEvent({ type, properties: { part } } as any)
              break
            }

            case "message.part.delta": {
              useSessions.getState().handleEvent({ type, properties: props } as any)
              break
            }

            case "session.updated": {
              const info = props.info as Session | undefined
              if (!info) break
              invalidateSessionPool()
              useSessions.getState().handleEvent({ type, properties: { info } } as any)
              break
            }

            case "session.usage": {
              // Cumulative session usage from the v2 translator (#343):
              // merge into session info, never onto a message.
              useSessions.getState().handleEvent({ type, properties: props } as any)
              break
            }

            case "session.created": {
              const info = props.info as Session | undefined
              if (!info) break
              invalidateSessionPool()
              // #187 (AC3): route on parentID — a child must never reach the
              // root list. Roots prepend as before; children always upsert
              // into childrenByParent (even before the section's first load)
              // so a shared-pool snapshot can't miss a live-created child.
              if (info.parentID) {
                useSessions.setState((state) => {
                  const parentID = info.parentID as string
                  const existing = state.childrenByParent[parentID] ?? []
                  if (existing.some((s) => s.id === info.id)) return {}
                  return {
                    childrenByParent: {
                      ...state.childrenByParent,
                      [parentID]: [info, ...existing],
                    },
                  }
                })
                break
              }
              useSessions.setState((state) => {
                const exists = state.sessions.some((s) => s.id === info.id)
                if (exists) return {}
                return { sessions: [info, ...state.sessions] }
              })
              break
            }

            case "session.deleted": {
              // Drop a session deleted elsewhere (another client, the TUI) from
              // the lists, and close it if it is open. opencode 1.x sends the
              // whole session in `info`, newer servers only `sessionID`.
              const info = props.info as Session | undefined
              const deletedID = info?.id ?? (props.sessionID as string | undefined)
              if (!deletedID) break
              invalidateSessionPool()
              useSessions.setState((state) => {
                // Newer v2 servers send only sessionID, so clean the id from
                // every parent's child list and drop a deleted parent's key.
                // Lists that don't contain the id keep their array reference
                // (phase 2), so unrelated SubagentSections stay untouched.
                let changedChildren: Record<string, Session[]> | null = null
                for (const [parentID, list] of Object.entries(state.childrenByParent)) {
                  if (parentID === deletedID) {
                    if (!changedChildren) changedChildren = { ...state.childrenByParent }
                    delete changedChildren[parentID]
                    continue
                  }
                  if (!list.some((s) => s.id === deletedID)) continue
                  if (!changedChildren) changedChildren = { ...state.childrenByParent }
                  const filtered = list.filter((s) => s.id !== deletedID)
                  if (filtered.length) changedChildren[parentID] = filtered
                  else delete changedChildren[parentID]
                }
                return {
                  sessions: state.sessions.filter((s) => s.id !== deletedID),
                  childrenByParent: changedChildren ?? state.childrenByParent,
                  ...(state.currentSession?.id === deletedID ? { currentSession: null, messages: [], parts: {} } : {}),
                }
              })
              break
            }

            case "message.removed": {
              // useSessions.handleEvent already knows how to drop a message
              // (e.g. after a revert cleanup) — it just never received it.
              useSessions.getState().handleEvent({ type, properties: props } as any)
              break
            }

            case "session.error": {
              const error = props.error as { message?: string; name?: string } | undefined
              const sessionID = props.sessionID as string
              if (!sessionID) break
              // A user-initiated abort arrives on v1 as a session.error carrying
              // MessageAbortedError — close it out as a cancel, not a failure:
              // no error record, no banner, no "session error" notification.
              // v2 maps interrupts to plain idle, so this branch is v1-only in
              // effect.
              if (isAbortedError(props.error)) {
                abortedSessions.add(sessionID)
                useSessions.setState((state) => ({
                  sending: { ...state.sending, [sessionID]: false },
                }))
                if (useSessions.getState().currentSession?.id === sessionID) scheduleRefreshMessages()
                break
              }
              const message = errorText(error)
              // Mark so the eventual busy -> idle transition is not counted
              // as a success for the store review prompt
              erroredSessions.add(sessionID)
              // #187 (AC4): record the message for any session id so a child
              // row can show Failed with the server message. Notification and
              // viewed-session banner behaviour below are unchanged.
              set((state) => ({
                sessionErrors: { ...state.sessionErrors, [sessionID]: message || "Session error occurred" },
              }))
              // Clear sending state unconditionally — SSE is truth
              useSessions.setState((state) => ({
                sending: { ...state.sending, [sessionID]: false },
                // Surface error only if user is viewing this session
                ...(state.currentSession?.id === sessionID
                  ? { error: message || "errors.sessionErrorOccurred" }
                  : {}),
              }))
              if (useSessions.getState().currentSession?.id === sessionID) {
                scheduleRefreshMessages()
              }
              notify({
                category: "errors",
                title: i18n.t("notifications.messages.sessionError"),
                body: sanitizeBody(message, i18n.t("notifications.messages.sessionErrorFallback")),
                sessionId: sessionID,
              })
              break
            }

            case "permission.asked":
            case "permission.v2.asked": {
              const req = normalizePermissionEvent({ type, properties: props })
              if (!req) break
              const existing = get().permissions[req.sessionID] || []
              if (existing.some((item) => item.id === req.id)) break
              set((state) => ({
                permissions: {
                  ...state.permissions,
                  [req.sessionID]: mergePendingPermissions(state.permissions[req.sessionID] || [], [req]),
                },
              }))
              notify({
                category: "permissions",
                title: i18n.t("notifications.messages.approvalNeeded"),
                body: sanitizeBody(
                  req.permission
                    ? req.patterns?.length
                      ? `${req.permission}: ${req.patterns.join(", ")}`
                      : req.permission
                    : req.patterns?.join(", "),
                  i18n.t("notifications.messages.approvalNeededFallback"),
                ),
                sessionId: req.sessionID,
                dedupeKey: `perm-${req.id}`,
                dedupeCooldownMs: 60_000,
              })
              break
            }

            case "permission.replied":
            case "permission.v2.replied": {
              const sessionID = props.sessionID as string
              const requestID = props.requestID as string
              if (!sessionID || !requestID) break
              set((state) => ({
                permissions: {
                  ...state.permissions,
                  [sessionID]: (state.permissions[sessionID] || []).filter((p) => p.id !== requestID),
                },
              }))
              break
            }

            case "question.asked": {
              const req = props as any
              if (!req.id || !req.sessionID) break
              const existing = get().questions[req.sessionID] || []
              if (existing.some((item) => item.id === req.id)) break
              set((state) => ({
                questions: {
                  ...state.questions,
                  [req.sessionID]: [...(state.questions[req.sessionID] || []), req],
                },
              }))
              notify({
                category: "questions",
                title: req.questions?.[0]?.header || i18n.t("notifications.messages.inputNeeded"),
                body: sanitizeBody(req.questions?.[0]?.question, i18n.t("notifications.messages.questionFallback")),
                sessionId: req.sessionID,
                dedupeKey: `question-${req.id}`,
                dedupeCooldownMs: 60_000,
              })
              break
            }

            case "question.replied":
            case "question.rejected": {
              const sessionID = props.sessionID as string
              const requestID = props.requestID as string
              if (!sessionID || !requestID) break
              set((state) => ({
                questions: {
                  ...state.questions,
                  [sessionID]: (state.questions[sessionID] || []).filter((q) => q.id !== requestID),
                },
              }))
              break
            }
          }
        }

        scheduleReconnect(new Error("Event stream closed"))
      } catch (err) {
        if (isAuthError(err) && !currentController.signal.aborted) {
          // Bad credentials, not a transient failure — retrying forever just
          // drains the battery with zero path to recovery (issue #76). Stop
          // and surface a distinct state instead; the sessions screen offers
          // a link to fix credentials, which reconnects via connect() once
          // saved.
          console.warn("[SSE] Authentication failed — stopping reconnect loop:", err)
          set({ connected: false, transport: "idle", authError: true })
        } else {
          scheduleReconnect(err)
        }
      } finally {
        if (token === attemptToken) attemptInFlight = false
        if (currentController.signal.aborted) {
          console.log("[SSE] Disconnected (aborted)")
        }
      }
    })()
  },

  reconnectNow: () => {
    const connState = useConnections.getState()
    if (!connState.client) return
    // Deduplicated resume (#186): a foreground event and a network-restore
    // event often fire together, and neither may tear down a live stream or
    // race an attempt already dialling — both would open a second stream and
    // double-handle every event. Two rescues pierce the dedupe:
    // - a `live` stream gone stale (no byte for SSE_STALE_LIVE_MS) is a
    //   half-open socket network-restore must rescue (Finding 3);
    // - a `connecting` attempt parked past the dial bound with no byte is a
    //   hung dial; connect() below aborts the old controller, unwinding it
    //   (Finding 2). A stalled "connecting" with no attempt in flight still
    //   resumes (attemptInFlight is false once the loop has exited, e.g.
    //   while a reconnect is waiting out its backoff).
    const needsReconnect = streamNeedsReconnect(
      {
        transport: get().transport,
        lastByteAt,
        attemptInFlight,
        attemptStartedAt,
      },
      Date.now(),
    )
    if (!needsReconnect) return
    console.log("[SSE] Resume reconnect — re-establishing event stream")
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    controller?.abort()
    controller = null
    // Reset backoff state first: connect() gates its post-reconnect busy
    // resync on reconnectAttempts > 0, and a foreground resume must resync
    // even from a previously "stable" (but actually dead) connection — so we
    // run the resync explicitly below instead.
    set({ reconnectAttempts: 0, lastDisconnectAt: null, lastDisconnectReason: null })
    get().connect()
    // Same ordering as the in-stream reconnect path: clear stale busy flags
    // before reconciling activity against a freshly fetched list.
    void resyncBusySessions().then(() => reconcileActiveSessions())
    // Global + current-session permission reconciliation for every client
    // (including per-directory ones), folded into this single foreground
    // path. Previously a module-level AppState listener triggered another
    // refreshAllPending on every "active" (causing a second dirty run), and
    // refreshPending raced it with duplicate session-scoped fetches. Now
    // foregroundResume is the only trigger and the scoped result is merged
    // into the same flight/commit.
    const sessions = useSessions.getState()
    const session = sessions.currentSession
    if (session) {
      scheduleRefreshMessages()
      const client = session.directory
        ? connState.clientForDirectory(session.directory) ?? connState.client
        : connState.client
      if (client) void refreshAllPending({ client, sessionID: session.id })
      else void refreshAllPending()
    } else {
      void refreshAllPending()
    }
  },

  foregroundResume: () => {
    const connState = useConnections.getState()
    if (!connState.client) return
    const needsReconnect = streamNeedsReconnect(
      {
        transport: get().transport,
        lastByteAt,
        attemptInFlight,
        attemptStartedAt,
      },
      Date.now(),
    )
    if (needsReconnect) {
      get().reconnectNow()
      return
    }
    // Stream still live and fresh (e.g. a transient inactive/active for the
    // biometric prompt): no redial, just reconcile pending prompts once.
    void refreshAllPending()
  },

  setInferredActive: (map) => {
    // A guess is suppressed only where SSE is actively authoritative (busy /
    // retry). An idle record does NOT suppress it: the guess is written
    // precisely when that record may be stale — a run that started while the
    // event stream was down never delivered its busy event, so the only local
    // trace is an old idle stamp next to fresh server-side activity. Any real
    // status event retires the guess (see the session.status case).
    const authoritative = get().sessionStatus
    const filtered = Object.fromEntries(
      Object.entries(map).filter(([id]) => {
        const status = authoritative[id]
        return !status || status.type === "idle"
      }),
    )
    set({ inferredActive: filtered })
  },

  disconnect: () => {
    console.log("[SSE] Disconnecting")
    inferenceEpoch++
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    controller?.abort()
    controller = null
    // Invalidate any winding-down loop so its finally can't clear state that
    // belongs to a later attempt.
    attemptToken++
    attemptInFlight = false
    lastByteAt = null
    attemptStartedAt = null
    lastForwardHealAt = 0
    lastReprobeAt = 0
    erroredSessions.clear()
    abortedSessions.clear()
    // `sending` lives in the sessions store but is equally SSE-sourced: with
    // sessionStatus cleared here, a leftover optimistic flag would render a
    // phantom busy row in the active-first sessions list until the next
    // selectSession resets it.
    useSessions.setState({ sending: {} })
    set({
      connected: false,
      transport: "idle",
      authError: false,
      reconnectAttempts: 0,
      lastDisconnectAt: null,
      lastDisconnectReason: null,
      sessionStatus: {},
      statusText: {},
      inferredActive: {},
      sessionErrors: {},
      permissions: {},
      questions: {},
    })
  },
}))

// Resume the SSE stream when the network comes back (#186). expo-network
// reports link state, not internet reachability: `isConnected` covers
// LAN/Tailscale servers that `isInternetReachable` would call offline, so
// only `isConnected` is consulted. Only the offline -> online transition
// resumes; reconnectNow() itself is deduped, so a simultaneous foreground
// event cannot open a second stream. expo-network is an Expo SDK module, so
// no @react-native-community/netinfo dependency is needed.
let wasNetworkConnected: boolean | null = null
Network.addNetworkStateListener((state) => {
  const isConnected = state.isConnected ?? false
  const regained = wasNetworkConnected === false && isConnected
  wasNetworkConnected = isConnected
  if (regained) useEvents.getState().reconnectNow()
})
