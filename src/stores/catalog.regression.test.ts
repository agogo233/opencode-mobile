import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

// Catalog caching regression guard: a transient catalog fetch failure used to
// be swallowed (.catch(() => [])), then `loaded` was flipped and `cachedAs`
// recorded anyway — one network blip left commands/agents/providers empty
// for the life of that connection. The fix is all-or-nothing: a failed fetch
// keeps the previously loaded data and leaves the cache slot unset so the
// next load() retries.
//
// catalog.ts imports the connections store (RN SecureStore), so it cannot be
// imported under plain node --test; the invariant is asserted on the source,
// same style as connections.regression.test.ts.

const here = path.dirname(fileURLToPath(import.meta.url))
const catalog = readFileSync(path.join(here, "catalog.ts"), "utf8")

test("each catalog fetch reports its own success", () => {
  assert.match(catalog, /async function fetchCatalog/)
  assert.match(catalog, /client\.agent\.list\(\)[\s\S]{0,60}?fetchCatalog/)
  assert.match(catalog, /!agentsR\.ok \|\| !commandsR\.ok \|\| !providersR\.ok/, "a failed fetch must abort the whole load")
})

test("the swallowed .catch(() => []) pattern is gone", () => {
  assert.doesNotMatch(catalog, /\.catch\(\(\) => \[\]\)/, "swallowed failures re-introduce the empty-catalog cache bug")
})

test("the cache slot is only recorded after a fully successful load", () => {
  const guard = catalog.indexOf("!agentsR.ok")
  const cache = catalog.indexOf("cachedAs.set(key, identity)")
  const loaded = catalog.indexOf("loaded: true")
  assert.ok(guard > 0 && loaded > guard && cache > guard, "loaded/cachedAs must sit behind the all-or-nothing guard")
})

test("the cache identity excludes lastConnected so switches reuse the catalog", () => {
  // A switch back to the same server must reuse the fetched catalog instead
  // of re-fetching three payloads; lastConnected changes on every switch.
  assert.doesNotMatch(catalog, /lastConnected \?\? 0/, "the identity must not include lastConnected")
  assert.match(catalog, /active\.url/, "the identity must key on the server URL")
  assert.match(catalog, /active\.username \?\? ""/, "the identity must key on the credential identity")
})

test("the in-flight guard keys on directory + connection identity", () => {
  assert.match(catalog, /const flightKey = `\$\{identity\}\\n\$\{key\}`/, "flight key must include the connection identity")
  assert.match(catalog, /loadInflightKey === flightKey/, "only the same directory AND connection may join a flight")
})

test("a connection switch mid-flight drops the stale catalog round", () => {
  const guard = catalog.indexOf("catalogIdentity(useConnections.getState().activeConnection) !== identity")
  const publish = catalog.indexOf("loaded: true")
  assert.ok(guard > 0 && publish > guard, "the stale-identity guard must sit before the catalog is published")
})
