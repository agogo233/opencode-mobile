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
