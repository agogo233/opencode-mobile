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

test("updateConnection releases the old target when the type or URL changes", () => {
  // A type change (tailscale -> local) must unregister the host:port even when
  // the URL is unchanged; the ownership check drives that, not just a URL diff.
  assert.match(src, /const stillOwns = updated\?\.type === "tailscale" && updated\.url === previous\.url/)
  assert.match(src, /if \(!stillOwns\)/)
})

test("a failed direct-connect probe rolls back its allowlist registration", () => {
  assert.match(src, /connection\.type === "tailscale" && useTailscale\.getState\(\)\.directMode/)
  assert.match(src, /!others\.some\(\(c\) => c\.id !== connection\.id && directTargetFromUrl\(c\.url\) === target\)/)
})

test("the active tailscale client is rebuilt when the node comes back", () => {
  // Guards keep the rebuild a no-op during cold start (loadConnections owns
  // that) and for non-tailscale actives; it only fires on the connected edge.
  assert.match(src, /if \(get\(\)\.isLoading\) return/)
  assert.match(src, /if \(active\?\.type !== "tailscale"\) return/)
  assert.match(src, /useTailscale\.subscribe\(\(ts, prev\) => \{/, "module-level node transition drives the rebuild")
  assert.match(src, /ts\.phase !== "connected" \|\| prev\.phase === "connected"/)
})
