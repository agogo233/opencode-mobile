import { create } from "zustand"
import { NativeEventEmitter, NativeModule } from "react-native"
import * as SecureStore from "expo-secure-store"
import * as Crypto from "expo-crypto"
import type { ServerConnection, ConnectionType } from "../lib/types"
import { createClient, probeServer, type Client, type Project } from "../lib/sdk"
import type { ServerApi } from "../lib/api-detect"
import { buildAuth } from "../lib/auth"
import { stripTrailingSlash } from "../lib/path-utils"
import i18n from "../lib/i18n/config"
import { resolveBaseUrl as resolveClientBaseUrl, TailscaleUnavailableError } from "../lib/resolve-base-url"
import { directTargetFromUrl } from "../lib/direct-target"
import { tailscaleNative } from "../lib/tailscale"
import { useTailscale } from "./tailscale"
import { shouldAwaitNodeRetry } from "../lib/tailscale-policy"

const CONNECTIONS_KEY = "opencode_connections"
const PASSWORDS_PREFIX = "opencode_password_"
const RECENT_DIRS_KEY = "opencode_recent_dirs"
const MAX_RECENT_DIRS = 10
// A bad IP (unreachable host, wrong port) otherwise hangs for the full 30s
// general request timeout before the user sees a "connection failed" error —
// a first-run bounce driver. The interactive connect flow can afford to fail
// faster since a real server responds to /global/health in well under a
// second; this does NOT affect the timeout used for real session traffic.
const CONNECTION_TEST_TIMEOUT_MS = 12_000
// Cold-start client builds race the node's first connect (keyless approval
// can legitimately take a while). Bound how long a failed build waits for
// the node before reporting the tunnel as unavailable. Aligned with the Go
// side's enrollment connect window (enrollmentConnectTimeout) so a pending
// keyless approval is not given up on early. Waiting is safe: it only
// observes native status, and a user-driven start/stop interrupts it via the
// reported phase.
const NODE_CONNECT_WAIT_MS = 900_000

// A user-initiated connection switch must not hang the UI on a slow node
// start (cold tailscale connect can take tens of seconds). The wait is a
// "give up observing" bound: the underlying native start still completes on
// its own and the tailscale connected-edge rebuild recovers the client
// afterwards; the guarded build below never publishes a stale result.
const SWITCH_BUILD_TIMEOUT_MS = 20_000

// Monotonic switch counter. Each setActiveConnection/updateConnection-active
// rebuild bumps it; only the LATEST switch may publish its client, so rapid
// A->B->A taps can't let an earlier slow build clobber the newer selection.
let switchSeq = 0
// One transport re-probe at a time: concurrent calls would race on the same
// live connection record (resolveApi mutates it) and both publish clients.
let reprobeInFlight = false

// Reject once `ms` elapses without the promise settling, leaving the
// underlying work running. Used only to bound the UI-facing wait.
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new TailscaleUnavailableError(i18n.t("errors.tailscaleUnavailable"))), ms)
    promise.then(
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

// Cached auth so we can create directory-scoped clients without async SecureStore lookups
interface ClientBase {
  baseUrl: string
  auth?: { username: string; password: string }
  api?: ServerApi
}

interface ConnectionsState {
  connections: ServerConnection[]
  activeConnection: ServerConnection | null
  client: Client | null
  clientBase: ClientBase | null
  currentProject: Project | null
  serverHome: string | null // Home directory on the server machine (for ~ expansion)
  recentDirectories: string[]
  isLoading: boolean
  // True while the active tailscale connection waits for the embedded node
  // and its loopback forward to come up (first paint must not block on it).
  tailscaleConnecting: boolean
  // True while the active connection is being switched/rebuilt. The selection
  // and active flags commit optimistically, but the client (and every
  // client-scoped consumer) stays unavailable until the rebuild settles, so
  // no request can ride a stale client of the previous connection.
  switching: boolean
  // Which connection the in-flight switch is for; lets the UI highlight the
  // exact row being built.
  switchingId: string | null
  error: string | null

  // Actions
  loadConnections: () => Promise<void>
  addConnection: (connection: Omit<ServerConnection, "id">, password?: string) => Promise<void>
  removeConnection: (id: string) => Promise<void>
  setActiveConnection: (id: string) => Promise<void>
  testConnection: (connection: ServerConnection, password?: string) => Promise<{ ok: boolean; api?: ServerApi; serverVersion?: string; error?: string; probeUrl?: string }>
  updateConnection: (id: string, updates: Partial<ServerConnection>, password?: string) => Promise<void>
  refreshProject: () => Promise<void>
  // Create a one-off client pointing at a specific directory (for cross-project operations).
  // Pass undefined to get a directory-less client that queries the server without project scope.
  clientForDirectory: (directory?: string) => Client | null
  // Switch the active connection's directory and reload
  switchDirectory: (directory?: string) => Promise<void>
  // Record a directory as recently used
  addRecentDirectory: (directory: string) => Promise<void>
  // Rebuild the active tailscale connection's client after the embedded node
  // comes back (background teardown, stop->start, auth expiry). The banner's
  // reconnect and the foreground refresh only bring the NODE up; nothing else
  // repoints the client at the fresh loopback forward.
  reconnectActiveTailscaleClient: () => Promise<void>
  // Re-probe the active connection's transport (v1/v2) ignoring the recorded
  // answer, and republish the client when the server still classifies. A run
  // of route-level failures (the SSE reconnect loop) triggers this when the
  // recorded api has gone stale — e.g. the server was upgraded across the
  // v1/v2 boundary and every request now hits the wrong route set.
  reprobeActiveClient: () => Promise<void>
}

function generateId(): string {
  return Crypto.randomUUID().replace(/-/g, "").slice(0, 16)
}

// Resolve the URL a client should actually talk to. Tailscale-type
// connections go through the embedded tsnet node (auto-starting it when
// needed); every other type connects to the configured URL directly.
// Fails closed: when the tunnel is unavailable the caller gets a
// TailscaleUnavailableError (localized) instead of a direct, untunneled URL.
async function resolveBaseUrl(connection: Pick<ServerConnection, "type" | "url">): Promise<string> {
  const tailscale = useTailscale.getState()
  if (connection.type === "tailscale" && tailscale.directMode) {
    // Direct-connect mode: talk to the server URL itself; the native network
    // stack routes this registered target through the embedded node. The
    // registration lands before the first request rides this connection.
    const ok = await tailscale.ensureDirectTarget(connection.url)
    if (!ok) throw new TailscaleUnavailableError(i18n.t("errors.tailscaleUnavailable"))
    return connection.url
  }
  try {
    return await resolveClientBaseUrl(connection, useTailscale.getState().ensureForward)
  } catch (error) {
    if (error instanceof TailscaleUnavailableError) {
      throw new TailscaleUnavailableError(i18n.t("errors.tailscaleUnavailable"))
    }
    throw error
  }
}

function buildClient(
  url: string,
  directory?: string,
  auth?: { username: string; password: string },
  api?: ServerApi,
): { client: Client; base: ClientBase } {
  const base: ClientBase = { baseUrl: url, auth, api }
  const client = createClient({ baseUrl: url, directory, auth, api })
  return { client, base }
}

// Decide which transport a connection needs. A recorded probe is reused; a
// connection saved before this existed (or saved while the server was down) is
// probed once here and the answer is written back onto the stored record. When
// the probe cannot classify the server we keep the previous behaviour (v2)
// instead of refusing to load a connection the user can still see and edit.
async function resolveApi(
  connection: ServerConnection,
  auth?: { username: string; password: string },
  baseUrl?: string,
  force = false,
): Promise<{ api?: ServerApi; resolved: boolean }> {
  if (connection.api && !force) {
    // A v2 record is authoritative — reuse it without probing. A v1 record
    // may be stale after the server crossed the v1/v2 boundary (same URL,
    // same credentials, new backend); reusing it would send every request
    // down the wrong route set. Re-probe v1 records here so a v1→v2 upgrade
    // heals on the next connect instead of forcing a delete-and-re-add.
    if (connection.api === "v2") return { api: "v2", resolved: false }
  }
  try {
    const identity = await probeServer({ baseUrl: baseUrl ?? connection.url, directory: connection.directory, auth })
    connection.api = identity.api
    connection.serverVersion = identity.version
    return { api: identity.api, resolved: true }
  } catch {
    // A probe that cannot classify is not proof the recorded transport is
    // wrong. Keep the recorded answer: a v1 record stays v1 (falling back to
    // v2 here would send a real v1 server down the v2 route set on a blip),
    // and an unclassified connection with no record still falls back to v2
    // (api stays undefined), preserving the previous behaviour.
    return { api: connection.api, resolved: false }
  }
}

// Fetch /project/current + /path AFTER the client is published to the store,
// so the SSE stream (which keys off `client` appearing) is not serialized
// behind two metadata requests it doesn't need (#189). `isCurrent` guards
// against a stale response clobbering state after a server switch mid-fetch:
// the metadata only lands if this client is still the active one.
async function fetchMetadataBehind(
  client: Client,
  isCurrent: () => boolean,
  apply: (project: Project | null, home: string | null) => void,
): Promise<void> {
  try {
    const [proj, paths] = await Promise.all([
      client.project.current().catch(() => null),
      client.path.get().catch(() => null),
    ])
    if (!isCurrent()) return
    apply(proj, paths?.home ?? null)
  } catch {
    // Server might be offline — metadata stays null, the client still works.
  }
}

// Merge a freshly discovered transport answer into the LATEST stored list —
// a whole-list write-back of a cold-start snapshot would roll back edits made
// while the probe was in flight. Best-effort: a storage failure must not take
// the working in-memory client down.
async function persistProbeFields(
  connection: ServerConnection,
  isCurrent: () => boolean,
): Promise<void> {
  try {
    const raw = await SecureStore.getItemAsync(CONNECTIONS_KEY)
    if (!raw || !isCurrent()) return
    const latest: ServerConnection[] = JSON.parse(raw)
    const idx = latest.findIndex((c) => c.id === connection.id)
    if (idx < 0) return
    const stored = latest[idx]
    // The record may have been edited while the probe was in flight; never
    // graft an old transport onto a record with different connection details.
    if (
      stored.url !== connection.url ||
      stored.directory !== connection.directory ||
      stored.username !== connection.username
    ) {
      return
    }
    latest[idx] = { ...stored, api: connection.api, serverVersion: connection.serverVersion }
    if (!isCurrent()) return
    await SecureStore.setItemAsync(CONNECTIONS_KEY, JSON.stringify(latest))
  } catch {
    // Next launch simply re-probes.
  }
}

export const useConnections = create<ConnectionsState>((set, get) => ({
  connections: [],
  activeConnection: null,
  client: null,
  clientBase: null,
  serverHome: null,
  currentProject: null,
  recentDirectories: [],
  isLoading: true,
  tailscaleConnecting: false,
  switching: false,
  switchingId: null,
  error: null,

  loadConnections: async () => {
    try {
      set({ isLoading: true, error: null })
      const [stored, recentRaw] = await Promise.all([
        SecureStore.getItemAsync(CONNECTIONS_KEY),
        SecureStore.getItemAsync(RECENT_DIRS_KEY),
      ])
      const connections: ServerConnection[] = stored ? JSON.parse(stored) : []
      const recentDirectories: string[] = recentRaw ? JSON.parse(recentRaw) : []

      // Find active connection
      const active = connections.find((c) => c.active) || null

      // A tailscale active connection must not block first paint on node
      // bring-up (which can take up to a minute when the tailnet is slow or
      // unreachable). Render immediately with an explicit "connecting via
      // Tailscale" indicator; the client is built in the background once the
      // loopback forward is ready.
      if (active?.type === "tailscale") {
        // Invalidate any in-flight direct cold-start build before publishing
        // the tailscale snapshot; it must not land on top of this state.
        switchSeq++
        const buildTailscaleClient = async (allowNodeWait: boolean = true) => {
          try {
            // Auto-start needs the persisted identity; loadConfig may still
            // be in flight on cold start, so make sure it has run.
            const ts = useTailscale.getState()
            if (!ts.configLoaded) await ts.loadConfig()
            const password = await SecureStore.getItemAsync(`${PASSWORDS_PREFIX}${active.id}`)
            const auth = buildAuth(active.username, password)
            const baseUrl = await resolveBaseUrl(active)
            // The bring-up window can last a minute or more; the user may have
            // edited or switched connections in the meantime. Only proceed if
            // the stored record still matches what this build was started for.
            const current = get().connections.find((c) => c.id === active.id)
            if (!current || current.url !== active.url || current.directory !== active.directory) return
            const { api, resolved } = await resolveApi(current, auth, baseUrl)
            const built = buildClient(baseUrl, current.directory, auth, api)
            if (resolved) {
              await persistProbeFields(current, () => {
                const now = get().connections.find((c) => c.id === current.id)
                return !!now && now.url === current.url && now.directory === current.directory && now.username === current.username
              })
            }
            let project: Project | null = null
            let home: string | null = null
            try {
              const [proj, paths] = await Promise.all([
                built.client.project.current().catch(() => null),
                built.client.path.get().catch(() => null),
              ])
              project = proj
              home = paths?.home || null
            } catch {
              // Server might be offline
            }
            // The user may have switched connections while the node was coming
            // up; only apply results that still belong to the active one.
            if (get().activeConnection?.id !== active.id) return
            set({
              client: built.client,
              clientBase: built.base,
              currentProject: project,
              serverHome: home,
              tailscaleConnecting: false,
            })
          } catch (error) {
            if (get().activeConnection?.id !== active.id) return
            // A cold start races the node's first connect: the build fails
            // while the node is still "connecting" (keyless approval, slow
            // tailnet) and, without this wait, the client would stay null
            // forever — nothing re-triggers loadConnections after it returns,
            // so the home session list would never load until the next app
            // launch. Wait for the node once, then rebuild. Everything else
            // (user stop, node error, missing config) reports as before.
            if (allowNodeWait && error instanceof TailscaleUnavailableError) {
              const status = await tailscaleNative()?.status().catch(() => null)
              if (shouldAwaitNodeRetry(status?.phase)) {
                set({ tailscaleConnecting: true, error: null })
                const connected = await useTailscale.getState().waitForConnected(NODE_CONNECT_WAIT_MS)
                if (get().activeConnection?.id === active.id) {
                  if (connected) return buildTailscaleClient(false)
                  set({
                    client: null,
                    clientBase: null,
                    tailscaleConnecting: false,
                    error: error.message,
                  })
                }
                return
              }
            }
            set({
              client: null,
              clientBase: null,
              tailscaleConnecting: false,
              error: error instanceof TailscaleUnavailableError ? error.message : "errors.loadConnections",
            })
          }
        }
        set({
          connections,
          activeConnection: active,
          client: null,
          clientBase: null,
          currentProject: null,
          serverHome: null,
          recentDirectories,
          isLoading: false,
          switching: false,
          switchingId: null,
          tailscaleConnecting: true,
        })
        void buildTailscaleClient()
        return
      }

      // Publish the saved selection immediately for direct connections too:
      // first paint must not wait on the password store or a transport
      // probe (a v1 record, or one saved before the probe existed, used to pay
      // three serial HTTP probes before the root gate released). `switching`
      // drives the list's loading state while the client is built behind it;
      // the generation guard discards this build if the user switches first.
      const seq = ++switchSeq
      set({
        connections,
        activeConnection: active,
        client: null,
        clientBase: null,
        currentProject: null,
        serverHome: null,
        recentDirectories,
        isLoading: false,
        switching: !!active,
        switchingId: active?.id ?? null,
        tailscaleConnecting: false,
      })
      if (!active) return

      const buildDirectClient = async () => {
        try {
          const expected = { url: active.url, directory: active.directory, username: active.username }
          const matches = (c: ServerConnection | undefined): c is ServerConnection =>
            !!c && c.id === active.id && c.url === expected.url && c.directory === expected.directory && c.username === expected.username
          const [password, baseUrl] = await Promise.all([
            SecureStore.getItemAsync(`${PASSWORDS_PREFIX}${active.id}`),
            resolveBaseUrl(active),
          ])
          const current = get().connections.find((c) => c.id === active.id)
          if (!matches(current) || seq !== switchSeq) return
          const auth = buildAuth(current.username, password)
          const { api, resolved } = await resolveApi(current, auth, baseUrl)
          if (seq !== switchSeq) return
          const latest = get().connections.find((c) => c.id === active.id)
          if (!matches(latest)) return
          const built = buildClient(baseUrl, latest.directory, auth, api)
          // Persist a probe that was only just discovered, so the next launch
          // picks the same transport without probing again.
          if (resolved) await persistProbeFields(latest, () => seq === switchSeq)
          if (seq !== switchSeq) return
          set({
            client: built.client,
            clientBase: built.base,
            currentProject: null,
            serverHome: null,
            switching: false,
            switchingId: null,
            tailscaleConnecting: false,
            error: null,
          })
          // Metadata fills in behind the publish, guarded so a stale response
          // can't clobber state after a server switch mid-fetch.
          const requestClient = built.client
          void fetchMetadataBehind(requestClient, () => get().client === requestClient, (proj, home) =>
            set({ currentProject: proj, serverHome: home }),
          )
        } catch (error) {
          if (seq !== switchSeq) return
          set({
            client: null,
            clientBase: null,
            switching: false,
            switchingId: null,
            tailscaleConnecting: false,
            error: error instanceof TailscaleUnavailableError ? error.message : "errors.loadConnections",
          })
        }
      }
      void buildDirectClient()
    } catch (error) {
      set({
        error: "errors.loadConnections",
        isLoading: false,
        switching: false,
        switchingId: null,
        tailscaleConnecting: false,
      })
    }
  },

  addConnection: async (connection, password) => {
    const id = generateId()
    const newConnection: ServerConnection = {
      ...connection,
      id,
      active: get().connections.length === 0, // First connection is active
    }

    const connections = [...get().connections, newConnection]

    // Store password separately if provided
    if (password) {
      await SecureStore.setItemAsync(`${PASSWORDS_PREFIX}${id}`, password)
    }

    await SecureStore.setItemAsync(CONNECTIONS_KEY, JSON.stringify(connections))

    // If this is the first/active connection, create client
    let client = get().client
    let base = get().clientBase
    let activeConnection = get().activeConnection

    let project = get().currentProject
    let serverHome = get().serverHome

    if (newConnection.active) {
      activeConnection = newConnection
      // The build below can block on the embedded node's first connect
      // (keyless approval takes a while); flag it so the UI shows progress
      // instead of appearing hung. Reset on every exit path.
      if (newConnection.type === "tailscale") set({ tailscaleConnecting: true })
      try {
        const auth = buildAuth(newConnection.username, password)
        const baseUrl = await resolveBaseUrl(newConnection)
        const { api } = await resolveApi(newConnection, auth, baseUrl)
        const built = buildClient(baseUrl, newConnection.directory, auth, api)
        client = built.client
        base = built.base

        // Fetch server metadata so loadSessions can use clientForDirectory(serverHome)
        // immediately after the connection is added (same as setActiveConnection does).
        try {
          const [proj, paths] = await Promise.all([
            client.project.current().catch(() => null),
            client.path.get().catch(() => null),
          ])
          project = proj
          serverHome = paths?.home || null
        } catch {
          // Server might be unreachable; proceed without metadata
        }
      } catch (error) {
        // The connection is already persisted at this point — keep it and let
        // the UI show the tunnel problem instead of failing the save (which
        // would invite a duplicate retry).
        if (!(error instanceof TailscaleUnavailableError)) {
          set({ tailscaleConnecting: false })
          throw error
        }
        client = null
        base = null
        project = null
        serverHome = null
      }
    }

    set({
      connections,
      activeConnection,
      client,
      clientBase: base,
      currentProject: project,
      serverHome,
      ...(newConnection.active ? { tailscaleConnecting: false } : {}),
    })
  },

  removeConnection: async (id) => {
    const removed = get().connections.find((c) => c.id === id)
    const connections = get().connections.filter((c) => c.id !== id)
    // Invalidate any in-flight build BEFORE touching storage: a cold-start or
    // switch build must not persist/republish the connection being removed.
    const wasActive = get().activeConnection?.id === id
    if (wasActive) switchSeq++

    // Drop the removed server from the direct-connect allowlist so deleted
    // targets stop routing through the embedded node — unless another
    // connection still points at the same target.
    if (removed?.type === "tailscale") {
      const target = directTargetFromUrl(removed.url)
      if (target && !connections.some((c) => c.type === "tailscale" && directTargetFromUrl(c.url) === target)) {
        void useTailscale.getState().unregisterDirectTarget(target)
      }
    }

    // Remove stored password
    await SecureStore.deleteItemAsync(`${PASSWORDS_PREFIX}${id}`)
    await SecureStore.setItemAsync(CONNECTIONS_KEY, JSON.stringify(connections))

    // If removing active connection, clear client
    if (wasActive) {
      // Invalidated above; clear any switching UI state before rebuilding.
      set({ switching: false, switchingId: null, tailscaleConnecting: false })
      const newActive = connections[0] || null
      if (newActive) {
        // Mark new connection as active
        newActive.active = true
        await SecureStore.setItemAsync(CONNECTIONS_KEY, JSON.stringify(connections))
        try {
          const password = await SecureStore.getItemAsync(`${PASSWORDS_PREFIX}${newActive.id}`)
          const auth = buildAuth(newActive.username, password)
          const baseUrl = await resolveBaseUrl(newActive)
          const { api, resolved } = await resolveApi(newActive, auth, baseUrl)
          const built = buildClient(baseUrl, newActive.directory, auth, api)
          if (resolved) await SecureStore.setItemAsync(CONNECTIONS_KEY, JSON.stringify(connections))
          set({ connections, activeConnection: newActive, client: built.client, clientBase: built.base, tailscaleConnecting: false })
        } catch (error) {
          if (!(error instanceof TailscaleUnavailableError)) throw error
          set({
            connections,
            activeConnection: newActive,
            client: null,
            clientBase: null,
            currentProject: null,
            serverHome: null,
            tailscaleConnecting: false,
          })
        }
      } else {
        set({ connections, activeConnection: null, client: null, clientBase: null, tailscaleConnecting: false })
      }
      // Switching away from the embedded node: drop the now-unused loopback
      // forward so it does not linger for the lifetime of the node.
      if (newActive?.type !== "tailscale") void useTailscale.getState().releaseForward()
    } else {
      set({ connections })
    }
  },

  setActiveConnection: async (id) => {
    const connections = get().connections.map((c) => ({
      ...c,
      active: c.id === id,
    }))
    const active = connections.find((c) => c.id === id) || null
    const seq = ++switchSeq

    // Optimistic commit: the selection highlights immediately and the client
    // is cleared so no consumer can keep riding the previous connection's
    // client while the new one is built. The rebuild happens in the
    // background; switching stays true until it settles (or is superseded).
    set({
      connections,
      activeConnection: active,
      switching: true,
      switchingId: id,
      client: null,
      clientBase: null,
      currentProject: null,
      serverHome: null,
      tailscaleConnecting: false,
    })
    if (!active) {
      set({ switching: false, switchingId: null })
      return
    }
    if (active.type === "tailscale") set({ tailscaleConnecting: true })

    let client: Client | null = null
    let base: ClientBase | null = null
    if (active.type === "tailscale") set({ tailscaleConnecting: true })
    try {
      // Password read and the URL/tunnel resolve are independent — run them
      // together instead of serializing a SecureStore round-trip behind a
      // potentially slow node start.
      const [password, baseUrl] = await Promise.all([
        SecureStore.getItemAsync(`${PASSWORDS_PREFIX}${active.id}`),
        withTimeout(resolveBaseUrl(active), SWITCH_BUILD_TIMEOUT_MS),
      ])
      const auth = buildAuth(active.username, password)
      const { api } = await resolveApi(active, auth, baseUrl)
      const built = buildClient(baseUrl, active.directory, auth, api)
      client = built.client
      base = built.base
    } catch (error) {
      // A failed build (tunnel down, node timed out) must never leave the
      // selection stuck on "switching"; the banner/error explains it.
      if (seq === switchSeq) {
        set({
          switching: false,
          switchingId: null,
          tailscaleConnecting: false,
          error: error instanceof TailscaleUnavailableError ? error.message : "errors.loadConnections",
        })
      }
      // Selecting a tailscale connection while its tunnel is down keeps the
      // selection instead of crashing the tap handler; a genuine build error
      // still rethrows so callers can react.
      if (!(error instanceof TailscaleUnavailableError)) throw error
      // The node's connected edge may have fired while switching was still
      // true and got swallowed by the rebuild guard; re-arm the recovery so
      // the client is rebuilt against the now-live forward instead of staying
      // null until the user manually reconnects.
      if (active.type === "tailscale") void get().reconnectActiveTailscaleClient()
      return
    }

    // A newer switch started while we were building — discard this build
    // BEFORE persisting, or this stale build would overwrite the newer
    // selection on disk even though memory keeps the newer one.
    if (seq !== switchSeq) return

    // Update last connected time and persist the (re-probed) connection once.
    active.lastConnected = Date.now()
    try {
      await SecureStore.setItemAsync(CONNECTIONS_KEY, JSON.stringify(connections))
    } catch (error) {
      if (seq === switchSeq) set({ switching: false, switchingId: null, tailscaleConnecting: false })
      throw error
    }
    // A newer switch may have started while the persist awaited — re-check
    // before publishing so the stale build can't overwrite the new state.
    if (seq !== switchSeq) return
    if (active.type !== "tailscale") void useTailscale.getState().releaseForward()
    set({
      connections,
      activeConnection: active,
      client,
      clientBase: base,
      currentProject: null,
      serverHome: null,
      switching: false,
      switchingId: null,
      tailscaleConnecting: false,
      error: null,
    })
    if (client) {
      const requestClient = client
      void fetchMetadataBehind(requestClient, () => get().client === requestClient, (proj, home) => {
        set({ currentProject: proj, serverHome: home })
      })
    }
  },

  testConnection: async (connection, password) => {
    // Relay probes retarget the node's only loopback forward to the probed
    // URL, killing the active client's port; snapshot it to detect the
    // move and rebuild below.
    const { forwardTarget: before, forwardPort: beforePort } = useTailscale.getState()
    let result: Awaited<ReturnType<ConnectionsState["testConnection"]>>
    try {
      const auth = buildAuth(connection.username, password)
      // Tailscale-type connections probe the loopback forward (auto-starting
      // the embedded node); everything else probes the configured URL.
      const baseUrl = await resolveBaseUrl(connection)
      // Probe before anything else. Against a v1 server the v2 health route is not
      // a route at all — it falls through to the web SPA and answers 200 with HTML,
      // which used to read as "connected" and then failed on every real request.
      const identity = await probeServer({ baseUrl, directory: connection.directory, auth })
      const client = createClient({
        baseUrl,
        directory: connection.directory,
        auth,
        api: identity.api,
      })

      await client.global.health(CONNECTION_TEST_TIMEOUT_MS)
      result = { ok: true, api: identity.api, serverVersion: identity.version, probeUrl: baseUrl }
      // A successful probe also registers its target in the direct-connect
      // allowlist (resolveBaseUrl side effect). A saved connection keeps it
      // (it will re-register on the next client build anyway); a draft or an
      // unsaved URL edit owns nothing, so release the target it just claimed
      // to keep an abandoned edit from routing through the node.
      if (connection.type === "tailscale" && useTailscale.getState().directMode) {
        const target = directTargetFromUrl(connection.url)
        const saved = get().connections.filter((c) => c.type === "tailscale")
        if (target && !saved.some((c) => directTargetFromUrl(c.url) === target)) {
          void useTailscale.getState().unregisterDirectTarget(target)
        }
      }
    } catch (error) {
      // A failed direct-connect probe left this target registered in the
      // allowlist (resolveBaseUrl registers it as a side effect). Release it
      // so an abandoned or dead target stops routing through the node — but
      // only when NO saved connection owns that target. A saved connection
      // re-tested with its stored URL still owns the target (including the
      // connection being tested itself, whose persisted record counts):
      // unregistering it would permanently break its direct-mode client,
      // because no re-registration path fires while the node stays
      // connected. Drafts (not in the store) and failed URL edits still
      // roll back here.
      if (connection.type === "tailscale" && useTailscale.getState().directMode) {
        const target = directTargetFromUrl(connection.url)
        const saved = get().connections.filter((c) => c.type === "tailscale")
        if (target && !saved.some((c) => directTargetFromUrl(c.url) === target)) {
          void useTailscale.getState().unregisterDirectTarget(target)
        }
      }
      const message = error instanceof Error ? error.message : String(error)
      result = { ok: false, error: message }
    }
    // Relay self-heal: the probe's forward replaced the active tailscale
    // connection's, so its client now points at a dead loopback port and
    // its SSE retries it forever (the node phase never edges, so the
    // connected-edge rebuild never fires). Rebuild the active client
    // against a fresh forward when the probe moved it.
    const ts = useTailscale.getState()
    const active = get().activeConnection
    if (!ts.directMode && active?.type === "tailscale" && (ts.forwardTarget !== before || ts.forwardPort !== beforePort)) {
      // Fire-and-forget: the heal can wait on the node (up to ~60s on a
      // cold connect); the probe result must not block on it. The save
      // path rebuilds the client anyway; this covers the "just testing"
      // case where no save follows.
      void get().reconnectActiveTailscaleClient()
    }
    return result
  },

  updateConnection: async (id, updates, password) => {
    const previous = get().connections.find((c) => c.id === id)
    // Bump before any await so an in-flight cold-start build for the active
    // connection is discarded before it can persist/republish stale data.
    const affectsActive = get().activeConnection?.id === id
    const seq = affectsActive ? ++switchSeq : switchSeq
    // A credential edit can flip the probe's 401/HTML answers (an auth-enabled
    // v1 and a v2-with-auth differ by credential presence), so when the
    // effective auth changes the recorded transport is re-detected.
    const storedPassword = previous ? await SecureStore.getItemAsync(`${PASSWORDS_PREFIX}${id}`) : null
    if (affectsActive && seq !== switchSeq) return
    const authChanged =
      String(updates.username ?? "") !== String(previous?.username ?? "") ||
      (!!password && password !== (storedPassword ?? ""))
    const connections = get().connections.map((c) => {
      if (c.id !== id) return c
      const merged = { ...c, ...updates }
      // A different URL is a different server: drop the recorded probe so the
      // next client build re-detects the transport instead of reusing the
      // previous server's answer.
      if (updates.url !== undefined && updates.url !== c.url) {
        merged.api = undefined
        merged.serverVersion = undefined
      }
      if (authChanged) {
        merged.api = undefined
        merged.serverVersion = undefined
      }
      return merged
    })

    await SecureStore.setItemAsync(CONNECTIONS_KEY, JSON.stringify(connections))

    // Retire the previous direct-connect target from the allowlist when this
    // connection stops owning it. A URL change points it elsewhere, and a type
    // change (tailscale -> local/tunnel/cloud) releases it even when the URL
    // stays the same — otherwise the host:port would keep routing through the
    // embedded node (fail-closed when the node is stopped) for a connection
    // that no longer claims the tunnel. The target re-registers on next use;
    // unregister only when no other connection still points at it.
    if (previous?.type === "tailscale") {
      const updated = connections.find((c) => c.id === id)
      const stillOwns = updated?.type === "tailscale" && updated.url === previous.url
      if (!stillOwns) {
        const oldTarget = directTargetFromUrl(previous.url)
        if (oldTarget && !connections.some((c) => c.id !== id && c.type === "tailscale" && directTargetFromUrl(c.url) === oldTarget)) {
          void useTailscale.getState().unregisterDirectTarget(oldTarget)
        }
      }
    }

    // Persist a new password only when one was entered. The edit form loads the
    // password field blank (passwords aren't read back for security), so an
    // empty value means "keep the existing password", not "clear it". Written
    // before the active-client rebuild below so the rebuilt client picks it up.
    if (password) {
      await SecureStore.setItemAsync(`${PASSWORDS_PREFIX}${id}`, password)
    }

    // If updating active connection, recreate client. The updated fields
    // (url/auth/directory) are already persisted above; rebuild in the
    // background with the same optimistic clear + generation guard as
    // setActiveConnection so the UI shows the new values immediately and no
    // request can ride the stale client.
    if (affectsActive && get().activeConnection?.id === id && seq === switchSeq) {
      const active = connections.find((c) => c.id === id)!
      set({
        connections,
        activeConnection: active,
        switching: true,
        switchingId: id,
        client: null,
        clientBase: null,
        currentProject: null,
        serverHome: null,
        tailscaleConnecting: active.type === "tailscale",
      })
      try {
        const [storedPassword, baseUrl] = await Promise.all([
          SecureStore.getItemAsync(`${PASSWORDS_PREFIX}${id}`),
          withTimeout(resolveBaseUrl(active), SWITCH_BUILD_TIMEOUT_MS),
        ])
        const auth = buildAuth(active.username, storedPassword)
        const { api, resolved } = await resolveApi(active, auth, baseUrl)
        const built = buildClient(baseUrl, active.directory, auth, api)
        if (seq !== switchSeq) return
        if (resolved) await SecureStore.setItemAsync(CONNECTIONS_KEY, JSON.stringify(connections))
        if (seq !== switchSeq) return
        set({
          connections,
          activeConnection: active,
          client: built.client,
          clientBase: built.base,
          currentProject: null,
          serverHome: null,
          switching: false,
          switchingId: null,
          tailscaleConnecting: false,
          error: null,
        })
        void fetchMetadataBehind(built.client, () => get().client === built.client, (proj, home) =>
          set({ currentProject: proj, serverHome: home }),
        )
      } catch (error) {
        if (seq === switchSeq) {
          set({
            switching: false,
            switchingId: null,
            tailscaleConnecting: false,
            error: error instanceof TailscaleUnavailableError ? error.message : "errors.loadConnections",
          })
        }
        // Edits to a tailscale connection are saved even when its tunnel is
        // down; the rebuilt client simply waits for the node to come back.
        if (!(error instanceof TailscaleUnavailableError)) throw error
      }
    } else if (!affectsActive) {
      set({ connections })
    }
  },

  refreshProject: async () => {
    const client = get().client
    if (!client) return

    try {
      const project = await client.project.current()
      set({ currentProject: project })
    } catch {
      set({ currentProject: null })
    }
  },

  clientForDirectory: (directory) => {
    // While a switch rebuild is in flight the client is cleared, but
    // clientBase may still point at the previous connection — minting a
    // directory-scoped client here would route requests to the OLD server.
    if (get().switching) return null
    const base = get().clientBase
    if (!base) return null
    // Reuse current client if directory matches
    const active = get().activeConnection
    if (active?.directory === directory) return get().client
    return createClient({ baseUrl: base.baseUrl, directory, auth: base.auth, api: base.api })
  },

  switchDirectory: async (directory) => {
    const active = get().activeConnection
    if (!active) return
    // Update connection directory and recreate client. Normalize trailing
    // slashes so "/home/user" and "/home/user/" don't diverge (recent-dir
    // duplicates + a mismatched "current directory" highlight).
    const trimmed = directory?.trim()
    const dir = trimmed ? stripTrailingSlash(trimmed) : undefined
    // Fire-and-forget: the rebuild happens in the background (the client is
    // cleared optimistically and the sessions list reloads off the republished
    // client), so the UI never waits on a possibly slow node start here. A
    // build failure is already surfaced through the store's error field.
    void get()
      .updateConnection(active.id, { directory: dir })
      .catch(() => {})
    // Record in recents if it's a real directory
    if (dir) void get().addRecentDirectory(dir)
  },

  addRecentDirectory: async (directory) => {
    const current = get().recentDirectories
    // Normalize trailing slashes so the same dir entered as ".../x" and
    // ".../x/" dedups to one recent-list entry instead of two.
    directory = stripTrailingSlash(directory.trim())
    // Move to front, dedup, cap at MAX
    const updated = [directory, ...current.filter((d) => d !== directory)].slice(0, MAX_RECENT_DIRS)
    set({ recentDirectories: updated })
    await SecureStore.setItemAsync(RECENT_DIRS_KEY, JSON.stringify(updated))
  },

  reconnectActiveTailscaleClient: async () => {
    // The synchronous cold-start build is owned by loadConnections; skip it
    // while that build is publishing so we don't race the initial republish.
    // (A post-load background node wait may still overlap; that overlap is
    // safe — ensureForward is idempotent and the active-id guards below keep
    // both writes consistent — so this guard is a de-dup, not a mutex.)
    // A user-initiated switch rebuild owns the client; skip so the in-flight
    // build isn't racing a separate republish.
    if (get().isLoading || get().switching) return
    const active = get().activeConnection
    if (active?.type !== "tailscale") return
    const seq = switchSeq
    set({ tailscaleConnecting: true })
    try {
      const ts = useTailscale.getState()
      if (!ts.configLoaded) await ts.loadConfig()
      const password = await SecureStore.getItemAsync(`${PASSWORDS_PREFIX}${active.id}`)
      const auth = buildAuth(active.username, password)
      // ensureForward/ensureDirectTarget rebuild the loopback target against
      // the (now connected) node, so the fresh client points at a live port.
      const baseUrl = await resolveBaseUrl(active)
      const current = get().connections.find((c) => c.id === active.id)
      if (
        !current ||
        seq !== switchSeq ||
        get().isLoading ||
        get().switching ||
        current.url !== active.url ||
        current.directory !== active.directory ||
        current.username !== active.username
      ) {
        return
      }
      const { api, resolved } = await resolveApi(current, auth, baseUrl)
      if (seq !== switchSeq || get().isLoading || get().switching) return
      const built = buildClient(baseUrl, current.directory, auth, api)
      if (resolved) {
        await persistProbeFields(
          current,
          () => seq === switchSeq && !get().isLoading && !get().switching && get().activeConnection?.id === active.id,
        )
      }
      if (seq !== switchSeq || get().isLoading || get().switching || get().activeConnection?.id !== active.id) return
      set({
        client: built.client,
        clientBase: built.base,
        currentProject: null,
        serverHome: null,
        tailscaleConnecting: false,
      })
    } catch (error) {
      if (seq !== switchSeq || get().isLoading || get().switching || get().activeConnection?.id !== active.id) return
      // A transient node restart (network switch, background recovery) kills
      // the loopback target before the rebuild below reopens it. Wait for the
      // node to come back once instead of dropping the client and stranding
      // the SSE stream; the tailscale connected-edge rebuild covers the rest.
      if (error instanceof TailscaleUnavailableError) {
        const status = await tailscaleNative()?.status().catch(() => null)
        if (seq !== switchSeq || get().isLoading || get().switching || get().activeConnection?.id !== active.id) return
        if (shouldAwaitNodeRetry(status?.phase)) {
          set({ tailscaleConnecting: true, error: null })
          const connected = await useTailscale.getState().waitForConnected(NODE_CONNECT_WAIT_MS)
          if (seq !== switchSeq || get().isLoading || get().switching || get().activeConnection?.id !== active.id) return
          if (connected && !get().switching) {
            return void get().reconnectActiveTailscaleClient()
          }
        }
      }
      if (seq !== switchSeq || get().isLoading || get().switching || get().activeConnection?.id !== active.id) return
      set({
        client: null,
        clientBase: null,
        tailscaleConnecting: false,
        error: error instanceof TailscaleUnavailableError ? error.message : "errors.loadConnections",
      })
    }
  },

  reprobeActiveClient: async () => {
    // Self-heal for a stale recorded transport. A server upgraded across the
    // v1/v2 boundary keeps the old answer recorded on the connection, so every
    // request goes to the wrong route set. Re-probe ignoring that answer and
    // republish the client when the server still classifies: the SSE
    // reconnect loop re-reads the store's client on its next attempt, so it
    // picks up the corrected transport there.
    if (get().isLoading || get().switching) return
    const active = get().activeConnection
    if (!active) return
    if (reprobeInFlight) return
    reprobeInFlight = true
    const seq = switchSeq
    const matchesActive = (c: ServerConnection | undefined): c is ServerConnection =>
      !!c && c.url === active.url && c.directory === active.directory && c.username === active.username
    try {
      const password = await SecureStore.getItemAsync(`${PASSWORDS_PREFIX}${active.id}`)
      const auth = buildAuth(active.username, password)
      const baseUrl = await resolveBaseUrl(active)
      const current = get().connections.find((c) => c.id === active.id)
      if (!matchesActive(current) || seq !== switchSeq || get().isLoading || get().switching) return
      const prevApi = current.api
      const prevVersion = current.serverVersion
      const previousBase = get().clientBase
      const { api, resolved } = await resolveApi(current, auth, baseUrl, true)
      // Only republish when the probe actually classified the server. A probe
      // that failed (server down, blip) must keep the current client — the
      // reconnect backoff continues as usual (see the catch below). Guarding
      // on `resolved` (not `api`) matters: a recorded v1/v2 answer is truthy
      // even when the re-probe failed, and republishing on it would churn the
      // SSE stream during an outage for no transport improvement.
      if (!resolved) return
      if (seq !== switchSeq || get().isLoading || get().switching || get().activeConnection?.id !== active.id) return
      const latest = get().connections.find((c) => c.id === active.id)
      if (!matchesActive(latest)) return
      // Re-resolve after the probe: a relay forward may have been reopened on
      // a new loopback port while the HTTP probes were in flight.
      const finalBaseUrl = await resolveBaseUrl(active)
      if (seq !== switchSeq || get().isLoading || get().switching || get().activeConnection?.id !== active.id) return
      const latestAfterResolve = get().connections.find((c) => c.id === active.id)
      if (!matchesActive(latestAfterResolve)) return
      // A changed transport OR a changed resolved base URL (a relay forward
      // reopened on a new loopback port) needs a fresh client. Only skip when
      // the current client already points at the same transport and address.
      const sameBase = finalBaseUrl === previousBase?.baseUrl && api === (previousBase?.api ?? "v2")
      const transportChanged = api !== prevApi || !sameBase
      const versionChanged = current.serverVersion !== prevVersion
      if (!transportChanged && !versionChanged) return
      let persistSeq = seq
      if (transportChanged) {
        // Claim a new generation before publishing so an in-flight tailscale
        // rebuild cannot overwrite this client after us.
        persistSeq = ++switchSeq
        const built = buildClient(finalBaseUrl, latestAfterResolve.directory, auth, api)
        // Publish first (SSE starts off the client reference), metadata lands
        // behind it, same split as the cold-start path (#189).
        set({
          client: built.client,
          clientBase: built.base,
          currentProject: null,
          serverHome: null,
          tailscaleConnecting: false,
        })
        void fetchMetadataBehind(built.client, () => get().client === built.client, (proj, home) =>
          set({ currentProject: proj, serverHome: home }),
        )
      }
      // The probe rewrote the live record; persist the corrected transport so
      // the next launch doesn't reuse the stale answer. Reuse the guarded
      // merge helper so an edit made during the async write is never rolled
      // back or grafted with the old server's transport.
      if (current.api !== prevApi || current.serverVersion !== prevVersion) {
        await persistProbeFields(current, () => {
          if (persistSeq !== switchSeq || get().isLoading || get().switching) return false
          if (get().activeConnection?.id !== active.id) return false
          return matchesActive(get().connections.find((c) => c.id === active.id))
        })
      }
    } catch {
      // Probe failed (server down, network blip): keep the current client; the
      // reconnect backoff continues as usual.
    } finally {
      reprobeInFlight = false
    }
  },
}))

// Bring the embedded node back up on the active tailscale connection without a
// full reload: the disconnect banner's "reconnect" and the foreground refresh
// start the node but leave the app's client pointing at the forward that died
// with it. Rebuilding on the connected transition covers both the banner path
// and a background teardown, and is safe to run repeatedly (the guards above
// make it a no-op when nothing is active or a load is in flight).
useTailscale.subscribe((ts, prev) => {
  if (ts.phase !== "connected" || prev.phase === "connected") return
  void useConnections.getState().reconnectActiveTailscaleClient()
})

// A network-switch node restart happens entirely natively: the store's phase
// can sit at "connected" the whole time (it only re-reads status on a poll),
// so the phase-edge subscription above never fires and the loopback target
// dies silently. The native side emits this after such a restart; rebuild the
// active client against a fresh target immediately instead of waiting on the
// SSE reconnect backoff.
const tsModule = tailscaleNative()
if (tsModule) {
  new NativeEventEmitter(tsModule as unknown as NativeModule).addListener("tailscaleStatusChanged", () => {
    void useConnections.getState().reconnectActiveTailscaleClient()
  })
}
