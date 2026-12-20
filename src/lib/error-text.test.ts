import assert from "node:assert/strict"
import { test } from "node:test"

import { errorText, isAbortedError, normalizeErrorField } from "./error-text.ts"

test("errorText returns plain strings untouched", () => {
  assert.equal(errorText("boom"), "boom")
})

test("errorText extracts a flat { message } object (v2 shape)", () => {
  assert.equal(errorText({ message: "provider timeout" }), "provider timeout")
})

test("errorText extracts the nested v1 { name, data: { message } } shape", () => {
  assert.equal(
    errorText({ name: "ProviderError", data: { message: "401 from upstream" } }),
    "401 from upstream",
  )
})

test("errorText prefers a present top-level message over data.message", () => {
  assert.equal(
    errorText({ message: "outer", data: { message: "inner" } }),
    "outer",
  )
})

test("errorText falls back to a bounded stringify for hostile objects", () => {
  const text = errorText({ name: "UnknownError", data: { detail: "x".repeat(10_000) } })
  assert.ok(text.length < 256 * 1024)
  assert.ok(text.includes("UnknownError"))
})

test("errorText handles numbers, booleans and null", () => {
  assert.equal(errorText(42), "42")
  assert.equal(errorText(false), "false")
  assert.equal(errorText(null), "")
  assert.equal(errorText(undefined), "")
})

test("isAbortedError matches v1 abort error names case-insensitively", () => {
  assert.equal(isAbortedError({ name: "MessageAbortedError" }), true)
  assert.equal(isAbortedError({ name: "messageabortederror" }), true)
  assert.equal(isAbortedError({ name: "AbortedError" }), true)
  assert.equal(isAbortedError({ data: { name: "MessageAbortedError" } }), true)
  assert.equal(isAbortedError({ name: "UnknownError" }), false)
  assert.equal(isAbortedError("MessageAbortedError"), false)
  assert.equal(isAbortedError(null), false)
  assert.equal(isAbortedError({ message: "aborted by user" }), false)
})

test("normalizeErrorField flattens every representation", () => {
  assert.equal(normalizeErrorField(null), undefined)
  assert.deepEqual(normalizeErrorField("boom"), { message: "boom" })
  assert.deepEqual(normalizeErrorField({ message: "flat" }), { message: "flat" })
  assert.deepEqual(normalizeErrorField({ name: "MessageAbortedError", data: { message: "stopped" } }), {
    message: "stopped",
    name: "MessageAbortedError",
  })
})
