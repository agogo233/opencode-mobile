import test from "node:test"
import assert from "node:assert/strict"
import { pendingQuestionSame, pendingQuestionsSame } from "./questions.ts"

const base = {
  id: "q1",
  sessionID: "s1",
  questions: [
    {
      question: "Proceed?",
      header: "Confirm",
      options: [
        { label: "Yes", description: "" },
        { label: "No", description: "" },
      ],
      multiple: false,
      custom: false,
    },
  ],
}

test("pendingQuestionSame: identical content matches", () => {
  assert.ok(pendingQuestionSame(base, { ...base }))
})

test("pendingQuestionSame: field change mismatches", () => {
  assert.ok(!pendingQuestionSame(base, { ...base, id: "q2" }))
  assert.ok(!pendingQuestionSame(base, { ...base, sessionID: "s2" }))
  assert.ok(!pendingQuestionSame(base, { ...base, tool: { messageID: "m1", callID: "c1" } }))
})

test("pendingQuestionSame: nested question field change mismatches", () => {
  const changed = {
    ...base,
    questions: [{ ...base.questions[0], question: "Abort?" }],
  }
  assert.ok(!pendingQuestionSame(base, changed))
})

test("pendingQuestionSame: option change mismatches", () => {
  const changed = {
    ...base,
    questions: [
      {
        ...base.questions[0],
        options: [
          { label: "Yes", description: "" },
          { label: "No", description: "later" },
        ],
      },
    ],
  }
  assert.ok(!pendingQuestionSame(base, changed))
})

test("pendingQuestionSame: absent tool on both sides matches", () => {
  assert.ok(pendingQuestionSame(base, base))
})

test("pendingQuestionSame: matching tool and flag defaults match by UI semantics", () => {
  const withTool = { ...base, tool: { messageID: "m1", callID: "c1" } }
  assert.ok(pendingQuestionSame(withTool, { ...withTool }))
  // `multiple` omitted defaults to false; `custom` omitted defaults to
  // allowed (true) — the QuestionPrompt rendering semantics.
  const implicit = { ...base, questions: [{ question: "Proceed?", header: "Confirm", options: base.questions[0].options }] }
  const explicit = {
    ...base,
    questions: [{ ...base.questions[0], multiple: false, custom: true }],
  }
  assert.ok(pendingQuestionSame(implicit, explicit))
  const disallowed = { ...base, questions: [{ ...base.questions[0], custom: false }] }
  assert.ok(!pendingQuestionSame(implicit, disallowed), "omitted custom must not equal custom:false")
})

test("pendingQuestionsSame: reference equality short-circuits", () => {
  const arr = [base]
  assert.ok(pendingQuestionsSame(arr, arr))
})

test("pendingQuestionsSame: same content, different array reference matches", () => {
  assert.ok(pendingQuestionsSame([base], [{ ...base }]))
})

test("pendingQuestionsSame: length and order sensitivity", () => {
  const other = { ...base, id: "q2" }
  assert.ok(!pendingQuestionsSame([base], [base, other]))
  assert.ok(!pendingQuestionsSame([base, other], [other, base]))
})
