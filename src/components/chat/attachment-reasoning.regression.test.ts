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

test("MessageBubble renders reasoning exactly once in every display mode", () => {
  const src = read("MessageBubble.tsx")
  // The merge kept an unconditional ReasoningBlock AND the !grouped one, so a
  // full-mode bubble showed the same trace twice. Only the guarded form may
  // remain: in grouped modes ActivityGroup owns the block, in direct modes the
  // !grouped guard renders it.
  const blocks = src.split("reasoning.length > 0 && <ReasoningBlock").length - 1
  assert.equal(blocks, 1, "the inline ReasoningBlock must appear once, not duplicated")
  // The single block is the guarded one — it renders in direct modes and is
  // suppressed (owner = ActivityGroup) in grouped modes.
  assert.match(src, /!grouped && reasoning\.length > 0 && <ReasoningBlock/)
  // And ActivityGroup is the sole owner of the block when the message is grouped.
  const group = read("ActivityGroup.tsx")
  assert.match(group, /reasoning\.length > 0 && <ReasoningBlock/)
})
