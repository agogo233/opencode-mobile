import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

// Streaming-perf regression guard: the #331 byte-bound merge followed the
// upstream screen-level parts subscription and dropped the local row-level
// design, re-introducing the per-token full-screen rebuild and the
// per-token markdown re-parse that made long replies jank.
//
// A streamed token must re-render only its own bubble (row-level parts
// subscription in MessageBubble), and the markdown re-parse must stay
// windowed, not per-token.
//
// Same style as the other regression tests in this repo: node --test
// cannot render React Native, so the markers are asserted on the sources.

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (rel: string) => readFileSync(path.join(here, rel), "utf8")

test("the session screen does not subscribe to the per-token parts map", () => {
  const screen = read("../../../app/session/[id].tsx")
  assert.doesNotMatch(
    screen,
    /useSessions\(\(s\) => s\.parts\)/,
    "a screen-level s.parts subscription re-renders the whole transcript on every streamed token",
  )
})

test("rows carry a parts snapshot read through getState(), not a subscription", () => {
  const screen = read("../../../app/session/[id].tsx")
  assert.match(
    screen,
    /useSessions\.getState\(\)\.parts/,
    "messageData must read the parts snapshot on rebuild, so parts-only updates leave the screen untouched",
  )
})

test("the bubble owns its row's parts; the screen does not pass them", () => {
  const screen = read("../../../app/session/[id].tsx")
  const bubble = read("MessageBubble.tsx")
  assert.doesNotMatch(
    screen,
    /parts=\{item\.parts\}/,
    "passing a snapshot into the bubble freezes its content — the bubble must subscribe on its own",
  )
  assert.match(bubble, /useBubbleParts\(message\.id, providedParts\)/, "the row-level subscription must stay in MessageBubble")
  assert.match(bubble, /useSessions\(\(s\) => s\.parts\[messageID\]\)/, "the bubble's own parts selector must stay")
})

test("the markdown re-parse stays windowed, not per-token", () => {
  const md = read("../markdown/Markdown.tsx")
  assert.match(md, /STREAM_PARSE_INTERVAL_MS = 50/, "the parse throttle window must stay 50ms")
  assert.match(
    md,
    /useThrottledValue\(children \?\? "", STREAM_PARSE_INTERVAL_MS\)/,
    "the streamed text must feed the chunker through the throttle",
  )
})

test("tool/activity/reasoning/diff/stub surfaces are memoized with reference comparators", () => {
  for (const rel of ["ToolCallCard.tsx", "ActivityGroup.tsx", "ReasoningBlock.tsx", "DiffView.tsx", "StubRow.tsx"]) {
    const src = read(rel)
    assert.match(src, /export const \w+ = memo\(/, `${rel} must export a memo component`)
  }
  const card = read("ToolCallCard.tsx")
  assert.match(card, /prev\.tool === next\.tool/, "tool cards bail on unchanged part references")
  const group = read("ActivityGroup.tsx")
  assert.match(group, /prev\.toolParts === next\.toolParts/, "activity groups bail on unchanged part arrays")
})

test("the bubble memoizes derived arrays and load callbacks", () => {
  const bubble = read("MessageBubble.tsx")
  assert.match(bubble, /const toolParts = useMemo\(/, "derived tool parts must keep a stable reference")
  assert.match(bubble, /const loadFull = useMemo\(/, "load-full callback must be stable per message")
  assert.match(bubble, /const loadPart = useMemo\(/, "load-part callback must be stable per message")
  assert.match(bubble, /const toggleActivity = useCallback\(/, "activity toggle must be stable per message")
  assert.doesNotMatch(bubble, /onToggle=\{\(\) => onToggleActivity/, "an inline toggle defeats the group memo")
})

test("live tool cards are windowed with the newest card mounted", () => {
  const bubble = read("MessageBubble.tsx")
  assert.match(bubble, /visibleToolCards\(toolParts, toolWindows, MAX_INITIAL_TOOL_CARDS, true\)/)
  const group = read("ActivityGroup.tsx")
  assert.match(group, /visibleToolCards\(\s*toolParts,\s*toolWindows,\s*MAX_INITIAL_TOOL_CARDS,\s*live,?\s*\)/)
  assert.doesNotMatch(group, /live\s*\n?\s*\? \{ visible: toolParts/, "live groups must not mount every card")
})
