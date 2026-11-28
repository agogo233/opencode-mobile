import { test } from "node:test"
import assert from "node:assert/strict"
import { deriveCompaction } from "./compaction-state.ts"
import type { Message } from "./sdk.ts"

const user = (id: string): Message => ({
  id,
  sessionID: "s1",
  role: "user",
  time: { created: 1 },
})

const assistant = (id: string, parentID: string, over: Partial<Message> = {}): Message => ({
  id,
  sessionID: "s1",
  role: "assistant",
  parentID,
  time: { created: 2 },
  summary: true,
  ...over,
})

test("no compaction ids derive to nothing", () => {
  assert.deepEqual(deriveCompaction([], [], true), { byID: {}, anyRunning: false })
})

test("pending round while the session is active is running", () => {
  const m = [user("u1"), assistant("a1", "u1")]
  const d = deriveCompaction(m, ["u1"], true)
  assert.equal(d.byID.u1, "running")
  assert.equal(d.anyRunning, true)
})

test("a finished summary without error is done and re-enables the command", () => {
  const m = [user("u1"), assistant("a1", "u1", { finish: "stop" })]
  const d = deriveCompaction(m, ["u1"], false)
  assert.equal(d.byID.u1, "done")
  assert.equal(d.anyRunning, false)
})

test("an errored summary is failed even while active", () => {
  const m = [user("u1"), assistant("a1", "u1", { error: { message: "boom" }, finish: "error" })]
  const d = deriveCompaction(m, ["u1"], true)
  assert.equal(d.byID.u1, "failed")
  assert.equal(d.anyRunning, false)
})

test("a stuck round (summary pending but the session idle) is failed, not running forever", () => {
  const m = [user("u1"), assistant("a1", "u1")]
  const d = deriveCompaction(m, ["u1"], false)
  assert.equal(d.byID.u1, "failed")
  assert.equal(d.anyRunning, false)
})

test("a round with no summary at all is running while active, failed when idle", () => {
  const m = [user("u1")]
  assert.equal(deriveCompaction(m, ["u1"], true).byID.u1, "running")
  assert.equal(deriveCompaction(m, ["u1"], false).byID.u1, "failed")
})

test("multiple rounds: each resolves independently, anyRunning reflects the live one", () => {
  const m = [
    user("u1"),
    assistant("a1", "u1", { finish: "stop" }),
    user("u2"),
    assistant("a2", "u2"),
  ]
  const d = deriveCompaction(m, ["u1", "u2"], true)
  assert.equal(d.byID.u1, "done")
  assert.equal(d.byID.u2, "running")
  assert.equal(d.anyRunning, true)
})

test("non-summary assistant messages are ignored", () => {
  const m = [
    user("u1"),
    assistant("a1", "u1"),
    { ...assistant("x", "u1", { summary: undefined }), id: "x" },
  ]
  // "x" carries no summary flag: it is not the round's answer.
  const d = deriveCompaction(m, ["u1"], true)
  assert.equal(d.byID.u1, "running")
})
