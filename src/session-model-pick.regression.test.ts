import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

// Source-structure guard: a model/agent/variant chosen manually in a session
// must not be overwritten when history messages finish loading (or replies
// arrive) and the "sync chip from latest message" effect re-runs. The pick is
// scoped to the session route id, and only the screen whose route id matches
// the active session may sync at all (backgrounded screens must stay silent).

const here = path.dirname(fileURLToPath(import.meta.url))
const screen = readFileSync(path.join(here, "..", "app", "session", "[id].tsx"), "utf8")

test("the message sync effect is scoped to the active session and yields to a manual pick", () => {
  const start = screen.indexOf("// Sync model chip from latest assistant message")
  const block = screen.slice(start, screen.indexOf("// Slash command handler", start))
  assert.match(block, /if \(!id \|\| currentSession\?\.id !== id\) return/, "only the active session screen may sync")
  assert.match(block, /if \(pickedSessionRef\.current === id\) return/, "the sync effect must skip a manual pick for this session")
  assert.match(block, /\[id, currentSession\?\.id, messages\?\.length\]/, "the effect must re-run when the route/session/messages change")
})

test("every manual model/agent/variant entry marks the session pick", () => {
  assert.match(screen, /const handleModelSelect = useCallback\([\s\S]{0,120}?pickedSessionRef\.current = id \?\? null[\s\S]{0,80}?setModel\(/, "model picker must mark the pick")
  assert.match(screen, /const handleAgentSelect = useCallback\([\s\S]{0,120}?pickedSessionRef\.current = id \?\? null[\s\S]{0,80}?setAgent\(/, "agent picker must mark the pick")
  assert.match(screen, /const handleVariantSelect = useCallback\([\s\S]{0,120}?pickedSessionRef\.current = id \?\? null[\s\S]{0,80}?setVariant\(/, "variant picker must mark the pick")
  assert.match(screen, /onSelect=\{handleModelSelect\}/, "ModelPicker must use the marking handler")
  assert.match(screen, /onSelect=\{handleAgentSelect\}/, "AgentPicker must use the marking handler")
  assert.match(screen, /onSelect=\{handleVariantSelect\}/, "VariantPicker must use the marking handler")
  assert.match(screen, /case "agent":\s*\n\s*setInput\(""\)\s*\n\s*pickedSessionRef\.current = id \?\? null\s*\n\s*cycleAgent\(\)/, "the /agent slash command must mark the pick")
  assert.match(screen, /onLongPress=\{\(\) => \{\s*\n\s*pickedSessionRef\.current = id \?\? null\s*\n\s*cycleAgent\(-1\)/, "long-press agent cycle must mark the pick")
})
