import { test } from "node:test"
import assert from "node:assert/strict"
import { createPageBudgetMeter, PAGE_CHAR_CAP } from "./message-merge.ts"
import type { MessageWithParts } from "./sdk.ts"

function row(id: string, textSize: number): MessageWithParts {
  return {
    info: { id, sessionID: "s", role: "assistant", time: { created: 0 } },
    parts: [{ id: `p-${id}`, messageID: id, sessionID: "s", type: "text", text: "x".repeat(textSize) }],
  }
}

test("page budget meter stays under the cap and only flags once exceeded", () => {
  const meter = createPageBudgetMeter()
  assert.equal(meter.add(row("a", 100)), false, "a small row fits")
  assert.equal(meter.add(row("b", PAGE_CHAR_CAP)), true, "crossing the char cap flags for enforcement")
  meter.reset([row("a", 100)])
  assert.equal(meter.add(row("c", 100)), false, "reset drops the already-enforced size")
})
