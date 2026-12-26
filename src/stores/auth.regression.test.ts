import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

// Source-structure regression guard: auth.initialize used to await four
// independent native/secure-store calls one after another on the cold-start
// gate. They must be issued together (auth.ts imports native modules, so it
// cannot be imported under plain node --test).

const here = path.dirname(fileURLToPath(import.meta.url))
const src = readFileSync(path.join(here, "auth.ts"), "utf8")

test("auth initialization runs its native and storage lookups in parallel", () => {
  const start = src.indexOf("initialize: async")
  const block = src.slice(start, src.indexOf("authenticate: async", start))
  const batch = block.slice(block.indexOf("Promise.all(["), block.indexOf("])", block.indexOf("Promise.all([")))
  assert.match(block, /const typesP = LocalAuthentication\.supportedAuthenticationTypesAsync\(\)/, "biometric type lookup must start before awaiting the batch")
  assert.match(batch, /hasHardwareAsync\(\)/, "hardware check must be in the batch")
  assert.match(batch, /isEnrolledAsync\(\)/, "enrollment check must be in the batch")
  assert.match(batch, /\btypesP,/, "biometric type lookup must join the batch")
  assert.match(batch, /getItemAsync\(AUTH_SETTINGS_KEY\)/, "settings read must be in the batch")
  assert.match(block, /if \(hasBiometrics && !typesR\.ok\) throw typesR\.error/, "a biometric-type failure must only matter when biometrics are in use")
  assert.equal((block.match(/await LocalAuthentication\./g) ?? []).length, 0, "no native call may stay serial")
})
