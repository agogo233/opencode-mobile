import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

// Store-subscription narrowing regression guard (#perf):
//
// A whole-store useAuth()/useConnections() in the root layout re-renders the
// ENTIRE navigation tree on every write to those stores (SSE reconnect client
// rebuilds, tailscaleConnecting flips, refreshProject) — including screens
// mid-transition, which is a direct UI-jank source. Field/useShallow selectors
// keep those components rendering only when the data they read changes.
//
// The session screen must also not re-render on every streamed token through a
// per-commit identity churn of droppedParts/couldntLoad: those records are
// rebuilt on every merge, so any screen-level subscription (even shallow)
// defeats the row-level parts design (#262). Phase 2 moved selection into
// each bubble (useBubbleDroppedCount / useBubbleCouldntLoad in
// MessageBubble), so only the owning row wakes.
//
// Same style as the other regression tests in this repo: node --test cannot
// render React Native, so the markers are asserted on the sources.

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (rel: string) => readFileSync(path.join(here, rel), "utf8")

test("the root layout uses field selectors, not whole-store subscriptions", () => {
  const layout = read("../app/_layout.tsx")
  assert.doesNotMatch(
    layout,
    /const \{ initialize: initAuth, isLoading: authLoading \} = useAuth\(\)/,
    "a whole-store useAuth() re-renders the whole tree on any auth write",
  )
  assert.doesNotMatch(
    layout,
    /const \{ loadConnections, isLoading: connectionsLoading, client \} = useConnections\(\)/,
    "a whole-store useConnections() re-renders the whole tree on any connection write",
  )
  assert.match(layout, /useAuth\(\(s\) => s\.initialize\)/, "initAuth must stay a stable action selector")
  assert.match(layout, /useConnections\(\(s\) => s\.client\)/, "client must stay a field selector")
})

test("mounted-under-session screens do not use a whole-store useConnections()", () => {
  const index = read("../app/(tabs)/index.tsx")
  const browser = read("../app/file-browser.tsx")
  const preview = read("../app/file-preview.tsx")
  assert.doesNotMatch(index, /\} = useConnections\(\)/, "sessions list must use a useShallow selector")
  assert.doesNotMatch(browser, /\} = useConnections\(\)/, "file-browser must use a useShallow selector")
  assert.doesNotMatch(preview, /\} = useConnections\(\)/, "file-preview must use a useShallow selector")
  assert.match(index, /useConnections\(\n\s*useShallow\(\(s\) => \(\{/, "sessions list must wrap in useShallow")
})

test("the session screen does not subscribe to per-commit record identity", () => {
  const screen = read("../app/session/[id].tsx")
  assert.doesNotMatch(
    screen,
    /useSessions\([^)]*s\.droppedParts/,
    "the screen must not subscribe to droppedParts at any granularity — the bubble selects its own count",
  )
  assert.doesNotMatch(
    screen,
    /useSessions\([^)]*s\.couldntLoad/,
    "the screen must not subscribe to couldntLoad at any granularity — the bubble selects its own subset",
  )
  const bubble = read("../src/components/chat/MessageBubble.tsx")
  assert.match(bubble, /s\.droppedParts\[messageID\]/, "the bubble owns its dropped-count selector")
  assert.match(bubble, /pickCouldntLoad\(s\.couldntLoad, messageID, parts\)/, "the bubble owns its couldn't-load subset")
})

test("SessionInfo gates its stats scan on visibility inside the memo", () => {
  const info = read("../src/components/chat/SessionInfo.tsx")
  assert.match(
    info,
    /if \(!visible\) return null\n\s*const cost = sessionCost/,
    "the hidden info panel must not run the O(n) token/cost scan",
  )
  assert.match(info, /if \(!visible \|\| !stats\) return null/, "the render guard must handle the gated memo")
})

test("settings checks OS permission from an effect, not the render body", () => {
  const settings = read("../app/(tabs)/settings.tsx")
  assert.doesNotMatch(settings, /if \(osGranted === null\) \{/, "a render-phase permission check is a side effect")
  assert.match(settings, /useEffect\(\(\) => \{\n\s*if \(osGranted !== null\) return/, "the check must live in an effect")
})
