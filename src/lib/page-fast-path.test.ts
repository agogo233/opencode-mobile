import { test } from "node:test"
import assert from "node:assert/strict"
import {
  CappedParseError,
  parseCappedStream,
  type TruncationIndex,
} from "./capped-json.ts"
import { parsePageBodyFast, pageCursor, pageRows } from "./page-fast-path.ts"
import { shapeV2Row } from "./v2-shape.ts"
import { enforcePageBudget } from "./message-merge.ts"
import type { MessageWithParts, Part } from "./sdk.ts"

// Bounded small-page fast path (#perf): native JSON.parse under the peek
// bound, then the SAME shape + page-cap pipeline the capped parser feeds.
// These tests pin the root/cursor contract and prove fast vs capped
// streaming produce identical shaped rows for small bodies.

async function streamParse(text: string, onMessageRow: (row: unknown, trunc: TruncationIndex) => void) {
  const bytes = new TextEncoder().encode(text)
  async function* gen() {
    for (let i = 0; i < bytes.length; i += 256 * 1024) yield bytes.subarray(i, i + 256 * 1024)
  }
  return parseCappedStream(gen(), { onMessageRow })
}

function v2Envelope(): string {
  return JSON.stringify({
    data: [
      { id: "m-a1", type: "assistant", time: { created: 2, completed: 9 }, model: { id: "gpt-x", providerID: "prov" }, agent: "build", content: [
        { type: "text", text: "hello **world** and a longer text " + "x".repeat(300), id: "t0" },
        { type: "tool", name: "bash", id: "tool-1", state: { status: "completed", content: [{ type: "text", text: "file-a\nfile-b" }] }, time: { created: 3, ran: 4 } },
      ] },
      { id: "m-u1", type: "user", time: { created: 1 }, text: "hi there" },
    ],
    cursor: { next: "c-2" },
  })
}

function v2ArrayRoot(): string {
  return JSON.stringify([
    { id: "m-u1", type: "user", time: { created: 1 }, text: "hi there" },
  ])
}

test("fast path: envelope root yields rows + envelope cursor", () => {
  const page = parsePageBodyFast(v2Envelope())
  assert.equal(page.rows.length, 2)
  assert.equal(page.cursor, "c-2")
})

test("fast path: top-level array root yields rows, no cursor", () => {
  const page = parsePageBodyFast(v2ArrayRoot())
  assert.equal(page.rows.length, 1)
  assert.equal(page.cursor, null)
})

test("fast path: a bare-string v2 cursor maps to null (matches the streaming derivation)", () => {
  assert.equal(parsePageBodyFast(JSON.stringify({ data: [], cursor: "c9" })).cursor, null)
})

test("fast path: one leading UTF-8 BOM is skipped like the capped parser's", () => {
  const page = parsePageBodyFast("\uFEFF" + v2ArrayRoot())
  assert.equal(page.rows.length, 1)
  assert.equal(page.cursor, null)
})

test("fast path: BOM-prefixed pages parse; BOM-only and garbage report malformed", () => {
  assert.equal(parsePageBodyFast("\uFEFF" + v2ArrayRoot()).rows.length, 1)
  for (const bad of ["\uFEFF", "\uFEFF{not json"]) {
    assert.throws(
      () => parsePageBodyFast(bad),
      (err: unknown) => err instanceof CappedParseError && err.kind === "malformed",
    )
  }
})

test("fast path: invalid JSON reports the capped parser's malformed kind", () => {
  assert.throws(
    () => parsePageBodyFast("{not json"),
    (err: unknown) => err instanceof CappedParseError && err.kind === "malformed",
  )
})

test("fast path: a root that is neither a row array nor an envelope reports malformed", () => {
  for (const bad of ['{"foo":1}', '"just a string"', "42", "null"]) {
    assert.throws(
      () => parsePageBodyFast(bad),
      (err: unknown) => err instanceof CappedParseError && err.kind === "malformed",
    )
  }
})

// The pageRows/pageCursor helpers are the shared contract the v1 and v2
// fetchers both rely on.
test("pageRows: array, envelope.data, and nothing else", () => {
  assert.equal(pageRows([1, 2])?.length, 2)
  assert.equal(pageRows({ data: [3] })?.length, 1)
  assert.equal(pageRows({ data: "nope" }), null)
  assert.equal(pageRows("x"), null)
  assert.equal(pageRows(null), null)
})

test("parity: fast path and capped streaming shape identical rows (envelope)", async () => {
  const text = v2Envelope()
  const fast = parsePageBodyFast(text)
  const fastRows: MessageWithParts[] = []
  for (const raw of fast.rows) {
    const shaped = shapeV2Row(raw as never, undefined, { targetMessage: false })
    if (shaped) {
      fastRows.push(shaped)
      const capped = enforcePageBudget(fastRows)
      fastRows.splice(0, fastRows.length, ...capped)
    }
  }
  let slowRows: MessageWithParts[] = []
  const slow = await streamParse(text, (row, trunc) => {
    const shaped = shapeV2Row(row as never, trunc, { targetMessage: false })
    if (shaped) {
      slowRows.push(shaped)
      const capped = enforcePageBudget(slowRows)
      slowRows.splice(0, slowRows.length, ...capped)
    }
  })
  assert.deepEqual(fastRows, slowRows, "fast and capped rows must shape identically")
  assert.equal(fast.rows.length, slow.rowCount)
  assert.equal(fast.cursor, (slow.value as { cursor?: { next?: string | null } }).cursor?.next ?? null)
})

test("parity: fast path and capped streaming shape identical rows (array root)", async () => {
  const text = v2ArrayRoot()
  const fast = parsePageBodyFast(text)
  const fastRows: MessageWithParts[] = []
  for (const raw of fast.rows) {
    const shaped = shapeV2Row(raw as never, undefined, { targetMessage: false })
    if (shaped) {
      fastRows.push(shaped)
      const capped = enforcePageBudget(fastRows)
      fastRows.splice(0, fastRows.length, ...capped)
    }
  }
  let slowRows: MessageWithParts[] = []
  await streamParse(text, (row, trunc) => {
    const shaped = shapeV2Row(row as never, trunc, { targetMessage: false })
    if (shaped) {
      slowRows.push(shaped)
      const capped = enforcePageBudget(slowRows)
      slowRows.splice(0, slowRows.length, ...capped)
    }
  })
  assert.deepEqual(fastRows, slowRows)
  assert.equal(pageCursor(JSON.parse(text)), null)
})

test("parity: a truncated part caps identically on both paths within the bound", async () => {
  // A tool output over the per-part cap still caps through the shared
  // pipeline, so the fast path cannot retain more than the capped parser.
  const text = JSON.stringify({
    data: [
      {
        id: "m-a1",
        type: "assistant",
        time: { created: 2, completed: 3 },
        content: [{ type: "tool", name: "bash", id: "tool-1", state: { status: "completed", content: [{ type: "text", text: "y".repeat(300 * 1024) }] } }],
      },
    ],
  })
  const fast = parsePageBodyFast(text)
  const fastRows: MessageWithParts[] = []
  for (const raw of fast.rows) {
    const shaped = shapeV2Row(raw as never, undefined, { targetMessage: false })
    if (shaped) fastRows.push(shaped)
  }
  const fastPart = fastRows[0].parts.find((p: Part) => p.type === "tool")
  assert.ok(fastPart?.truncated, "the over-cap tool output must stay truncated on the fast path")

  let slowRows: MessageWithParts[] = []
  await streamParse(text, (row, trunc) => {
    const shaped = shapeV2Row(row as never, trunc, { targetMessage: false })
    if (shaped) slowRows.push(shaped)
  })
  const slowPart = slowRows[0].parts.find((p: Part) => p.type === "tool")
  assert.equal(fastPart?.truncated?.originalBytes, slowPart?.truncated?.originalBytes)
  assert.equal(fastPart?.state?.output, slowPart?.state?.output)
})
