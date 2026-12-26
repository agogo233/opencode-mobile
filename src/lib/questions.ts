export type PendingQuestion = {
  id: string
  sessionID: string
  questions: Array<{
    question: string
    header: string
    options: Array<{ label: string; description: string }>
    multiple?: boolean
    custom?: boolean
  }>
  tool?: { messageID: string; callID: string }
}

/** Field-wise equality for one pending question. Nested arrays/objects are
 * compared structurally — no JSON.stringify, which both allocates per call
 * and is key-order sensitive (the SSE and list endpoints shape the same
 * content through the same converter, but ordering must not be load-bearing). */
export function pendingQuestionSame(a: PendingQuestion, b: PendingQuestion): boolean {
  if (a.id !== b.id || a.sessionID !== b.sessionID) return false
  if ((a.tool?.messageID ?? "") !== (b.tool?.messageID ?? "")) return false
  if ((a.tool?.callID ?? "") !== (b.tool?.callID ?? "")) return false
  if (a.questions.length !== b.questions.length) return false
  return a.questions.every((qa, i) => {
    const qb = b.questions[i]
    if (qa.question !== qb.question || qa.header !== qb.header) return false
    if (!!qa.multiple !== !!qb.multiple) return false
    // `custom` defaults to allowed when omitted — QuestionPrompt renders
    // the custom-answer row unless custom === false. undefined must equal
    // true here, not false, or a v1 refresh (which omits the flag) would
    // never reconcile against a v2-shaped stored prompt.
    if ((qa.custom !== false) !== (qb.custom !== false)) return false
    if (qa.options.length !== qb.options.length) return false
    return qa.options.every((oa, j) => oa.label === qb.options[j].label && oa.description === qb.options[j].description)
  })
}

/** Array-level content equality (same order, same items). */
export function pendingQuestionsSame(a: PendingQuestion[], b: PendingQuestion[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (!pendingQuestionSame(a[i], b[i])) return false
  return true
}
