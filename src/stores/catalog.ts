import { create } from "zustand"
import { useConnections } from "./connections"
import type { Agent, Command } from "../lib/sdk"
import { chooseModelSelection } from "../lib/model-selection"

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
// Directory key -> connection identity that the data was fetched against.
// Lets repeated load() calls for the same target (app start, tab screen
// focus, session-screen focus) skip the round-trip and stop clobbering each
// other's agent/model selection. The identity changes whenever the wire
// target changes — activating a connection bumps lastConnected, and
// switchDirectory / connection edits (url, directory) rewrite the record —
// so cached entries self-invalidate.
const cachedAs = new Map<string, string>()

// Per-fetch outcome: a catalog fetch that throws (network blip, server busy,
// a transient 401) must NOT be cached as an empty catalog — the previous
// behaviour recorded `cachedAs` after a swallowed failure, so one transient
// miss left the commands/agents empty for the life of that connection.
async function fetchCatalog<T>(fetch: () => Promise<T>): Promise<{ ok: boolean; value: T | null }> {
  try {
    return { ok: true, value: await fetch() }
  } catch {
    return { ok: false, value: null }
  }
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
    if (identity && cachedAs.get(key) === identity) return
    const flightKey = `${identity}\n${key}`
    const inflight = loadInflight
    if (inflight && loadInflightKey === flightKey) return inflight
    const next = (async () => {
      const client = directory
        ? (connState.clientForDirectory(directory) ?? connState.client)
        : connState.client
      if (!client) return

      const [agentsR, commandsR, providersR] = await Promise.all([
        fetchCatalog(() => client.agent.list()),
        fetchCatalog(() => client.command.list()),
        fetchCatalog(() => client.provider.list()),
      ])

      // All-or-nothing: keep the previously loaded data (if any) and leave
      // the cache slot unset so the next load() retries. A partial success
      // would mix a stale agents list with a fresh providers one.
      if (!agentsR.ok || !commandsR.ok || !providersR.ok) return

      // The connection may have switched while the fetches were in flight;
      // publishing the previous server's catalog (and caching it under the
      // new identity's directory key) would cross-wire the pickers. Drop
      // the round instead — the new connection's own load() is running.
      if (catalogIdentity(useConnections.getState().activeConnection) !== identity) return

      const agents = Array.isArray(agentsR.value) ? agentsR.value : []
      const commands = Array.isArray(commandsR.value) ? commandsR.value : []

      // Parse provider response: { all: [...], default: {...}, connected: [...] }
      const raw = providersR.value
      const connected = new Set(Array.isArray(raw?.connected) ? raw.connected : [])
      const defaults = raw?.default || {}
      const providers: Provider[] = Array.isArray(raw?.all)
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

      // Filter out hidden agents
      const visible = agents.filter((a) => !a.hidden)

      // Default agent
      const current = get().agent
      // Reset a stale agent that doesn't exist in this project (e.g. after
      // switching projects) instead of keeping a name the server will reject.
      const agent = current && visible.some((a) => a.name === current) ? current : visible[0]?.name || ""

      // Default model: keep valid existing selection; otherwise prefer connected
      // provider defaults, then first connected model; agent model is last fallback.
      const existing = get().model
      const defaultAgent = visible[0]
      const model = chooseModelSelection({
        providers,
        defaults,
        existing,
        agentModel: defaultAgent?.model || null,
      })

      set((state) => ({
        agents: visible,
        commands,
        providers,
        defaults,
        agent,
        model,
        variant: sameModel(state.model, model) ? state.variant : null,
        loaded: true,
      }))
      // Record after (not before) the fetch completes so a broken client or
      // aborted round-trip is never treated as "already loaded".
      cachedAs.set(key, identity)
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
