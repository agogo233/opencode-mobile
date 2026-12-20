// Small-body message page fast path (#perf).
//
// The capped JSON tokenizer (capped-json.ts) is a char-by-char scanner that
// streams multi-MiB bodies row-by-row under byte budgets — the right tool
// for hostile payloads, the wrong one for the typical small page it
// handles most of the time (3-10x slower than native JSON.parse).
//
// For pages that fit the bounded peek in guarded-fetch (fastPageBodyMax),
// this module parses the whole text natively and hands the rows back to
// the exact same shaping pipeline (shapeV1Row/shapeV2Row +
// enforcePageBudget) the streaming parser feeds. What the fast path
// intentionally skips, within the bound:
//  - the parser's structural-string exact-or-error trip (a >1 Ki key in a
//    small body now passes through; per-part shaping still caps retained
//    strings, so retention bounds are unchanged);
//  - the per-row node/depth budgets (a 2 MiB body cannot grow a graph
//    large enough to threaten the 16 MiB read cap the reader already
//    enforced, and the parse is a transient spike — enforcePageBudget
//    trims retained bytes after parse on both paths).
// Anything over the bound streams through parseCappedStream untouched.

import { CappedParseError } from "./capped-json.ts"

/** Rows of a message page root: a top-level array (v1) or the `data`
 *  array of a v2 envelope. Returns null for a root that is neither. */
export function pageRows(root: unknown): unknown[] | null {
  if (Array.isArray(root)) return root
  const data = (root as { data?: unknown } | null)?.data
  if (Array.isArray(data)) return data
  return null
}

/** Next-page cursor for a page root: the v2 envelope's `cursor` field,
 *  shaped `{next}` (a bare string is NOT a v2 cursor — the streaming
 *  derivation `cursor?.next ?? null` maps it to null too). Mirrors what
 *  `result.value.cursor` of the streaming parse carries. */
export function pageCursor(root: unknown): string | null {
  const cursor = (root as { cursor?: { next?: string | null } | string } | null)?.cursor
  if (cursor && typeof cursor === "object") return cursor.next ?? null
  return null
}

export interface FastPage {
  rows: unknown[]
  cursor: string | null
}

/**
 * Parse a bounded page body. A non-JSON body or a root that is neither a
 * row array nor a row envelope reports `malformed` — the SAME
 * CappedParseError kind the capped parser throws for unbroken-but-invalid
 * input, so withGuardedFetch's transport-loss retry treats both paths
 * identically. A single leading UTF-8 BOM is skipped, exactly like the
 * capped parser's `bomChecked` gate.
 */
export function parsePageBodyFast(text: string): FastPage {
  let root: unknown
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  try {
    root = JSON.parse(body)
  } catch {
    throw new CappedParseError("malformed", "fast path: body is not valid JSON")
  }
  const rows = pageRows(root)
  if (rows === null) throw new CappedParseError("malformed", "fast path: page root must be a row array or row envelope")
  return { rows, cursor: pageCursor(root) }
}
