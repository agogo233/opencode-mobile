import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

// Source-structure guard for the v2 catalog endpoints (agent/command/provider).
// A single empty-bodied or missing response used to throw inside the mapping
// (body.data / defaultModel.data) and, with the old all-or-nothing publish,
// took down every picker (models, variants, commands) at once.

const here = path.dirname(fileURLToPath(import.meta.url))
const sdk = readFileSync(path.join(here, "sdk.ts"), "utf8")

test("v2 list endpoints tolerate an empty body", () => {
  assert.match(sdk, /body\?\.data \?\? \[\]\)\.map\(toAgent\)/, "agent.list must tolerate an empty body")
  assert.match(sdk, /body\?\.data \?\? \[\]\)\.map\(toCommand\)/, "command.list must tolerate an empty body")
})

test("the v2 provider catalog tolerates missing lists and a failing default endpoint", () => {
  const start = sdk.indexOf("provider: {")
  const block = sdk.slice(start, sdk.indexOf("config: {", start))
  assert.match(block, /\/api\/model\/default[\s\S]{0,160}?\.catch\(/, "a failing default-model endpoint must not fail the provider list")
  assert.match(block, /providers\?\.data \?\? \[\]/, "provider list must tolerate a missing body")
  assert.match(block, /models\?\.data \?\? \[\]/, "model list must tolerate a missing body")
  assert.match(block, /defaultModel\?\.data \?\? null/, "default model must tolerate a missing body")
})
