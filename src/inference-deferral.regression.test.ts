import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

// Source-structure regression guard: the background activity-inference probes
// (which mark possibly-running sessions the SSE never spoke for) must not
// compete with the first conversation load or list paint — they defer past
// the first-paint window and run in bounded waves instead of one burst.

const here = path.dirname(fileURLToPath(import.meta.url))
const events = readFileSync(path.join(here, "stores", "events.ts"), "utf8")

test("activity inference defers past the first-paint window", () => {
  assert.match(events, /INFER_PROBE_DEFER_MS/, "the deferral bound must exist")
  assert.match(events, /setTimeout\(resolve, INFER_PROBE_DEFER_MS\)/, "the probes must wait before issuing")
})

test("activity inference runs in bounded concurrency waves", () => {
  assert.match(events, /INFER_PROBE_CONCURRENCY/, "the concurrency bound must exist")
  assert.match(events, /for \(let i = 0; i < ordered\.length; i \+= INFER_PROBE_CONCURRENCY\)/, "the probes must be batched")
})
