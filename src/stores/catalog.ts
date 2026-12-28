import { create } from "zustand"
import { useConnections } from "./connections"
import type { Agent, Command } from "../lib/sdk"
import { chooseModelSelection } from "../lib/model-selection"
import { log } from "../lib/logbuffer"

export interface ProviderModel {
  id: string
  name: string
  reasoning: boolean
  attachment: boolean
  limit?: { context: number; output: number }
  variants?: Record<string, { reasoningEffort?: string }>
}

export interface Provider {
  id: string
  name: string
  connected: boolean
  models: ProviderModel[]
}

interface ModelSelection {
  providerID: string
  modelID: string
}

function sameModel(left: ModelSelection | null, right: ModelSelection | null) {
  return left?.providerID === right?.providerID && left?.modelID === right?.modelID
}

interface CatalogState {
  agents: Agent[]
  commands: Command[]
  providers: Provider[]
  defaults: Record<string, string>
  // Current selections
  agent: string // agent name, e.g. "build"
  model: ModelSelection | null
  variant: string | null // model variant for reasoning effort (e.g. "low", "medium", "high")
  loaded: boolean

  // Actions
  load: (directory?: string) => Promise<void>
  setAgent: (name: string) => void
  setModel: (selection: ModelSelection | null) => void
  setVariant: (variant: string | null) => void
  cycleAgent: (direction?: 1 | -1) => void
}

// Single in-flight guard, keyed by directory + connection identity:
// concurrent load() calls for the SAME target (app start, tab screen,
// session-screen fallback) share one request round instead of
// triple-firing. The identity half matters when the active connection
// switches mid-flight: joining the old connection's request would await
// (and then publish) the previous server's catalog. A load for a
// different directory or connection still runs in parallel so project
// switches re-fetch promptly.
let loadInflight: Promise<void> | null = null
let loadInflightKey = ""
// Monotonic sequence for newly started (non-joined) load rounds. Only the
// latest round may publish/cache/schedule a retry, so a slow round for an old
// directory/connection cannot overwrite the newer target after switching.
let loadSeq = 0
// Directory key -> connection identity that the data was fetched against.
// Lets repeated load() calls for the same target (app start, tab screen
// focus, session-screen focus) skip the round-trip and stop clobbering each
// other's agent/model selection. The identity changes whenever the wire
// target changes — activating a connection bumps lastConnected, and
// switchDirectory / connection edits (url, directory) rewrite the record —
// so cached entries self-invalidate.
const cachedAs = new Map<string, string>()
// Identity that last published a catalog round. Lets a partial round from a
// NEW connection drop the old connection's failed sections instead of mixing
// two servers' agents/commands/providers in the global store.
let publishedIdentity: string | null = null

// Per-fetch outcome: a catalog fetch that throws (network blip, server busy,
// a transient 401) must NOT be cached as an empty catalog — the previous
// behaviour recorded `cachedAs` after a swallowed failure, so one transient
// miss left the commands/agents empty for the life of that connection.
// The error is retained so the failed-sections log can name what failed.
async function fetchCatalog<T>(fetch: () => Promise<T>): Promise<{ ok: boolean; value: T | null; error?: unknown }> {
  try {
    return { ok: true, value: await fetch() }
  } catch (error) {
    return { ok: false, value: null, error }
  }
}

// logbuffer JSON.stringifies non-strings, and JSON.stringify(Error) is "{}" —
// unwrap the message so diagnostics carry the actual cause.
function errorMessage(error: unknown): string | undefined {
  if (error instanceof Error) return error.message
  return typeof error === "string" ? error : undefined
}

// A transient failure must not leave the pickers empty until the user
// re-enters the screen. After an all-or-nothing abort, schedule ONE bounded
// retry for the same directory + identity so a network blip self-heals. The
// per-key quota resets on the next user-triggered load() (retrying=false), so
// a persistent server problem cannot loop forever, while a later focus/load()
// still gets a fresh retry budget — the timer callback consumes the quota
// (retrying=true) instead of leaking it, so the second failure does not
// silently disable retries for the rest of the app's life.
const CATALOG_RETRY_DELAY_MS = 2000
const CATALOG_RETRY_LIMIT = 1
let retryTimer: ReturnType<typeof setTimeout> | null = null
let retryKey = ""
let retrying = false
const retryAttemptsByKey = new Map<string, number>()

function scheduleCatalogRetry(key: string, directory: string | undefined, seq: number) {
  // Quota check first: a key that already exhausted its retry budget must
  // not preempt another directory's pending retry, and must not queue.
  const attempts = retryAttemptsByKey.get(key) ?? 0
  if (attempts >= CATALOG_RETRY_LIMIT) return
  if (retryTimer && retryKey === key) return
  if (retryTimer) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
  retryAttemptsByKey.set(key, attempts + 1)
  retryKey = key
  retryTimer = setTimeout(() => {
    retryTimer = null
    retryKey = ""
    // Drop the retry when a newer load round started (project/connection
    // switch) or the active wire target no longer matches the failed one.
    const active = useConnections.getState().activeConnection
    const currentKey = `${catalogIdentity(active)}\n${directory ?? ""}`
    if (seq !== loadSeq || currentKey !== key) {
      retryAttemptsByKey.delete(key)
      return
    }
    retrying = true
    void useCatalog
      .getState()
      .load(directory)
      .finally(() => {
        retrying = false
      })
  }, CATALOG_RETRY_DELAY_MS)
}

function clearCatalogRetry(key: string) {
  // Only clear the timer this key owns: a concurrent directory's pending
  // retry must survive a successful load for a different directory.
  if (retryTimer && retryKey === key) {
    clearTimeout(retryTimer)
    retryTimer = null
    retryKey = ""
  }
  retryAttemptsByKey.delete(key)
}

// The wire-target identity a catalog depends on (server URL, credential
// identity, recorded API flavor). Shared by the cache slot and the
// in-flight guard so both key on exactly the same thing.
function catalogIdentity(
  active: { id: string; url: string; directory?: string; username?: string; api?: string } | null | undefined,
): string {
  return active
    ? `${active.id}:${active.url}:${active.directory ?? ""}:${active.username ?? ""}:${active.api ?? ""}`
    : ""
}

export const useCatalog = create<CatalogState>((set, get) => ({
  agents: [],
  commands: [],
  providers: [],
  defaults: {},
  agent: "",
  model: null,
  variant: null,
  loaded: false,

  load: async (directory) => {
    const key = directory ?? ""
    const connState = useConnections.getState()
    const active = connState.activeConnection
    // Identity keys the cache on what the catalog actually depends on: the
    // server (url), the project scope (directory), and the credential
    // identity (username). `lastConnected` is deliberately excluded — a
    // switch back to the same server must reuse the already-fetched catalog
    // instead of re-fetching 3 payloads. Trade-off: a server-side catalog
    // change (new model/proxy) needs a re-enter or a pull-to-refresh to show
    // up; acceptable, since the catalog only feeds the composer pickers.
    const identity = catalogIdentity(active)
    const flightKey = `${identity}\n${key}`
    // A user- or focus-triggered load (not the auto-retry timer) starts a
    // fresh retry budget for this directory: after a previous failure the
    // pickers may still be empty, and the user's next entry must be allowed
    // to try again rather than being silently throttled by the old quota.
    // Clear the quota and any pending timer for the same flightKey, so a
    // superseded timer cannot extend the budget past the limit.
    if (!retrying) clearCatalogRetry(flightKey)
    if (identity && cachedAs.get(key) === identity) {
      // A cached target is still a newer navigation target: bump the
      // sequence so an in-flight/retrying round for the previous directory
      // cannot publish over it later. Drop the now-stale in-flight slot too
      // so a later load() for that old target starts fresh instead of joining
      // a round guaranteed to be discarded.
      loadSeq++
      loadInflight = null
      loadInflightKey = ""
      return
    }
    const inflight = loadInflight
    if (inflight && loadInflightKey === flightKey) return inflight
    const client = directory
      ? (connState.clientForDirectory(directory) ?? connState.client)
      : connState.client
    if (!client) return
    const seq = ++loadSeq
    const next = (async () => {
      const [agentsR, commandsR, providersR] = await Promise.all([
        fetchCatalog(() => client.agent.list()),
        fetchCatalog(() => client.command.list()),
        fetchCatalog(() => client.provider.list()),
      ])

      // Each list publishes independently: a v2 server that fails or lacks one
      // endpoint (e.g. /api/command, or /api/model/default inside provider
      // list) must not blank the models, variants or commands that did load.
      // The failed section keeps its previous data and retries on its own.
      const failed = [
        agentsR.ok ? null : "agent.list",
        commandsR.ok ? null : "command.list",
        providersR.ok ? null : "provider.list",
      ].filter(Boolean) as string[]

      // A newer round started, or the connection switched while the fetches
      // were in flight: publishing the previous server/directory's catalog
      // (and caching it under the wrong identity) would cross-wire the
      // pickers. Drop the round instead — the newer load() owns publishing.
      if (seq !== loadSeq) return
      if (catalogIdentity(useConnections.getState().activeConnection) !== identity) return

      if (failed.length > 0) {
        // logbuffer JSON.stringifies non-strings, and JSON.stringify(Error)
        // is "{}" — unwrap each message so diagnostics carry the real cause.
        const errors = {
          ...(agentsR.ok ? {} : { agent: errorMessage(agentsR.error) }),
          ...(commandsR.ok ? {} : { command: errorMessage(commandsR.error) }),
          ...(providersR.ok ? {} : { provider: errorMessage(providersR.error) }),
        }
        log.warn("Catalog", "load failed for some sections; keeping previous data", { failed, key, identity, errors })
      }

      const visible = agentsR.ok
        ? (Array.isArray(agentsR.value) ? agentsR.value : []).filter((a) => !a.hidden)
        : null

      // Parse provider response: { all: [...], default: {...}, connected: [...] }
      const raw = providersR.ok ? providersR.value : null
      const connected = new Set(Array.isArray(raw?.connected) ? raw.connected : [])
      const defaults = raw?.default || {}
      const providers: Provider[] | null = providersR.ok
        ? Array.isArray(raw?.all)
          ? raw.all
              .filter((p) => connected.has(p.id))
              .map((p) => ({
                id: p.id,
                name: p.name || p.id,
                connected: connected.has(p.id),
                models: Object.values(p.models || {})
                  .filter((m) => m.status !== "deprecated")
                  .map((m) => ({
                    id: m.id,
                    name: m.name || m.id,
                    reasoning: m.reasoning ?? false,
                    attachment: m.attachment ?? false,
                    limit: m.limit,
                    variants: m.variants,
                  })),
              }))
              .filter((p) => p.models.length > 0)
          : []
        : null

      const anyOk = visible !== null || commandsR.ok || providers !== null
      if (anyOk) {
        const stale = publishedIdentity !== null && publishedIdentity !== identity
        set((state) => {
          const next: Partial<CatalogState> = {}
          if (failed.length === 0) next.loaded = true
          if (visible !== null) {
            const current = state.agent
            // Reset a stale agent that doesn't exist in this project (e.g.
            // after switching projects) instead of keeping a name the server
            // will reject.
            next.agents = visible
            next.agent = current && visible.some((a) => a.name === current) ? current : visible[0]?.name || ""
          } else if (stale) {
            next.agents = []
            next.agent = ""
          }
          if (commandsR.ok) {
            next.commands = Array.isArray(commandsR.value) ? commandsR.value : []
          } else if (stale) {
            next.commands = []
          }
          if (providers !== null) {
            // Default model: keep valid existing selection; otherwise let the
            // server decide. Agent model is kept as the last-resort fallback.
            const defaultAgent = (visible ?? state.agents)[0]
            const model = chooseModelSelection({
              providers,
              defaults,
              existing: state.model,
              agentModel: defaultAgent?.model || null,
            })
            next.providers = providers
            next.defaults = defaults
            next.model = model
            next.variant = sameModel(state.model, model) ? state.variant : null
          } else if (stale) {
            // Never show the previous connection's models under the new one.
            next.providers = []
            next.defaults = {}
            next.model = null
            next.variant = null
          }
          return next
        })
        publishedIdentity = identity
        // The store holds only the latest target's catalog, so the cache may
        // only claim that target (and only after the set below succeeds).
        cachedAs.clear()
      }

      if (failed.length === 0) {
        // Record after (not before) the fetch completes so a broken client or
        // aborted round-trip is never treated as "already loaded".
        cachedAs.set(key, identity)
        // A successful publish retires any pending failure retry for this
        // wire target (a concurrent directory's pending retry is left intact).
        clearCatalogRetry(flightKey)
      } else {
        scheduleCatalogRetry(flightKey, directory, seq)
      }
    })()
    loadInflight = next
    loadInflightKey = flightKey
    try {
      await next
    } finally {
      // Only clear when this promise is still the tracked one: a load for a
      // different directory may have replaced it while we were awaiting.
      if (loadInflight === next) loadInflight = null
    }
  },

  setAgent: (name) => {
    const match = get().agents.find((a) => a.name === name)
    if (!match) return
    const model = match.model || get().model
    set((state) => ({
      agent: name,
      model,
      variant: sameModel(state.model, model) ? state.variant : null,
    }))
  },

  setModel: (selection) =>
    set((state) => ({
      model: selection,
      variant: sameModel(state.model, selection) ? state.variant : null,
    })),

  setVariant: (variant) => set({ variant }),

  cycleAgent: (direction = 1) => {
    const { agents, agent } = get()
    const primary = agents.filter((a) => a.mode === "primary" || a.mode === "all")
    if (primary.length < 2) return
    const idx = primary.findIndex((a) => a.name === agent)
    const next = (idx + direction + primary.length) % primary.length
    get().setAgent(primary[next].name)
  },
}))
