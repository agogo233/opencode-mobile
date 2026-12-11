import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

// Source-structure regression tests (same approach as
// message-bubble-selection.regression.test.ts): this repo's test runtime is
// node:test with no React Native renderer, so we assert on the real component
// source to pin the two regressions that the v0.4.31 merge left behind.

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (rel: string) => readFileSync(path.join(here, rel), "utf8")

test("ImageAttachments renders every attachment, not an empty strip", () => {
  const src = read("ImageAttachments.tsx")
  // The merge collapsed the strip to an empty <ScrollView>; pin the map back in.
  assert.match(src, /attachments\.map\(\(att, idx\)/)
  // Images keep a thumbnail, non-images fall back to a chip.
  assert.match(src, /isDeviceLoadableImage\(att\)/)
  assert.match(src, /<FileAttachmentChip/)
  // Both branches stay removable; the empty-container shape is gone.
  assert.match(src, /onRemove=\{\(\) => onRemove\(idx\)\}/)
  const scroll = src.slice(src.indexOf("<ScrollView"), src.indexOf("</ScrollView>"))
  assert.match(scroll, /attachments\.map\(/, "the strip must render its attachments, not sit empty")
})

test("MessageBubble does not duplicate the reasoning trace", () => {
  const src = read("MessageBubble.tsx")
  // #331 renders reasoning per-part (direct mode) and via ActivityGroup
  // (grouped modes). The pre-#331 joined inline block that could render the
  // same trace twice is gone, so guard against its reintroduction.
  assert.doesNotMatch(src, /reasoning\.length > 0 && <ReasoningBlock/, "the joined inline reasoning block must stay out of MessageBubble")
  // ActivityGroup remains the owner of the reasoning block in grouped display
  // modes.
  const group = read("ActivityGroup.tsx")
  assert.match(group, /<ReasoningBlock/)
})
