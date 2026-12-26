import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

// Source-structure regression guard: while a connection switch is in flight
// the client is deliberately cleared, so session actions must no-op instead
// of setting a spurious "no active connection" error (or flipping isLoading).
// The session screen re-runs its select once the new client publishes, so a
// silent skip here is the intended recovery path, not a swallowed failure.

const here = path.dirname(fileURLToPath(import.meta.url))
const store = readFileSync(path.join(here, "stores", "sessions.ts"), "utf8")
const screen = readFileSync(path.join(here, "..", "app", "session", "[id].tsx"), "utf8")

test("session actions no-op while the connection is switching", () => {
  assert.match(store, /function isSwitching\(\)/, "a shared switching guard must exist")
  assert.match(store, /if \(isSwitching\(\)\) return\s*\n\s*const connState = useConnections\.getState\(\)/, "loadSessions must skip while switching")
  assert.match(store, /if \(connState\.switching\) return\s*\n\s*const client = directory \? connState\.clientForDirectory/, "selectSession must skip while switching")
  assert.match(store, /if \(connState\.switching\) return null/, "createSession must skip while switching")
})

test("sending while switching rejects instead of silently dropping the draft", () => {
  // Returning would resolve like a successful send, so the composer's catch
  // (which restores text/attachments) never ran and the user's draft was
  // lost without feedback.
  assert.match(store, /sendMessage: async[^\n]*\{\s*\n\s*if \(isSwitching\(\)\) throw new Error\("errors\.switching"\)/, "sendMessage must reject while switching")
})

test("the composer keeps the draft and refuses to clear input while switching", () => {
  const start = screen.indexOf("const handleSend = async () => {")
  const block = screen.slice(start, screen.indexOf("// Debounce:", start))
  const auth = block.indexOf("await authenticateForMessage()")
  const liveGuard = block.indexOf("useConnections.getState().switching")
  const clear = block.indexOf('setInput("")')
  assert.ok(block.includes("if (switching)"), "handleSend must guard on switching")
  assert.ok(liveGuard > auth, "handleSend must re-check the live switching state after auth")
  assert.ok(clear > liveGuard, "the switching guard must run before the composer is cleared")
  assert.match(block, /\.catch\(\(err\) => \{\s*console\.error\("Command failed:", err\)\s*setInput\(\(prev\) => \(prev \? prev : text\)\)/, "a failed slash command must restore the draft")
  assert.match(screen, /testID="chat-send-button"[^>]*disabled=\{switching\}/, "the send button must be disabled while switching")
})

test("sendMessage rejects when there is no client/session instead of dropping the draft", () => {
  assert.match(store, /if \(!client \|\| !session\) \{\s*set\(\{ error: "errors\.noActiveSession" \}\)\s*throw new Error\("errors\.noActiveSession"\)/, "no-active-session must reject so the composer restores the draft")
})

test("the session screen re-selects when the client is republished after a switch", () => {
  assert.match(
    screen,
    /useFocusEffect\(\s*\n\s*useCallback\(\(\) => \{\s*\n\s*if \(!id\) return/,
    "the focus effect must still guard on the route id",
  )
  const start = screen.indexOf("useFocusEffect(")
  const block = screen.slice(start, screen.indexOf("// Sync model chip", start))
  assert.match(block, /\}, \[id, directory, client\]\)/, "the focus effect must re-run when the client changes")
})
