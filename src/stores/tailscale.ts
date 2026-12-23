import { create } from "zustand"
import * as SecureStore from "expo-secure-store"
import i18n from "../lib/i18n/config"
import { directTargetFromUrl } from "../lib/direct-target"
import {
  tailscaleNative,
  TAILSCALE_STORAGE_KEYS,
  type TailscalePhase,
  type TailscaleStatus,
} from "../lib/tailscale"
import { autoRetryAllowed, canStart, controlUrlGate, pollUntilConnected } from "../lib/tailscale-policy"
import { isInsecureControlUrl, isValidControlUrl } from "../lib/control-url"

export interface TailscaleConfig {
  controlUrl: string
  authKey: string
  hostname: string
  // Register as an ephemeral node: the device leaves the tailnet shortly
  // after going offline instead of persisting. Keep false for keyless
  // enrollments, which would need re-approval on every start.
  ephemeral: boolean
  // Direct-connect mode: the app talks to the server URL directly and the
  // native network stack routes registered targets through the embedded
  // node, skipping the per-target loopback relays. Experimental; applies
  // when the node starts.
  directMode: boolean
}

interface TailscaleState {
  phase: TailscalePhase
  hostname: string
  ipv4: string
  ipv6: string
  error: string
  // Approval link while a keyless enrollment is pending; empty otherwise.
  loginUrl: string
  // Persisted identity config (SecureStore)
  controlUrl: string
  authKey: string
  deviceName: string
  configLoaded: boolean
  // Escape hatch for plaintext (http://) control servers. Default false:
  // insecure URLs are rejected outright until the user opts in.
  allowInsecureControl: boolean
  // Ephemeral node registration (see TailscaleConfig). Default false.
  ephemeral: boolean
  // Direct-connect mode (see TailscaleConfig). Default false: every
  // tailscale connection keeps using its per-target loopback relay.
  directMode: boolean
  // Active loopback forward to the opencode server
  forwardId: string | null
  forwardPort: number | null
  forwardTarget: string | null
  // Live loopback port of the direct-mode SOCKS5 listener (0 = down);
  // surfaced so a dead listener is diagnosable instead of silent.
  socksPort: number
  // Start/stop in flight
  busy: boolean

  loadConfig: () => Promise<void>
  saveConfig: (config: TailscaleConfig) => Promise<void>
  setAllowInsecureControl: (value: boolean) => Promise<void>
  refresh: () => Promise<void>
  start: () => Promise<boolean>
  stop: () => Promise<void>
  // Forget the enrolled node identity on disk and clear the stored auth key;
  // the next start performs a fresh enrollment.
  resetIdentity: () => Promise<void>
  // Ensure the node is connected and a loopback forward points at targetUrl.
  // Returns the local proxy port, or null when unavailable (not configured,
  // native module missing, or start failed). Starts the node automatically.
  ensureForward: (targetUrl: string) => Promise<number | null>
  // Direct-connect counterpart: ensure the node is connected and register
  // targetUrl in the native allowlist. True when the target may be reached
  // through the embedded node.
  ensureDirectTarget: (targetUrl: string) => Promise<boolean>
  // Release a direct-connect target from the native allowlist. Serialized
  // with registrations so an unregister can never land after (and erase) a
  // later register of the same target.
  unregisterDirectTarget: (target: string) => Promise<void>
  // Observe the node until it reports connected (bounded wait). Never starts
  // or stops anything — a failed control connection is not retried here, the
  // caller decides what to do with the answer. False on timeout, error or a
  // user-driven stop while waiting.
  waitForConnected: (timeoutMs: number) => Promise<boolean>
  // Stop the active loopback forward, if any. Used when the app switches to a
  // connection that does not ride the embedded node.
  releaseForward: () => Promise<void>
}

function randomDeviceName(): string {
  return `opencode-${Math.random().toString(36).slice(2, 6)}`
}

// Serialize ALL mutating ops (ensureForward / ensureDirectTarget /
// unregisterDirectTarget / start / stop / releaseForward)
// so concurrent client builds can neither create duplicate loopback forwards
// nor race a user-triggered stop/reconfigure mid-flight.
let opChain: Promise<unknown> = Promise.resolve()

// Timestamp of the last failed AUTOMATIC start attempt (the ensureForward
// path). Navigation-triggered client builds must not stack another blocking
// connect onto every build while the tailnet is down; user-initiated starts
// reset it so the banner/settings button always retries immediately.
let lastAutoFailAt = 0

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = opChain.then(task)
  opChain = run.then(
    () => {},
    () => {},
  )
  return run
}

// Raw (unserialized) implementations — call these from inside the chain only.
// Public start()/stop() wrap them with enqueue(); calling the public versions
// from within a chained task would deadlock on itself.

async function doStart(): Promise<boolean> {
  const native = tailscaleNative()
  if (!native) {
    useTailscale.setState({ phase: "error", error: i18n.t("settings.tailscale.page.errors.moduleUnavailable") })
    return false
  }
  // An enrollment or connect attempt is already in flight; a second start
  // would tear it down and reset the approval window. Status polling drives
  // the UI instead.
  if (!canStart(useTailscale.getState().phase)) return false
  const { controlUrl, authKey, deviceName, allowInsecureControl, ephemeral } = useTailscale.getState()
  // Both may be empty: with neither set the node targets the official
  // Tailscale coordination server and enrolls interactively.
  if (controlUrl && !isValidControlUrl(controlUrl)) {
    useTailscale.setState({ phase: "error", error: i18n.t("settings.tailscale.page.invalidControlUrl") })
    return false
  }
  // Default-deny for plaintext control servers on EVERY start path, not just
  // the settings page: auto-starts via ensureForward must honor the consent
  // flag too. With consent granted there is no interactive step on reconnect,
  // so the stored URL is used as-is.
  if (controlUrl && controlUrlGate(isInsecureControlUrl(controlUrl), allowInsecureControl) === "block") {
    useTailscale.setState({ phase: "error", error: i18n.t("settings.tailscale.page.insecureControlBlockedMessage") })
    return false
  }
  // Starting (re)creates the node: any existing loopback forward dies with
  // the old node. Drop the stale forward state and release the old listener
  // explicitly so it cannot leak when the native side skips the rebuild.
  const staleForwardId = useTailscale.getState().forwardId
  useTailscale.setState({ forwardId: null, forwardPort: null, forwardTarget: null })
  if (staleForwardId) void native.stopForward(staleForwardId).catch(() => {})
  useTailscale.setState({ busy: true, error: "" })
  try {
    // Sync the routing switch before the node comes up, so the very first
    // request after connect already follows the chosen mode.
    await native.setDirectMode(useTailscale.getState().directMode)
    // Both the auth-key connect and the keyless enrollment can block the
    // native call for up to a minute (auth key) or minutes (approval window).
    // Fire and forget so the serial op chain stays free — status polling and
    // waitForConnected observe progress, and a user stop() can cancel the
    // attempt instead of queueing behind it. Flip the phase optimistically so
    // a rapid double-tap hits the canStart gate before the first native call
    // even lands.
    useTailscale.setState({ phase: "connecting", error: "" })
    void native
      .start(controlUrl, authKey, deviceName, ephemeral)
      .then((status) => {
        useTailscale.setState(applyStatus(status))
      })
      .catch(() => {
        // Surface the native side's final state (error or stopped) instead of
        // the raw rejection text.
        void useTailscale.getState().refresh().catch(() => {})
      })
    return true
  } catch (error) {
    useTailscale.setState({ phase: "error", error: error instanceof Error ? error.message : String(error) })
    return false
  } finally {
    useTailscale.setState({ busy: false })
  }
}

async function doStop(): Promise<void> {
  const native = tailscaleNative()
  if (!native) return
  useTailscale.setState({ busy: true })
  try {
    const status = await native.stop()
    useTailscale.setState(applyStatus(status))
    useTailscale.setState({ forwardId: null, forwardPort: null, forwardTarget: null })
  } catch (error) {
    useTailscale.setState({ error: error instanceof Error ? error.message : String(error) })
  } finally {
    useTailscale.setState({ busy: false })
  }
}

async function doResetIdentity(): Promise<void> {
  const native = tailscaleNative()
  if (!native) return
  useTailscale.setState({ busy: true })
  try {
    // The native side closes the node and deletes the enrolled identity; only
    // then is it safe to clear the stored auth key.
    const status = await native.reset()
    useTailscale.setState(applyStatus(status))
    await SecureStore.deleteItemAsync(TAILSCALE_STORAGE_KEYS.authKey)
    useTailscale.setState({
      authKey: "",
      forwardId: null,
      forwardPort: null,
      forwardTarget: null,
      socksPort: 0,
    })
  } catch (error) {
    useTailscale.setState({ error: error instanceof Error ? error.message : String(error) })
  } finally {
    useTailscale.setState({ busy: false })
  }
}

async function doReleaseForward(): Promise<void> {
  const native = tailscaleNative()
  if (!native) return
  const { forwardId } = useTailscale.getState()
  if (!forwardId) return
  await native.stopForward(forwardId).catch(() => {})
  useTailscale.setState({ forwardId: null, forwardPort: null, forwardTarget: null })
}

// Shared first half of ensureForward/ensureDirectTarget: make sure the node
// is connected, auto-starting it when configured. Returns false while an
// enrollment is pending, during the auto-retry cooldown, or when the node
// could not be brought up.
async function ensureNodeConnected(): Promise<boolean> {
  const native = tailscaleNative()
  if (!native) return false
  let status = await native.status().catch(() => null)
  // Keep the store (and every banner/settings readout) on the native side's
  // real phase — the cold-start window spends a while in "connecting" and the
  // UI must not keep claiming "new" meanwhile.
  if (status) useTailscale.setState(applyStatus(status))
  if (!status || status.phase !== "connected") {
    // An enrollment or connect attempt is already in flight; let it finish
    // (status polling drives the UI) instead of stacking another start.
    if (status?.phase === "connecting") return false
    if (!autoRetryAllowed(lastAutoFailAt, Date.now())) return false
    const ok = await doStart()
    if (!ok) {
      lastAutoFailAt = Date.now()
      return false
    }
    status = await native.status().catch(() => null)
    if (status) useTailscale.setState(applyStatus(status))
    if (!status || status.phase !== "connected") {
      // Covers a failed connect as well as a keyless enrollment still inside
      // its approval window (which neither mode can serve yet anyway).
      lastAutoFailAt = Date.now()
      return false
    }
  }
  return true
}

async function doEnsureForward(targetUrl: string): Promise<number | null> {
  const native = tailscaleNative()
  if (!native) return null
  if (!(await ensureNodeConnected())) return null
  // Reuse the existing forward only when THIS forward is still registered. A
  // forward whose accept loop died (or that vanished with a restarted node)
  // would otherwise be served from stale store state forever; counting all
  // forwards is not enough when unrelated pipes survive.
  const state = useTailscale.getState()
  if (state.forwardTarget === targetUrl && state.forwardPort && state.forwardId) {
    const forwardAlive = await native.isForwardAlive(state.forwardId).catch(() => false)
    if (forwardAlive) return state.forwardPort
  }
  // The store owns the node's only forward: retire everything (including any
  // leftover from a dev-time reload) before opening the one we need, and drop
  // the stale ids from the state so a failed open cannot leave a dead port
  // behind.
  await native.stopAllForwards().catch(() => {})
  useTailscale.setState({ forwardId: null, forwardPort: null, forwardTarget: null })
  try {
    const forward = await native.forward(targetUrl)
    useTailscale.setState({ forwardId: forward.id, forwardPort: forward.port, forwardTarget: targetUrl })
    return forward.port
  } catch (error) {
    useTailscale.setState({ error: error instanceof Error ? error.message : String(error) })
    return null
  }
}

async function doEnsureDirectTarget(targetUrl: string): Promise<boolean> {
  const native = tailscaleNative()
  if (!native) return false
  if (!(await ensureNodeConnected())) return false
  const target = directTargetFromUrl(targetUrl)
  if (!target) return false
  // Registered before the first request rides this connection: the native
  // selector only routes targets that are on the allowlist. A failed
  // registration must fail closed — returning true here would send the
  // request straight to an untunneled URL.
  try {
    await native.registerDirectHost(target)
  } catch {
    return false
  }
  // The listener is started at node start; a one-off bind failure there
  // must not silently strand direct mode until the next restart. The
  // native call is an idempotent no-op while a listener is live.
  const port = await native.ensureDirectProxy().catch(() => 0)
  useTailscale.setState({ socksPort: port })
  // The mode may have flipped while registering (saveConfig), and a dead
  // listener leaves this registration useless: both fail closed and
  // release the just-registered target rather than leave it claimed.
  if (port === 0 || !useTailscale.getState().directMode) {
    await native.unregisterDirectHost(target).catch(() => {})
    return false
  }
  return true
}

async function doUnregisterDirectTarget(target: string): Promise<void> {
  const native = tailscaleNative()
  if (!native) return
  // Best-effort: a failed release leaves a dormant allowlist entry (routed
  // through a stopped node it fails closed); never throw into callers that
  // fire this out of band of a client build.
  await native.unregisterDirectHost(target).catch(() => {})
}

function applyStatus(status: TailscaleStatus) {
  return {
    phase: status.phase,
    hostname: status.hostname,
    ipv4: status.addresses?.ipv4 ?? "",
    ipv6: status.addresses?.ipv6 ?? "",
    error: status.error ?? "",
    loginUrl: status.loginUrl ?? "",
    socksPort: status.socksPort ?? 0,
  }
}

export const useTailscale = create<TailscaleState>((set) => ({
  phase: "new",
  hostname: "",
  ipv4: "",
  ipv6: "",
  error: "",
  loginUrl: "",
  controlUrl: "",
  authKey: "",
  deviceName: "",
  configLoaded: false,
  allowInsecureControl: false,
  ephemeral: false,
  directMode: false,
  forwardId: null,
  forwardPort: null,
  forwardTarget: null,
  socksPort: 0,
  busy: false,

  loadConfig: async () => {
    const [controlUrl, authKey, hostname, allowInsecureControl, ephemeral, directMode] = await Promise.all([
      SecureStore.getItemAsync(TAILSCALE_STORAGE_KEYS.controlUrl),
      SecureStore.getItemAsync(TAILSCALE_STORAGE_KEYS.authKey),
      SecureStore.getItemAsync(TAILSCALE_STORAGE_KEYS.hostname),
      SecureStore.getItemAsync(TAILSCALE_STORAGE_KEYS.allowInsecureControl),
      SecureStore.getItemAsync(TAILSCALE_STORAGE_KEYS.ephemeral),
      SecureStore.getItemAsync(TAILSCALE_STORAGE_KEYS.directMode),
    ])
    set({
      controlUrl: controlUrl ?? "",
      authKey: authKey ?? "",
      deviceName: hostname ?? "",
      allowInsecureControl: allowInsecureControl === "true",
      ephemeral: ephemeral === "true",
      directMode: directMode === "true",
      configLoaded: true,
    })
  },

  setAllowInsecureControl: async (value) => {
    await SecureStore.setItemAsync(TAILSCALE_STORAGE_KEYS.allowInsecureControl, value ? "true" : "false")
    set({ allowInsecureControl: value })
  },

  saveConfig: async (config) => {
    const deviceName = config.hostname.trim() || randomDeviceName()
    await Promise.all([
      SecureStore.setItemAsync(TAILSCALE_STORAGE_KEYS.controlUrl, config.controlUrl.trim()),
      SecureStore.setItemAsync(TAILSCALE_STORAGE_KEYS.authKey, config.authKey.trim()),
      SecureStore.setItemAsync(TAILSCALE_STORAGE_KEYS.hostname, deviceName),
      SecureStore.setItemAsync(TAILSCALE_STORAGE_KEYS.ephemeral, config.ephemeral ? "true" : "false"),
      SecureStore.setItemAsync(TAILSCALE_STORAGE_KEYS.directMode, config.directMode ? "true" : "false"),
    ])
    set({
      controlUrl: config.controlUrl.trim(),
      authKey: config.authKey.trim(),
      deviceName,
      ephemeral: config.ephemeral,
      directMode: config.directMode,
    })
    // Sync the native routing switch immediately so the store flag and the
    // selector can never disagree — but only while the node is down:
    // flipping it under a live node would strand its in-flight clients on
    // the wrong routing (doStart re-syncs on every start anyway).
    const phase = useTailscale.getState().phase
    if (phase !== "connected" && phase !== "connecting") {
      await tailscaleNative()?.setDirectMode(config.directMode).catch(() => {})
    }
  },

  refresh: async () => {
    const native = tailscaleNative()
    if (!native) return
    const status = await native.status().catch(() => null)
    if (status) set(applyStatus(status))
  },

  // User-initiated start: always allowed, clears the auto-retry cooldown.
  start: () =>
    enqueue(() => {
      lastAutoFailAt = 0
      return doStart()
    }),

  stop: () => enqueue(() => doStop()),

  resetIdentity: () => enqueue(() => doResetIdentity()),

  ensureForward: (targetUrl) => enqueue(() => doEnsureForward(targetUrl)),

  ensureDirectTarget: (targetUrl) => enqueue(() => doEnsureDirectTarget(targetUrl)),

  unregisterDirectTarget: (target) => enqueue(() => doUnregisterDirectTarget(target)),

  // Deliberately NOT on the serialized op chain: this only observes status,
  // so chaining it would freeze user-initiated start/stop behind the whole
  // bounded wait instead of letting them cut the wait short.
  waitForConnected: (timeoutMs) => {
    const native = tailscaleNative()
    if (!native) return Promise.resolve(false)
    return pollUntilConnected(() => native.status().catch(() => null), {
      intervalMs: 1_500,
      timeoutMs,
      onStatus: (status) => useTailscale.setState(applyStatus(status)),
    })
  },

  releaseForward: () => enqueue(() => doReleaseForward()),
}))
