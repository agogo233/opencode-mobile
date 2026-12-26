import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

// Source-structure regression guard:
// - page budget enforcement runs once per fetched page, not once per row
//   (the per-row form rescanned the growing page - O(n²));
// - the transcript mounts a smaller first batch;
// - the unused BottomSheetModalProvider is not mounted at the root.

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (rel: string) => readFileSync(path.join(here, rel), "utf8")

function shapeRowBody(source: string, anchor: string): string {
  const start = source.indexOf(anchor)
  assert.ok(start > 0, `${anchor} must exist`)
  const end = source.indexOf("finalize", start)
  assert.ok(end > start, "finalize helper must follow the shaper")
  return source.slice(start, end)
}

test("v2 page shaping defers budget enforcement until the page is complete", () => {
  const sdk = read("./lib/sdk.ts")
  const shaper = shapeRowBody(sdk, "const shapePageRow = (row: unknown, trunc?: TruncationIndex) => {")
  assert.doesNotMatch(shaper, /enforcePageBudget\(/, "no per-row budget rescan")
  assert.match(sdk, /const finalizePage = \(\) => \{\s*\n\s*const capped = enforcePageBudget\(rows, opts\?\.target\?\.messageID\)/, "one page-level enforcement")
  const fast = sdk.slice(sdk.indexOf("if (peek && peek.kind === \"small\")"), sdk.indexOf("const continued"))
  assert.match(fast, /finalizePage\(\)/, "fast path enforces after shaping")
  const stream = sdk.slice(sdk.indexOf("const result = await parseCappedStream(continued ?? cappedBodyChunks(response)"), sdk.indexOf("const fetchMessagesPage"))
  assert.match(stream, /finalizePage\(\)/, "streaming path enforces after shaping")
})

test("v1 page shaping defers budget enforcement until the page is complete", () => {
  const sdk = read("./lib/sdk-v1.ts")
  const shaper = shapeRowBody(sdk, "const shapePageRow = (row: unknown, trunc?: TruncationIndex) => {")
  assert.doesNotMatch(shaper, /enforcePageBudget\(/, "no per-row budget rescan")
  assert.match(sdk, /const finalizeShaped = \(\) => \{\s*\n\s*const capped = enforcePageBudget\(/, "one page-level enforcement")
  const fast = sdk.slice(sdk.indexOf("if (peek && peek.kind === \"small\")"), sdk.indexOf("const continued"))
  assert.match(fast, /finalizeShaped\(\)/, "fast path enforces after shaping")
  const streamStart = sdk.indexOf("const result = await parseCappedStream(continued ?? cappedBodyChunks(response)")
  const stream = sdk.slice(streamStart, sdk.indexOf("const out = rows.map", streamStart))
  assert.match(stream, /finalizeShaped\(\)/, "streaming path enforces after shaping")
})

test("transcript starts with a small first batch and root drops the unused modal provider", () => {
  const screen = read("../app/session/[id].tsx")
  assert.match(screen, /initialNumToRender=\{5\}/, "first batch must be bounded below RN's default 10")
  const layout = read("../app/_layout.tsx")
  assert.doesNotMatch(layout, /BottomSheetModalProvider/, "no BottomSheetModal is used anywhere")
  assert.match(layout, /name="connection\/\[id\]"/, "the connection edit route must stay intact")
})
