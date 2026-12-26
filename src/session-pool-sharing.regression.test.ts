import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

// Source-structure regression guard for request de-duplication:
// - root list and subagent section share one raw session pool (invalidated on
//   session create/delete);
// - metadata's project.current + path.get share one /api/location request;
// - v2 prompt sets model and agent in parallel before posting the prompt.

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (rel: string) => readFileSync(path.join(here, rel), "utf8")

test("loadSessions and loadChildren share a base-identity-keyed session pool", () => {
  const sessions = read("./stores/sessions.ts")
  assert.match(sessions, /function getSessionPool\(client: Client, force = false\)/, "a shared pool reader must exist")
  assert.match(sessions, /export function invalidateSessionPool\(\)/, "the pool must be invalidatable")
  assert.match(sessions, /function poolIdentity\(client: Client\): object/, "the key must follow the shared client base, not a fresh client object")
  assert.match(sessions, /useConnections\.getState\(\)\.clientBase \?\? client/)
  assert.match(sessions, /const pool = await getSessionPool\(client, fresh\)/, "loadSessions must allow forcing a fresh pool")
  assert.match(sessions, /const sessions = normalizeSessions\(pool, \{ roots: true, limit: 50 \}\)/, "loadSessions must derive roots from the shared pool")
  const childStart = sessions.indexOf("loadChildren: async")
  const childBlock = sessions.slice(childStart, sessions.indexOf("selectSession: async", childStart))
  assert.match(childBlock, /const pool = await getSessionPool\(client\)/, "loadChildren must reuse the pool")
  assert.doesNotMatch(childBlock, /client\.session\.list\(/, "loadChildren must not issue its own list request")
  assert.match(childBlock, /if \(gen !== sessionPoolSeq\)/, "stale loads must be discarded after a session event")
})

test("session events invalidate the pool and always track live children", () => {
  const events = read("./stores/events.ts")
  assert.match(events, /invalidateSessionPool\b/, "events must import the invalidator")
  const created = events.slice(events.indexOf('case "session.created":'), events.indexOf('case "session.deleted":'))
  assert.match(created, /invalidateSessionPool\(\)/, "creating a session must invalidate the pool")
  assert.doesNotMatch(created, /if \(!existing\) return \{\}/, "live-created children must be tracked before the first load")
  const updated = events.slice(events.indexOf('case "session.updated":'), events.indexOf('case "session.usage":'))
  assert.match(updated, /invalidateSessionPool\(\)/, "updating session metadata must invalidate the pool")
  const deleted = events.slice(events.indexOf('case "session.deleted":'), events.indexOf('case "message.removed":'))
  assert.match(deleted, /invalidateSessionPool\(\)/, "deleting a session must invalidate the pool")
})

test("v2 project.current and path.get coalesce their /api/location request", () => {
  const sdk = read("./lib/sdk.ts")
  assert.match(sdk, /let locationFlight: \{ key: string; promise:/, "an in-flight location request must be shared")
  assert.match(sdk, /const getLocation = \(\) => \{/, "a shared location reader must exist")
  const projectStart = sdk.indexOf("project: {")
  const project = sdk.slice(projectStart, sdk.indexOf("path: {", projectStart))
  assert.match(project, /const info = await getLocation\(\)/, "project.current must use the shared reader")
  const pathStart = sdk.indexOf("path: {", projectStart)
  assert.ok(pathStart > projectStart, "the path client anchor must resolve")
  const pathSection = sdk.slice(pathStart, sdk.indexOf("session: {", pathStart))
  assert.match(pathSection, /const info = await getLocation\(\)/, "path.get must use the shared reader")
})

test("v2 prompt sets model and agent in parallel", () => {
  const sdk = read("./lib/sdk.ts")
  const start = sdk.indexOf("prompt: async")
  const block = sdk.slice(start, sdk.indexOf("command: async", start))
  const batch = block.indexOf("await Promise.all([")
  const model = block.indexOf("/model`")
  const agent = block.indexOf("/agent`")
  const prompt = block.indexOf("await request(config, `/api/session/${sessionID}/prompt`")
  assert.ok(batch > 0 && prompt > batch, "model/agent posts must finish in a parallel batch before the prompt")
  assert.ok(model > batch && model < prompt, "the model request must be inside the parallel batch")
  assert.ok(agent > batch && agent < prompt, "the agent request must be inside the parallel batch")
})
