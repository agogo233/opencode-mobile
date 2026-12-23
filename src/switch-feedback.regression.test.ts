import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

// Source-structure regression guards for the connection-switch UX: the
// switching state must be visible (spinner on the connections list, loading
// on the sessions list), and the folder browser must not open against a
// cleared client.

const here = path.dirname(fileURLToPath(import.meta.url))
const conns = readFileSync(path.join(here, "..", "app", "(tabs)", "connections.tsx"), "utf8")
const index = readFileSync(path.join(here, "..", "app", "(tabs)", "index.tsx"), "utf8")
const sheet = readFileSync(path.join(here, "components", "chat", "DirectoryBrowserSheet.tsx"), "utf8")

test("the connections list shows a spinner on the row being switched", () => {
  assert.match(conns, /switchingId = useConnections\(\(s\) => s\.switchingId\)/, "the tab must read the switching id")
  assert.match(conns, /isSwitching=\{switchingId === item\.id\}/, "the active row must be flagged while switching")
  assert.match(conns, /testID=\{`connection-switching-\$\{connection\.id\}`\}/, "the spinner must be identifiable per row")
})

test("the sessions list shows a loading state while switching", () => {
  assert.match(index, /switching: s\.switching,/, "the list must read the switching flag")
  assert.match(index, /const listLoading = isLoading \|\| switching/, "the list must treat switching as loading")
  assert.match(index, /if \(switching\) return/, "create entries must no-op while switching")
})

test("the folder browser opens only with a live client and recovers a late start dir", () => {
  assert.match(index, /if \(switching\) return\s*\n\s*setBrowseStartDir/, "openBrowser must not open while switching")
  assert.match(sheet, /const \[isOpen, setIsOpen\] = useState\(false\)/, "the sheet must track its open state")
  assert.match(
    sheet,
    /if \(!isOpen \|\| browseDir \|\| !startDirectory\) return\s*\n\s*enter\(startDirectory\)/,
    "a late start directory must be entered",
  )
})

test("directory switching is non-blocking and the list reloads off the client", () => {
  const store = readFileSync(path.join(here, "stores", "connections.ts"), "utf8")
  assert.match(
    store,
    /void get\(\)\s*\n\s*\.updateConnection\(active\.id, \{ directory: dir \}\)\s*\n\s*\.catch\(\(\) => \{\}\)/,
    "switchDirectory must not await the client rebuild",
  )
  assert.match(store, /if \(dir\) void get\(\)\.addRecentDirectory\(dir\)/, "recents persist without blocking the UI")
  const start = index.indexOf("const handleSwitchDirectory = useCallback")
  const block = index.slice(start, index.indexOf("// First focus (cold start)", start))
  assert.doesNotMatch(block, /loadSessions\(\)/, "the list reload must not be re-triggered manually after a switch")
  assert.doesNotMatch(block, /refreshProject\(\)/, "the project reload must not be re-triggered manually")
})
