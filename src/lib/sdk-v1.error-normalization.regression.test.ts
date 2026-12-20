import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

// v1 error-shape regression guard: v1 servers deliver errors as
// { name, data: { message } } (session/message events) and as plain strings
// (tool state). The UI reads .message uniformly, and the capping layer
// deletes error fields that lack one — so normalization must happen at the
// v1 boundary, BEFORE the cap layers run. sdk-v1.ts cannot be imported under
// plain node --test (RN transport), so the wiring is asserted on the
// sources, same style as session-streaming-perf.regression.test.ts.

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (rel: string) => readFileSync(path.join(here, rel), "utf8")

test("the v1 SSE loop flattens session.error before yielding", () => {
  const sdk = read("sdk-v1.ts")
  const i = sdk.indexOf('event.type === "session.error"')
  assert.ok(i > 0, "the SSE loop must special-case session.error")
  assert.match(sdk.slice(i, i + 300), /normalizeErrorField\(props\.error\)/, "session.error must be normalized at the v1 boundary")
})

test("the v1 SSE loop flattens message.updated info.error before capping", () => {
  const sdk = read("sdk-v1.ts")
  const i = sdk.indexOf('event.type === "message.updated"')
  assert.ok(i > 0, "the SSE loop must cap message.updated info")
  const segment = sdk.slice(i, i + 400)
  const norm = segment.indexOf("normalizeErrorField(info.error)")
  const cap = segment.indexOf("capMessageInfo(info as never)")
  assert.ok(norm > 0, "info.error must be flattened")
  assert.ok(cap > norm, "normalization must run before capping, or the cap strips the nested error")
})

test("the v1 page path (shapeV1Row) flattens errors before capping", () => {
  const sdk = read("sdk-v1.ts")
  const i = sdk.indexOf("function shapeV1Row")
  assert.ok(i > 0, "shapeV1Row is the v1 page shaping entry")
  const j = sdk.indexOf("capMessageWithParts", i)
  const segment = sdk.slice(i, j)
  assert.match(segment, /normalizeErrorField\(info\.error\)/, "row.info.error must be flattened pre-cap")
  assert.match(segment, /state\.error = normalizeErrorField\(state\.error\)/, "tool state.error must be flattened pre-cap")
})

test("the shared session.error handler silences v1 aborts and shows the real text", () => {
  const events = read("../stores/events.ts")
  assert.match(events, /isAbortedError\(props\.error\)/, "an abort must close out as a cancel, not a failure")
  assert.match(events, /abortedSessions\.add\(sessionID\)/, "the aborted run must not be counted as a success on busy->idle")
  assert.match(events, /const message = errorText\(error\)/, "the banner/notification must carry the unwrapped server text")
})

test("the v1 global list falls back to /session when the route answers non-JSON", () => {
  // Older v1 servers answer /experimental/session with the SPA's HTML (200),
  // not a 404 — a raw JSON.parse threw and failed the whole list load. The
  // transport must treat "not a JSON array" as the route-absent signal so
  // loadSessionList falls back to the legacy directory path.
  const sdk = read("sdk-v1.ts")
  const i = sdk.indexOf("getExperimental: async")
  assert.ok(i > 0, "the v1 transport probes the experimental global list")
  const segment = sdk.slice(i, i + 1600)
  assert.match(segment, /if \(response\.status === 404\)[\s\S]{0,120}?return null/, "a 404 stays the route-absent signal")
  assert.match(segment, /rows = JSON\.parse\(body\)/)
  assert.match(segment, /return null/, "a non-JSON (SPA HTML) answer must resolve null, not throw")
  assert.match(segment, /Array\.isArray\(rows\)/, "a JSON answer that is not an array is not the list either")
})
