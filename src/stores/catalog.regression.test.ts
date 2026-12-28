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
  assert.match(catalog, /agentsR\.ok \? null : "agent\.list"/, "a failed fetch must be recorded in the failed list")
})

test("the swallowed .catch(() => []) pattern is gone", () => {
  assert.doesNotMatch(catalog, /\.catch\(\(\) => \[\]\)/, "swallowed failures re-introduce the empty-catalog cache bug")
})

test("one failing catalog section does not blank the other pickers", () => {
  // v2 servers can fail or omit a single endpoint (command list, model
  // default, etc.). Publishing must be per-section: agents/commands/providers
  // each update independently, and the old all-or-nothing early return must
  // stay gone.
  assert.doesNotMatch(
    catalog,
    /if \(!agentsR\.ok \|\| !commandsR\.ok \|\| !providersR\.ok\)[\s\S]{0,120}?return/,
    "a single failing section must not abort the whole catalog round",
  )
  assert.match(catalog, /if \(anyOk\)/, "successful sections must publish on their own")
  assert.match(catalog, /failed\.length === 0/, "the cache/retire path must require every section to succeed")
})

test("the cache slot is only recorded after a fully successful load", () => {
  const guard = catalog.indexOf("failed.length === 0")
  const cache = catalog.indexOf("cachedAs.set(key, identity)")
  assert.ok(guard > 0 && cache > guard, "cachedAs must sit behind the all-sections-succeeded gate")
  assert.match(catalog, /next\.loaded = true/, "a fully successful publish marks the catalog loaded")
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
  const publish = catalog.indexOf("next.loaded = true")
  assert.ok(guard > 0 && publish > guard, "the stale-identity guard must sit before the catalog is published")
})

test("a failed load logs what failed instead of failing silently", () => {
  const guard = catalog.indexOf("if (failed.length > 0)")
  assert.ok(guard > 0, "the failed-sections check must exist")
  assert.match(catalog, /log\.warn\("Catalog", "load failed/, "a failed load must log instead of failing silently")
  assert.match(catalog, /"agent\.list"|agent\.list/, "the log must name the failed fetch")
})

test("a failed load schedules a bounded retry instead of giving up", () => {
  assert.match(catalog, /CATALOG_RETRY_DELAY_MS = 2000/, "retry must be bounded/short")
  assert.match(catalog, /CATALOG_RETRY_LIMIT = 1/, "retry must be bounded to one attempt")
  assert.match(catalog, /scheduleCatalogRetry\(flightKey, directory, seq\)/, "a failed load must schedule a retry")
  assert.match(catalog, /clearCatalogRetry\(flightKey\)/, "a successful publish must retire any pending retry")
})

test("a partial round from a new connection drops the old server's failed sections", () => {
  assert.match(catalog, /publishedIdentity !== null && publishedIdentity !== identity/, "a partial round must know the previous server differs")
  assert.match(catalog, /next\.providers = \[\]/, "a failed provider section must not keep the previous server's models")
  assert.match(catalog, /next\.agents = \[\]/, "a failed agent section must not keep the previous server's agents")
  assert.match(catalog, /next\.commands = \[\]/, "a failed command section must not keep the previous server's commands")
})

test("a stale load round cannot publish over a newer target", () => {
  const seq = catalog.indexOf("const seq = ++loadSeq")
  const guard = catalog.indexOf("if (seq !== loadSeq) return")
  const publish = catalog.indexOf("if (anyOk)")
  assert.match(catalog, /let loadSeq = 0/, "load rounds need a monotonic sequence")
  assert.ok(seq > 0 && guard > seq && publish > guard, "a superseded round must drop before publishing/caching")
  const client = catalog.indexOf("if (!client) return")
  assert.ok(client > 0 && seq > client, "a no-client call must not invalidate a valid in-flight round")
  const cache = catalog.indexOf("cachedAs.get(key) === identity")
  const bump = catalog.indexOf("loadSeq++", cache)
  assert.ok(cache > 0 && bump > cache && bump < catalog.indexOf("const inflight", cache), "a cached target must also advance the sequence past older rounds")
  assert.match(catalog, /loadSeq\+\+\s*\n\s*loadInflight = null\s*\n\s*loadInflightKey = ""/, "a cached target must drop the stale in-flight slot")
  assert.match(catalog, /cachedAs\.clear\(\)/, "publishing a new target must invalidate cache entries that no longer match the store")
})

test("a delayed retry only fires for the still-current target", () => {
  assert.match(catalog, /scheduleCatalogRetry\(flightKey, directory, seq\)/, "schedule must capture the round sequence")
  assert.match(catalog, /const currentKey = `\$\{catalogIdentity\(active\)\}\\n\$\{directory \?\? ""\}`/, "the timer must recompute the current target key")
  const guard = catalog.indexOf("if (seq !== loadSeq || currentKey !== key)")
  const retry = catalog.indexOf("retrying = true", guard)
  const call = catalog.indexOf(".load(directory)", guard)
  assert.ok(guard > 0 && retry > guard && call > retry, "a superseded/retargeted retry must not call load()")
  assert.match(catalog, /retryAttemptsByKey\.delete\(key\)\s*\n\s*return/, "a skipped retry must release its quota slot")
})

test("the retry quota uses one consistent key so reset actually lands", () => {
  // Guard the retry-failure deadlock: schedule, reset and clear must all key
  // on the same slot. Keying the reset by directory alone while the quota is
  // stored under flightKey (identity + directory) would delete the wrong
  // entry, leave the quota at its limit, and permanently disable auto-retry
  // for that directory.
  assert.match(catalog, /scheduleCatalogRetry\(flightKey, directory, seq\)/, "schedule must key on flightKey")
  assert.match(catalog, /retryAttemptsByKey\.delete\(key\)/, "clear must delete the keyed slot")
  assert.match(catalog, /clearCatalogRetry\(flightKey\)/, "clear must key on flightKey")
  assert.match(catalog, /retryAttemptsByKey\.get\(key\)/, "quota check must read the same key passed in")
})

test("the retry quota is consumed by the timer, not leaked", () => {
  // Guard against the retry-failure deadlock: the timer callback must mark
  // the reload as a retry (retrying=true) so a second failure stops the auto
  // loop, while a later user-triggered load() resets the budget for that
  // directory instead of staying throttled forever.
  assert.match(catalog, /retrying = true/, "the timer must mark the reload as an auto-retry")
  assert.match(catalog, /if \(!retrying\) clearCatalogRetry\(flightKey\)/, "a user load must reset the retry budget and drop a pending timer")
  assert.match(catalog, /retrying = false/, "the retry flag must clear after the reload settles")
  assert.match(catalog, /retryAttemptsByKey = new Map/, "the retry quota must be per-directory")
})

test("the retry log unwraps Error messages", () => {
  assert.match(catalog, /function errorMessage\(/, "an Error must be unwrapped to its message")
  assert.match(catalog, /errorMessage\(agentsR\.error\)/, "the log must carry the unwrapped error detail")
})
