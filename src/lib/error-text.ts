// Normalize heterogeneous server error shapes to the flat { message } shape
// the app consumes.
//
// opencode v1 reports errors as named objects ({ name, data: { message } })
// in session/message events and as plain strings in tool state; v2 already
// reports flat { message }. The UI uniformly reads `.message`, and the
// capping layer deletes error fields that lack one — so un-normalized v1
// errors vanish from history and render as the fixed fallback text live.
// The v1 client normalizes at its boundary (live SSE events + fetched
// history) before capping. Pure module: runs under plain `node --test`.

import { boundedStringify } from "./part-caps.ts"

export function errorText(err: unknown): string {
  if (err == null) return ""
  if (typeof err === "string") return err
  if (typeof err === "number" || typeof err === "boolean") return String(err)
  const e = err as { message?: unknown; data?: { message?: unknown } }
  if (typeof e.message === "string" && e.message) return e.message
  if (typeof e.data?.message === "string" && e.data.message) return e.data.message
  return boundedStringify(err)
}

const ABORT_NAMES = new Set(["messageabortederror", "abortederror"])

// A user-initiated abort that the server surfaces as a session.error (v1
// emits MessageAbortedError on stop; v2 maps interrupts to idle instead, so
// this never fires on the v2 path).
export function isAbortedError(err: unknown): boolean {
  if (err == null || typeof err !== "object") return false
  const e = err as { name?: unknown; data?: { name?: unknown } }
  const names = [e.name, e.data?.name]
  return names.some((n) => typeof n === "string" && ABORT_NAMES.has(n.toLowerCase()))
}

// Flatten one raw error field to the app shape. Preserves `name` (the abort
// detector consumes it) and collapses every other representation into
// `message`.
export function normalizeErrorField(err: unknown): { message: string; name?: string } | undefined {
  if (err == null) return undefined
  const name = typeof (err as { name?: unknown }).name === "string" ? (err as { name: string }).name : undefined
  const message = errorText(err)
  if (!message && !name) return undefined
  return name ? { message, name } : { message }
}
