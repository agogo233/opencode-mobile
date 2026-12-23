import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

// Source-structure regression guard: the "+" create-session entry points must
// carry the user's current folder context into the new session, instead of
// silently creating in the server default (root) directory.

const here = path.dirname(fileURLToPath(import.meta.url))
const session = readFileSync(path.join(here, "..", "app", "session", "[id].tsx"), "utf8")
const index = readFileSync(path.join(here, "..", "app", "(tabs)", "index.tsx"), "utf8")

test("the session screen creates a new session in the current session's directory", () => {
  const start = session.indexOf("const handleNewSession = useCallback")
  const block = session.slice(start, session.indexOf("// Current agent display", start))
  assert.match(
    block,
    /currentSession\?\.directory \|\| directory \|\| activeConnection\?\.directory \|\| currentProject\?\.path\?\.absolute/,
    "the session screen must prefer the on-screen folder over the server default",
  )
  assert.match(block, /createSession\(\s*undefined,/, "the directory must be passed as the second argument")
})

test("the sessions list FAB creates in the active connection's directory", () => {
  const start = index.indexOf("const onCreateSession = async () => {")
  const block = index.slice(start, index.indexOf("const onCreateInDirectory = async", start))
  assert.match(
    block,
    /createSession\(undefined, activeConnection\?\.directory \|\| currentProject\?\.path\?\.absolute\)/,
    "the list FAB must create in the connection/project directory, not the root",
  )
})
