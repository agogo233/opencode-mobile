import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

// Source-structure regression tests for the connections store's Tailscale
// allowlist lifecycle and post-reconnect client rebuild. The store has no
// device-level test harness, so these pin the invariants on the source.

const here = path.dirname(fileURLToPath(import.meta.url))
const src = readFileSync(path.join(here, "connections.ts"), "utf8")
const tsSrc = readFileSync(path.join(here, "tailscale.ts"), "utf8")
const eventsSrc = readFileSync(path.join(here, "events.ts"), "utf8")
const settingsSrc = readFileSync(path.join(here, "..", "..", "app", "settings", "tailscale.tsx"), "utf8")

test("updateConnection releases the old target when the type or URL changes", () => {
  // A type change (tailscale -> local) must unregister the host:port even when
  // the URL is unchanged; the ownership check drives that, not just a URL diff.
  assert.match(src, /const stillOwns = updated\?\.type === "tailscale" && updated\.url === previous\.url/)
  assert.match(src, /if \(!stillOwns\)/)
})

test("a failed direct-connect probe rolls back its allowlist registration", () => {
  // Anchor the assertions to the probe rollback block itself (from its
  // leading comment to the error-message line right after it).
  const start = src.indexOf("A failed direct-connect probe")
  const rollback = src.slice(start, src.indexOf("const message", start))
  assert.match(rollback, /connection\.type === "tailscale" && useTailscale\.getState\(\)\.directMode/)
  // The ownership check must count the tested connection's own persisted
  // record: excluding it unregisters a target a saved connection still
  // owns, permanently breaking its direct-mode client. Drafts (absent
  // from the store) and failed URL edits still roll back.
  assert.match(rollback, /!saved\.some\(\(c\) => directTargetFromUrl\(c\.url\) === target\)/)
  assert.doesNotMatch(rollback, /c\.id !== connection\.id/, "no self-exclusion in the probe rollback")
})

test("direct unregister goes through the serialized tailscale op chain", () => {
  // The connections store must never call the native unregister out of
  // band, or it can land after a serialized register of the same target.
  // Call-form match tolerates mentions of the name in comments.
  assert.doesNotMatch(src, /\.unregisterDirectHost\(/, "connections store must not call the native unregister directly")
  assert.equal((src.match(/\.unregisterDirectTarget\(/g) ?? []).length, 4, "all four release sites route through the store action")
  assert.match(tsSrc, /unregisterDirectTarget: \(target\) => enqueue\(\(\) => doUnregisterDirectTarget\(target\)\)/)
  assert.match(tsSrc, /native\.unregisterDirectHost\(target\)/, "the action forwards its target to the native unregister")
})

test("a relay probe that retargets the forward rebuilds the active client", () => {
  // The probe's resolveBaseUrl retargets the node's only loopback forward,
  // killing the active client's port; the test must snapshot the forward
  // before probing and rebuild the active tailscale client when it moved.
  const start = src.indexOf("testConnection: async")
  const fn = src.slice(start, src.indexOf("updateConnection:", start))
  const snap = fn.indexOf("forwardTarget: before")
  assert.ok(snap >= 0 && snap < fn.indexOf("resolveBaseUrl(connection)"), "snapshot precedes the probe")
  assert.match(fn, /ts\.forwardTarget !== before \|\| ts\.forwardPort !== beforePort/)
  assert.match(fn, /!ts\.directMode && active\?\.(type === "tailscale")/)
  assert.match(fn, /void get\(\)\.reconnectActiveTailscaleClient\(\)/, "heal is fire-and-forget, never blocks the probe result")
})

test("SSE failures over a tailscale connection trigger a throttled client rebuild", () => {
  // Retries reuse the client object, so a dead loopback port never
  // recovers on its own: after repeated failures the events store must
  // ask the connections store to rebuild (throttled per window).
  const start = eventsSrc.indexOf("const scheduleReconnect")
  const block = eventsSrc.slice(start, eventsSrc.indexOf("const baseDelay", start))
  assert.match(block, /reconnectAttempts >= 2 && !useTailscale\.getState\(\)\.directMode/)
  assert.match(block, /now - lastForwardHealAt >= 30_000/)
  assert.match(block, /lastForwardHealAt = now/)
  assert.match(block, /void useConnections\.getState\(\)\.reconnectActiveTailscaleClient\(\)/)
})

test("saveConfig syncs the native routing switch immediately", () => {
  const start = tsSrc.indexOf("saveConfig: async")
  const block = tsSrc.slice(start, tsSrc.indexOf("refresh:", start))
  assert.match(block, /setDirectMode\(config\.directMode\)/)
})

test("direct targets fail closed when the SOCKS listener is down", () => {
  const start = tsSrc.indexOf("async function doEnsureDirectTarget")
  const block = tsSrc.slice(start, tsSrc.indexOf("async function doUnregisterDirectTarget", start))
  assert.match(block, /native\.ensureDirectProxy\(\)/)
  assert.match(block, /if \(port === 0 \|\| !useTailscale\.getState\(\)\.directMode\)/)
  assert.match(tsSrc, /socksPort: status\.socksPort \?\? 0/)
})

test("flipping the mode while connected asks to save and restart", () => {
  const start = settingsSrc.indexOf("const handleToggle")
  const block = settingsSrc.slice(start, settingsSrc.indexOf("const copyAddress", start))
  assert.match(block, /directModeInput !== directMode/)
  assert.match(block, /modeRestartTitle/)
  assert.match(block, /await stop\(\)/)
  assert.match(block, /if \(!\(await start\(\)\)\) await refresh\(\)/)
})

test("client builds flag tailscaleConnecting while the node starts", () => {
  // addConnection and setActiveConnection can block on the embedded node's
  // first connect; both must raise the flag before the build and clear it
  // on every exit (success-path final set, both rethrow paths).
  const addStart = src.indexOf("addConnection: async")
  const addBlock = src.slice(addStart, src.indexOf("removeConnection:", addStart))
  const addRaise = addBlock.indexOf("tailscaleConnecting: true")
  assert.ok(addRaise >= 0 && addRaise < addBlock.indexOf("await resolveBaseUrl(newConnection)"), "addConnection raises before building")
  assert.match(addBlock, /set\(\{ tailscaleConnecting: false \}\)/)
  const setStart = src.indexOf("setActiveConnection: async")
  const setBlock = src.slice(setStart, src.indexOf("testConnection:", setStart))
  const setRaise = setBlock.indexOf("tailscaleConnecting: true")
  assert.ok(setRaise >= 0 && setRaise < setBlock.indexOf("resolveBaseUrl(active)"), "setActiveConnection raises before building")
  // Build-rethrow, persist-rethrow and the success-path final set all clear.
  assert.ok((setBlock.match(/tailscaleConnecting: false/g) ?? []).length >= 3, "all setActiveConnection exits clear the flag")
  // The switch must clear the client eagerly so no consumer can keep riding
  // the previous connection's client while the new one is built.
  assert.match(setBlock, /switching: true,/, "setActiveConnection must flag the optimistic switch")
  assert.match(setBlock, /switchingId: id,/, "setActiveConnection must record which connection is switching")
})

test("a superseded switch discards before persisting and again before publishing", () => {
  const setStart = src.indexOf("setActiveConnection: async")
  const setBlock = src.slice(setStart, src.indexOf("testConnection:", setStart))
  const setGuard = setBlock.indexOf("if (seq !== switchSeq) return")
  const setPersist = setBlock.indexOf("SecureStore.setItemAsync(CONNECTIONS_KEY")
  const setPublish = setBlock.indexOf("useTailscale.getState().releaseForward()")
  assert.ok(setStart > 0 && setPersist > 0 && setPublish > 0, "anchors must resolve")
  assert.ok(setGuard > 0, "setActiveConnection must check the generation")
  assert.ok(setGuard < setPersist, "the generation check must precede persisting the selection")
  const setGuards = [...setBlock.matchAll(/if \(seq !== switchSeq\) return/g)].map((m) => m.index ?? -1)
  assert.ok(setGuards.length >= 2, "must also re-check the generation after the persist await")
  assert.ok(
    setGuards.some((at) => at > setPersist && at < setPublish),
    "the post-persist guard must sit before publishing state",
  )

  const updStart = src.indexOf("updateConnection: async (id, updates, password) => {")
  const updEnd = src.indexOf("refreshProject:", updStart)
  assert.ok(updStart > 0 && updEnd > updStart, "updateConnection anchors must resolve")
  const updBlock = src.slice(updStart, updEnd)
  const updPersist = updBlock.indexOf("if (resolved) await SecureStore.setItemAsync(CONNECTIONS_KEY")
  const updPublish = updBlock.indexOf("set({", updPersist)
  assert.ok(updPersist > 0 && updPublish > updPersist, "updateConnection persist/publish anchors must resolve")
  const updGuards = [...updBlock.matchAll(/if \(seq !== switchSeq\) return/g)].map((m) => m.index ?? -1)
  assert.ok(updGuards.some((at) => at < updPersist), "the generation check must precede persisting the re-probed record")
  assert.ok(
    updGuards.some((at) => at > updPersist && at < updPublish),
    "must also re-check the generation after the persist await",
  )
})

test("cold start publishes the saved direct connection before probing it", () => {
  const start = src.indexOf("// Publish the saved selection immediately for direct connections too")
  assert.ok(start > 0, "the early direct-connection publish must exist")
  const block = src.slice(start, src.indexOf("addConnection: async", start))
  const publish = block.indexOf("isLoading: false")
  const buildDef = block.indexOf("const buildDirectClient = async")
  const buildCall = block.indexOf("void buildDirectClient()")
  const probe = block.indexOf("await resolveApi")
  assert.ok(publish > 0 && buildDef > publish, "state must publish before the background build is defined")
  assert.ok(buildCall > probe, "the build is started fire-and-forget after the probe code")
  assert.doesNotMatch(block, /await buildDirectClient\(\)/, "the build must never block first paint")
  assert.match(block, /switching: !!active,/, "the list needs a loading state while the client is built")
  const guards = [...block.matchAll(/if \(seq !== switchSeq\) return/g)].map((m) => m.index ?? -1)
  assert.ok(guards.length >= 2, "stale cold-start builds must be discarded before persisting and publishing")
  const persist = block.indexOf("await persistProbeFields")
  assert.ok(guards.some((at) => at > publish && at < persist), "guard before persisting")
  assert.ok(guards.some((at) => at > persist), "guard before publishing the built client")
})

test("the active tailscale client is rebuilt when the node comes back", () => {
  // Guards keep the rebuild a no-op during cold start (loadConnections owns
  // that) and for non-tailscale actives; it only fires on the connected edge.
  assert.match(src, /if \(get\(\)\.isLoading \|\| get\(\)\.switching\) return/)
  assert.match(src, /if \(active\?\.type !== "tailscale"\) return/)
  assert.match(src, /useTailscale\.subscribe\(\(ts, prev\) => \{/, "module-level node transition drives the rebuild")
  assert.match(src, /ts\.phase !== "connected" \|\| prev\.phase === "connected"/)
})

test("resolveApi reuses a v2 record but re-probes a v1 record (v1→v2 upgrade heals)", () => {
  // A stale v1 record (server upgraded across the v1/v2 boundary) must be
  // re-probed so the next connect picks v2, while a v2 record is authoritative
  // and reused without a probe (zero cost on the common path).
  const start = src.indexOf("async function resolveApi")
  const block = src.slice(start, src.indexOf("function fetchMetadataBehind", start))
  assert.match(block, /force = false/)
  assert.match(block, /if \(connection\.api === "v2"\) return \{ api: "v2", resolved: false \}/, "a v2 record is authoritative — reuse without probing")
  assert.match(block, /probeServer\(/, "a v1 record (or no record) is re-probed")
  assert.match(block, /return \{ api: connection\.api, resolved: false \}/, "an unclassifiable probe keeps the recorded transport instead of falling back to v2")
})

test("reprobeActiveClient re-detects the transport, skips no-op republishes, and rejects stale writes", () => {
  const start = src.indexOf("reprobeActiveClient: async () => {")
  assert.ok(start > 0, "the store must expose reprobeActiveClient")
  const block = src.slice(start, src.indexOf("useTailscale.subscribe", start))
  assert.match(src, /let reprobeInFlight = false/, "re-probes must be single-flight")
  assert.match(block, /if \(reprobeInFlight\) return/, "a concurrent re-probe must bail out")
  assert.match(block, /finally \{\s*reprobeInFlight = false\s*\}/, "the single-flight flag must always reset")
  assert.match(block, /const seq = switchSeq/, "capture the switch generation before awaiting")
  assert.match(block, /const previousBase = get\(\)\.clientBase/, "snapshot the client base before probing")
  assert.match(block, /resolveApi\(current, auth, baseUrl, true\)/, "the re-probe must ignore the recorded api")
  assert.match(block, /if \(!resolved\) return/, "an unclassifiable probe keeps the current client (guard on resolved, not the recorded api)")
  assert.match(
    block,
    /if \(seq !== switchSeq \|\| get\(\)\.isLoading \|\| get\(\)\.switching \|\| get\(\)\.activeConnection\?\.id !== active\.id\) return/,
    "a switch/edit during the probe must abort before republishing",
  )
  assert.match(block, /const finalBaseUrl = await resolveBaseUrl\(active\)/, "resolve the relay forward again after probing")
  assert.match(
    block,
    /const sameBase = finalBaseUrl === previousBase\?\.baseUrl && api === \(previousBase\?\.api \?\? "v2"\)/,
    "a defaulted v2 client must not be treated as a changed transport",
  )
  assert.match(block, /const transportChanged = api !== prevApi \|\| !sameBase/)
  assert.match(block, /const versionChanged = current\.serverVersion !== prevVersion/)
  assert.match(block, /if \(!transportChanged && !versionChanged\) return/, "only a true no-op skips both publish and persist")
  assert.match(block, /if \(transportChanged\)/, "version-only changes must not rebuild the client")
  assert.match(block, /persistSeq = \+\+switchSeq/, "publishing claims a new generation against in-flight rebuilds")
  assert.match(block, /tailscaleConnecting: false/, "a successful re-probe clears any stale connecting flag")
  assert.match(block, /persistProbeFields\(current, \(\) => \{/, "persist through the guarded merge helper")
  assert.match(
    block,
    /persistSeq !== switchSeq \|\| get\(\)\.isLoading \|\| get\(\)\.switching/,
    "the persistence guard must re-check the generation after awaits",
  )
  assert.match(
    block,
    /if \(current\.api !== prevApi \|\| current\.serverVersion !== prevVersion\)/,
    "only a changed transport/version is persisted",
  )
})

test("reconnectActiveTailscaleClient shares the switch generation and guarded persistence", () => {
  const start = src.indexOf("reconnectActiveTailscaleClient: async () => {")
  assert.ok(start > 0, "the store must expose reconnectActiveTailscaleClient")
  const block = src.slice(start, src.indexOf("reprobeActiveClient: async () => {", start))
  assert.match(block, /const seq = switchSeq/, "capture the switch generation before awaiting")
  assert.match(
    block,
    /persistProbeFields\(\s*current,\s*\(\) => seq === switchSeq && !get\(\)\.isLoading && !get\(\)\.switching && get\(\)\.activeConnection\?\.id === active\.id,?\s*\)/,
    "persist through the guarded helper under the same generation",
  )
  const guard = "if (seq !== switchSeq || get().isLoading || get().switching || get().activeConnection?.id !== active.id) return"
  assert.ok(block.includes(guard), "a superseded rebuild must not publish")
  assert.match(
    block,
    /waitForConnected\(NODE_CONNECT_WAIT_MS\)[\s\S]*?if \(seq !== switchSeq \|\| get\(\)\.isLoading \|\| get\(\)\.switching \|\| get\(\)\.activeConnection\?\.id !== active\.id\) return[\s\S]*?set\(\{\s*client: null/,
    "the error path must re-check the generation after waitForConnected before clearing the client",
  )
})

test("a credential edit re-detects the transport (401/HTML answers flip)", () => {
  const start = src.indexOf("updateConnection: async (id, updates, password) => {")
  assert.ok(start > 0, "anchor the updateConnection action")
  const block = src.slice(start, src.indexOf("testConnection:", start))
  assert.match(block, /authChanged/, "effective auth changes must be detected")
  assert.match(block, /if \(authChanged\)\s*\{\s*merged\.api = undefined/, "a changed credential drops the recorded probe")
})

test("the SSE loop re-probes a stale transport after repeated failures", () => {
  assert.match(eventsSrc, /lastReprobeAt = 0/, "module-level throttle, armed on liveness")
  assert.match(eventsSrc, /reconnectAttempts >= 4/, "only a deep failure run triggers the heal")
  assert.match(eventsSrc, /now - lastReprobeAt >= 60_000/, "throttled so an outage can't churn probes")
  assert.match(eventsSrc, /void useConnections\.getState\(\)\.reprobeActiveClient\(\)/, "the heal republishes via the connections store")
})
