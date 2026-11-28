// Per-message compaction round state, derived from the transcript.
// Extracted from the session screen so it is unit-testable in isolation.
// `import type` is erased at runtime, so this module pulls in no RN/SDK code.
import type { Message } from "./sdk"

export type CompactionState = "running" | "done" | "failed"

export interface CompactionDerivation {
  // Compaction-state lookup keyed by the compaction user message's id.
  byID: Record<string, CompactionState>
  // True while at least one round is still running — disables the
  // "compact" command so a second round can't be fired mid-run.
  anyRunning: boolean
}

// A compaction round = the user message carrying the compaction part plus the
// assistant summary that answers it (summary: true, same parentID).
//   running — the summary hasn't reached a terminal state and the session is
//             (believed to be) active;
//   done    — the summary finished without error;
//   failed  — the summary errored, or it never completed while the session is
//             idle (a crash/abort left it stuck; "failed" here means
//             "incomplete", it never hangs the UI or locks the command).
export function deriveCompaction(messages: Message[], compactionIDs: string[], active: boolean): CompactionDerivation {
  const terminal = new Map<string, "done" | "failed" | "pending">()
  for (const m of messages) {
    if (m.role !== "assistant" || m.summary !== true) continue
    const key = m.parentID ?? ""
    if (m.error) terminal.set(key, "failed")
    else if (m.finish) terminal.set(key, "done")
    else terminal.set(key, "pending")
  }

  const byID: Record<string, CompactionState> = {}
  let anyRunning = false
  for (const id of compactionIDs) {
    const t = terminal.get(id)
    // No summary at all: a running round's summary is created before the LLM
    // pass starts, so its absence only means the round never got one.
    const s: CompactionState = t === "done" ? "done" : t === "failed" ? "failed" : active ? "running" : "failed"
    byID[id] = s
    if (s === "running") anyRunning = true
  }
  return { byID, anyRunning }
}
