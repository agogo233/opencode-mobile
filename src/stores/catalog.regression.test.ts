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

test("a failed load logs what failed instead of failing silently", () => {
  const guard = catalog.indexOf("!agentsR.ok || !commandsR.ok || !providersR.ok")
  assert.ok(guard > 0, "the all-or-nothing guard must exist")
  assert.match(catalog, /log\.warn\("Catalog", "load failed/, "a failed load must log instead of failing silently")
  assert.match(catalog, /"agent\.list"|agent\.list/, "the log must name the failed fetch")
})

test("a failed load schedules a bounded retry instead of giving up", () => {
  assert.match(catalog, /CATALOG_RETRY_DELAY_MS = 2000/, "retry must be bounded/short")
  assert.match(catalog, /CATALOG_RETRY_LIMIT = 1/, "retry must be bounded to one attempt")
  assert.match(catalog, /scheduleCatalogRetry\(flightKey, directory\)/, "a failed load must schedule a retry")
  assert.match(catalog, /clearCatalogRetry\(flightKey\)/, "a successful publish must retire any pending retry")
})

test("the retry quota uses one consistent key so reset actually lands", () => {
  // Guard the retry-failure deadlock: schedule, reset and clear must all key
  // on the same slot. Keying the reset by directory alone while the quota is
  // stored under flightKey (identity + directory) would delete the wrong
  // entry, leave the quota at its limit, and permanently disable auto-retry
  // for that directory.
  assert.match(catalog, /scheduleCatalogRetry\(flightKey, directory\)/, "schedule must key on flightKey")
  assert.match(catalog, /retryAttemptsByKey\.delete\(flightKey\)/, "reset must delete the flightKey slot")
  assert.match(catalog, /clearCatalogRetry\(flightKey\)/, "clear must key on flightKey")
  assert.match(catalog, /retryAttemptsByKey\.get\(key\)/, "quota check must read the same key passed in")
})

test("the retry quota is consumed by the timer, not leaked", () => {
  // Guard against the retry-failure deadlock: the timer callback must mark
  // the reload as a retry (retrying=true) so a second failure stops the auto
  // loop, while a later user-triggered load() resets the budget for that
  // directory instead of staying throttled forever.
  assert.match(catalog, /retrying = true/, "the timer must mark the reload as an auto-retry")
  assert.match(catalog, /if \(!retrying\) retryAttemptsByKey\.delete\(flightKey\)/, "a user load must reset the retry budget")
  assert.match(catalog, /retrying = false/, "the retry flag must clear after the reload settles")
  assert.match(catalog, /retryAttemptsByKey = new Map/, "the retry quota must be per-directory")
})

test("the retry log unwraps Error messages", () => {
  assert.match(catalog, /firstError instanceof Error/, "an Error must be unwrapped to its message")
  assert.match(catalog, /errorDetail/, "the log must carry the unwrapped error detail")
})
