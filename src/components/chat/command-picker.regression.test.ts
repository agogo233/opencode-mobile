import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

// Regression guard for the slash-command discoverability fix (2026-11):
//  - the /compact builtin (removed as a no-op in 42fa36f) is back and now
//    really compacts: v1 servers via POST /session/:id/summarize, v2 via
//    POST /api/session/:id/compact
//  - the session screen shows a "command" chip next to the reasoning-effort
//    chip, opening a CommandPicker bottom sheet that fills the input
//  - custom commands come from the server catalog, so the session screen must
//    fall back to catalog.load() when the tab screen never ran
// This repo's runtime is React Native, so (same as wide-content-wrap) these
// assertions read the actual sources and check the markers that would prove a
// regression.

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (rel: string) => readFileSync(path.join(here, rel), "utf8")
const readScreen = () => read("../../../app/session/[id].tsx")

test("session screen renders the command chip and picker", () => {
  const screen = readScreen()
  assert.ok(screen.includes('testID="command-chip"'), "command chip must exist next to the variant chip")
  assert.ok(screen.includes("<CommandPicker"), "CommandPicker must be rendered")
  assert.ok(screen.includes("commands={allCommands}"), "picker must receive the merged command list")
  assert.ok(screen.includes("onSelect={handleSlashSelect}"), "picker selection must reuse the slash handler")
  assert.ok(screen.includes("commandSheetRef.current?.expand()"), "chip must open the picker sheet")
})

test("selecting a custom command fills and focuses the input", () => {
  const screen = readScreen()
  assert.ok(screen.includes('setInput(`/${cmd.trigger} `)'), "custom command must fill the input")
  assert.ok(screen.includes("chatInputRef.current?.focus()"), "input must be focused after filling")
})

test("compact is a real builtin command that compacts the session", () => {
  const screen = readScreen()
  assert.ok(screen.includes('trigger: "compact"'), "compact must be in the builtin command list")
  assert.ok(screen.includes('case "compact":'), "compact must have a dedicated handler")
  assert.match(screen, /\.compact\(\s*currentSession\.id,/, "handler must call session.compact")
})

test("both transports implement compact", () => {
  const v1 = read("../../lib/sdk-v1.ts")
  const v2 = read("../../lib/sdk.ts")
  const v1Compact = v1.slice(v1.indexOf("compact: ("), v1.indexOf("abort: (sessionID"))
  const v2Compact = v2.slice(v2.indexOf("compact: async"), v2.indexOf("// v2 replaces abort"))
  assert.ok(v1.includes("/session/${sessionID}/summarize"), "v1 must compact via summarize")
  assert.ok(v1.includes("COMPACT_TIMEOUT_MS"), "v1 summarize needs the extended timeout")
  assert.ok(v1.includes("const COMPACT_TIMEOUT_MS = 600_000"), "v1 summarize must allow long compactions")
  assert.ok(v1Compact.includes("signal?: AbortSignal"), "v1 compact must accept a cancellation signal")
  assert.ok(v1Compact.includes("compactInFlight.get(sessionID)"), "v1 compact must dedupe in-flight requests")
  assert.ok(v1Compact.includes("signal,"), "v1 summarize must receive the abort signal")
  assert.ok(v2.includes("/api/session/${sessionID}/compact"), "v2 must use the compact endpoint")
  assert.ok(v2Compact.includes("signal?: AbortSignal"), "v2 compact signature must mirror v1")
  assert.ok(v2Compact.includes("signal }"), "v2 compact must pass the abort signal to the request")
  assert.ok(
    v1.includes("compact requires the currently selected model"),
    "v1 compact must guard the missing model",
  )
})

test("custom commands dedupe against builtin triggers (v1 /command exposes /compact)", () => {
  const screen = readScreen()
  assert.ok(screen.includes("builtinTriggers"), "must compute the builtin trigger set for dedupe")
  assert.ok(
    screen.includes(".filter((cmd) => !builtinTriggers.has(cmd.name))"),
    "custom commands must drop server copies of builtin triggers",
  )
})

test("session screen reloads the catalog when it was never loaded", () => {
  const screen = readScreen()
  assert.ok(screen.includes("!catalogLoaded"), "catalog fallback must check loaded")
  assert.ok(screen.includes("catalogLoad()"), "catalog fallback must call load")
})

test("i18n catalogs carry every new key in both languages", () => {
  for (const rel of ["../../lib/i18n/en.json", "../../lib/i18n/zh-Hans.json"]) {
    const catalog = JSON.parse(read(rel))
    assert.ok(catalog.session.toolbar.command, `${rel} session.toolbar.command`)
    assert.ok(catalog.session.slash.compact.title, `${rel} session.slash.compact.title`)
    assert.ok(catalog.session.slash.compact.description, `${rel} session.slash.compact.description`)
    assert.ok(catalog.session.alerts.modelRequired, `${rel} session.alerts.modelRequired`)
    assert.ok(catalog.session.alerts.compactFailed, `${rel} session.alerts.compactFailed`)
    assert.ok(catalog.chat.commandPicker.title, `${rel} chat.commandPicker.title`)
  }
  // The compaction indicator copy exists in all three shipped locales.
  for (const rel of ["../../lib/i18n/en.json", "../../lib/i18n/zh-Hans.json", "../../lib/i18n/ru.json"]) {
    const catalog = JSON.parse(read(rel))
    for (const state of ["running", "done", "failed"]) {
      assert.ok(catalog.chat.compaction?.[state], `${rel} chat.compaction.${state}`)
    }
  }
})

test("a running compaction round disables the compact command end to end", () => {
  const picker = read("CommandPicker.tsx")
  const popover = read("SlashPopover.tsx")
  const screen = readScreen()
  assert.ok(popover.includes("disabled?: boolean"), "SlashCommand must carry the disabled flag")
  assert.ok(picker.includes("disabled={item.disabled}"), "sheet rows must be non-pressable when disabled")
  assert.ok(picker.includes("if (cmd.disabled) return"), "selecting a disabled row is a no-op")
  assert.ok(screen.includes("disabled: compactBusy"), "compact is greyed out while a round or request runs")
  assert.ok(screen.includes("if (compactBusy || compactInFlightRef.current) return"), "the handler refuses a second round")
})

test("compaction requests are locked and aborted on background or network loss", () => {
  const screen = readScreen()
  assert.ok(screen.includes("compactInFlightRef"), "a synchronous in-flight guard must exist")
  assert.ok(screen.includes("compactPendingRef"), "a pending-state ref must survive resume reconciliation")
  assert.ok(screen.includes("compactAbortRef.current?.abort()"), "in-flight compaction must be abortable")
  assert.ok(screen.includes("Network.addNetworkStateListener"), "network loss must abort pending compaction")
  assert.ok(screen.includes("if (next !== \"active\") abortCompact()"), "backgrounding must abort pending compaction")
  assert.ok(screen.includes("releaseCompactAfterResume"), "resume must reconcile and release an aborted request lock")
  assert.ok(screen.includes("compactBaselineIDsRef"), "new rounds must be tracked by id, not count")
  assert.ok(screen.includes("controller.signal"), "the compact call must receive the abort signal")
  assert.ok(screen.includes("err instanceof RequestTimeoutError"), "timeouts must be recognized by type")
  assert.ok(screen.includes("isRequestCancelled(err)"), "aborted requests must be recognized by helper")
  assert.ok(screen.includes("compactSeenRunningRef"), "round settlement must release a lost response lock")
})
