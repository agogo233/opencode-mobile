import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

// Subagent-section isolation guard (phase 2): children loading/error used
// to be store-wide scalars, so one parent's failed fetch showed its error
// in every stacked section and cleared another parent's spinner; the
// section also subscribed to the whole childrenByParent record and the
// whole SSE status maps. Node --test has no RN renderer, so the invariant
// is asserted on the sources (same harness style as the other guards).

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (rel: string) => readFileSync(path.join(here, rel), "utf8")

test("children loading/error are keyed per parent in the store", () => {
  const store = read("../../stores/sessions.ts")
  assert.match(store, /childrenLoading: Record<string, boolean>/)
  assert.match(store, /childrenError: Record<string, string>/)
  assert.match(store, /childrenLoading: \{\ \.\.\.state\.childrenLoading, \[parentID\]: true \}/)
  assert.match(store, /childrenError: \{ \.\.\.state\.childrenError, \[parentID\]: "Failed to load subagents" \}/)
  assert.doesNotMatch(store, /childrenLoading: boolean/)
  assert.doesNotMatch(store, /childrenError: string \| null/)
})

test("mapChildren preserves untouched parents' array references", () => {
  const store = read("../../stores/sessions.ts")
  const fn = store.slice(store.indexOf("function mapChildren"), store.indexOf("export function pageSize"))
  assert.match(fn, /next\[parentID\] = list/, "untouched lists must keep their reference")
  assert.match(fn, /const copy = \[\.\.\.list\]/, "only the containing list is copied")
})

test("the section subscribes per parent, never to whole records", () => {
  const section = read("SubagentSection.tsx")
  assert.match(section, /state\.childrenByParent\[parentId\]/)
  assert.match(section, /state\.childrenLoading\[parentId\]/)
  assert.match(section, /state\.childrenError\[parentId\]/)
  assert.doesNotMatch(section, /\(state\) => state\.childrenByParent\)/)
  assert.doesNotMatch(section, /\(state\) => state\.sessionStatus\)/)
  assert.doesNotMatch(section, /\(state\) => state\.sessionErrors\)/)
})

test("rows and the summary derive status through narrowed selectors", () => {
  const section = read("SubagentSection.tsx")
  assert.match(section, /deriveChildStatus\(child, s\.sessionStatus, s\.sessionErrors\)/, "each row derives its own status")
  assert.match(section, /useShallow\(\(s\) => summarizeChildren\(children, s\.sessionStatus, s\.sessionErrors\)\)/, "the header summary is shallow-compared")
})

test("rows are memoized and the no-client path clears loading", () => {
  const section = read("SubagentSection.tsx")
  assert.match(section, /const SubagentRow = memo\(/, "rows must bail on unchanged child/isDark")
  const store = read("../../stores/sessions.ts")
  assert.match(
    store,
    /childrenError: \{ \.\.\.state\.childrenError, \[parentID\]: "No active connection" \},\s*childrenLoading: \{ \.\.\.state\.childrenLoading, \[parentID\]: false \}/,
    "the no-client path must not leave a stuck spinner",
  )
})

test("session.deleted keeps untouched parent lists by reference", () => {
  const events = read("../../stores/events.ts")
  const block = events.slice(events.indexOf('case "session.deleted"'), events.indexOf('case "message.removed"'))
  assert.match(block, /if \(!list\.some\(\(s\) => s\.id === deletedID\)\) continue/)
  assert.match(block, /childrenByParent: changedChildren \?\? state\.childrenByParent/)
})
