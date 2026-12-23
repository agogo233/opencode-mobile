import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

// Transition-window stagger regression guard (#perf):
//
// Session-open and pop-back jank is caused by fetches whose body parse and
// store writes land INSIDE the native push/pop transition window (native-stack
// animations run natively, so the JS-thread work is what blocks first paint).
// Non-critical fetches (subagent children list, compaction probe, and the
// sessions-list refresh on re-focus) are deferred just past the ~300ms window.
//
// Same style as the other regression tests in this repo: node --test cannot
// render React Native, so the markers are asserted on the sources.

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (rel: string) => readFileSync(path.join(here, rel), "utf8")

test("the compaction probe defers its full messages fetch past the transition", () => {
  const screen = read("../app/session/[id].tsx")
  assert.match(
    screen,
    /const timer = setTimeout\(\(\) => \{\n\s*if \(cancelled\) return\n\s*sessionClient\.session/,
    "the probe must wait past the push transition before fetching",
  )
  assert.match(screen, /clearTimeout\(timer\)/, "the probe must cancel its pending fetch on cleanup")
})

test("the subagent children fetch defers past the transition", () => {
  const section = read("../src/components/chat/SubagentSection.tsx")
  assert.match(
    section,
    /const timer = setTimeout\(\(\) => void loadChildren\(parentId\), 350\)/,
    "the children list must load after the transition window",
  )
  assert.match(section, /clearTimeout\(timer\)/, "the children fetch must cancel on blur")
})

test("the sessions list refreshes immediately on cold start but defers on re-focus", () => {
  const index = read("../app/(tabs)/index.tsx")
  assert.match(index, /const firstListFocusRef = useRef\(true\)/, "a cold-start focus must run immediately")
  assert.match(
    index,
    /setTimeout\(\(\) => \{\n\s*loadSessions\(\)\n\s*refreshProject\(\)\n\s*\}, 350\)/,
    "re-focus (pop-back) must defer the refresh past the transition",
  )
  assert.match(index, /clearTimeout\(timer\)/, "the deferred refresh must cancel on blur")
})

test("a connection switch loads the list immediately, not after the deferral", () => {
  // Switching connections clears the client and republishes it on completion;
  // the re-focus deferral must be bypassed for that transition so the list
  // reacts without the user re-tapping the tab.
  const index = read("../app/(tabs)/index.tsx")
  assert.match(index, /lastClientRef = useRef<typeof client>\(null\)/, "the list must track the last loaded client")
  assert.match(index, /const clientChanged = client !== lastClientRef\.current/, "a client change must be detected")
  assert.match(index, /firstListFocusRef\.current \|\| clientChanged/, "a client change must load immediately")
})
