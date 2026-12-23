import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

// Source-structure regression tests for the keyless-login / "forget this
// device" Tailscale behaviour. The store and the settings screen have no
// device-level test harness, so these pin the invariants on the source:
// - both the auth key and the control URL may be empty (official Tailscale
//   interactive enrollment), so no path may gate on "must have a config";
// - resetting the identity clears the stored auth key only after the native
//   side has actually forgotten the node, and resets the forward/socks state;
// - the settings page validates the control URL shape, forces the ephemeral
//   node off when no auth key is present, and routes reset through a confirm.

const here = path.dirname(fileURLToPath(import.meta.url))
const tsSrc = readFileSync(path.join(here, "tailscale.ts"), "utf8")
const settingsSrc = readFileSync(path.join(here, "..", "..", "app", "settings", "tailscale.tsx"), "utf8")

test("resetIdentity is exposed as a serialized store action", () => {
  assert.match(tsSrc, /resetIdentity: \(\) => enqueue\(\(\) => doResetIdentity\(\)\)/)
})

test("doResetIdentity clears the stored auth key only after the native reset", () => {
  // The native reset() call must precede the SecureStore delete: clearing the
  // key while the node still holds an identity would orphan the device.
  const resetAt = tsSrc.indexOf("await native.reset()")
  const deleteAt = tsSrc.indexOf("await SecureStore.deleteItemAsync(TAILSCALE_STORAGE_KEYS.authKey)")
  assert.ok(resetAt >= 0 && deleteAt >= 0, "both the native reset and the key delete are present")
  assert.ok(resetAt < deleteAt, "the auth key is cleared after the native reset succeeds")
})

test("doResetIdentity resets the forward/socks state after forgetting", () => {
  const start = tsSrc.indexOf("async function doResetIdentity")
  const block = tsSrc.slice(start, tsSrc.indexOf("async function doReleaseForward", start))
  assert.match(block, /authKey: ""/)
  assert.match(block, /forwardId: null/)
  assert.match(block, /forwardPort: null/)
  assert.match(block, /forwardTarget: null/)
  assert.match(block, /socksPort: 0/)
})

test("ensureNodeConnected no longer requires a config to start the node", () => {
  // The empty-config bail-out was removed: an all-empty config is a valid
  // official-Tailscale interactive login, so the shared auto-start path must
  // reach doStart() instead of returning early.
  const start = tsSrc.indexOf("async function ensureNodeConnected")
  const block = tsSrc.slice(start, tsSrc.indexOf("async function doEnsureForward", start))
  assert.match(block, /const ok = await doStart\(\)/)
  assert.doesNotMatch(block, /!authKey && !controlUrl/, "no empty-config gate in the auto-start path")
})

test("settings page treats an empty config as startable", () => {
  // Both fields may be empty (official Tailscale interactive login), so the
  // page must never render or act as "not configured": no config gate may
  // remain in the toggle path.
  assert.doesNotMatch(settingsSrc, /if \(!configured\)/, "no empty-config gate in the settings page")
})

test("settings page validates the control URL shape before starting", () => {
  // A bare hostname should fail with the localized message, not a raw native
  // error; the gate must abort (return false) on an invalid non-empty URL.
  const gate = settingsSrc.indexOf("isValidControlUrl(controlUrlInput)")
  assert.ok(gate >= 0, "the gate calls isValidControlUrl")
  const block = settingsSrc.slice(gate, settingsSrc.indexOf("const decision = controlUrlGate", gate))
  assert.match(block, /return false/)
})

test("settings page forces the ephemeral node off without an auth key", () => {
  // Ephemeral requires a reusable auth key; a keyless enrollment re-approves
  // on every start, so the switch is disabled and both save paths coerce the
  // flag to false.
  assert.equal((settingsSrc.match(/ephemeral: ephemeralInput && authKeyInput\.trim\(\) !== ""/g) ?? []).length, 2)
  assert.match(settingsSrc, /disabled=\{authKeyInput\.trim\(\) === ""\}/)
})

test("settings page resets the device only after a confirmation", () => {
  assert.match(settingsSrc, /resetIdentity/) // destructured from the store
  const reset = settingsSrc.indexOf("await resetIdentity()")
  assert.ok(reset >= 0, "handleReset calls resetIdentity")
  assert.match(settingsSrc, /setAuthKeyInput\(""\)/) // clears the mirrored key
  assert.match(settingsSrc, /t\("settings\.tailscale\.page\.resetTitle"\)/)
  assert.match(settingsSrc, /t\("settings\.tailscale\.page\.forgetDevice"\)/)
})
