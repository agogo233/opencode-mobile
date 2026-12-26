import assert from "node:assert/strict"
import { test } from "node:test"

import { detectServerApi, isLegacyApi, type ProbeResponse } from "./api-detect.ts"

// Every fixture below is a real response recorded on 2026-09-24 from a live server:
// opencode v2.0.16 (100.77.13.76:4096) and opencode 1.18.32 (`opencode serve`).
const SPA_HTML =
  '<!doctype html> <html lang="en" style="background-color: var(--v2-background-bg-deep, #fafafa)"> <head>'

function probe(responses: Record<string, ProbeResponse>) {
  return async (path: string): Promise<ProbeResponse> => {
    const found = responses[path]
    if (!found) throw new Error(`probe not stubbed: ${path}`)
    return found
  }
}

test("detectServerApi reads a v2 server from its JSON /api/info", async () => {
  const identity = await detectServerApi(
    probe({
      "/api/info": {
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ version: "2.0.16", pid: 2967, urls: ["http://100.77.13.76:4096"] }),
      },
    }),
  )
  assert.deepEqual(identity, { api: "v2", version: "2.0.16" })
})

test("detectServerApi still classifies v2 when /api/info only answers 401", async () => {
  // Recorded unauthenticated against v2.0.16: the route exists and demands a password,
  // while every v1 route on the same host falls through to the SPA. The 401
  // alone is ambiguous (an auth-enabled v1 also 401s unknown routes), so the
  // health probe breaks the tie: on a v2 it SPA-falls-through to HTML — and
  // so does /api/health, a route only newer v2 builds have.
  const identity = await detectServerApi(
    probe({
      "/api/info": { status: 401, contentType: "", body: "" },
      "/global/health": { status: 200, contentType: "text/html", body: SPA_HTML },
      "/api/health": { status: 200, contentType: "text/html", body: SPA_HTML },
    }),
  )
  assert.deepEqual(identity, { api: "v2" })
})

test("detectServerApi classifies an auth-enabled v1 (both routes 401) as v1", async () => {
  // An auth-enabled v1 guards unknown routes with its auth middleware, so
  // /api/info 401s exactly like a v2-with-auth. The tie-breaker is
  // /global/health — a real v1 route that 401s under the same middleware.
  const identity = await detectServerApi(
    probe({
      "/api/info": { status: 401, contentType: "", body: "" },
      "/global/health": { status: 401, contentType: "", body: "" },
    }),
  )
  assert.deepEqual(identity, { api: "v1" })
})

test("detectServerApi falls back to /global/health for a v1 server", async () => {
  // Recorded against 1.18.32: /api/info is not a route there, so it serves the SPA
  // with a 200. Treating that 200 as a healthy v2 connection is the bug this guards.
  const identity = await detectServerApi(
    probe({
      "/api/info": { status: 200, contentType: "text/html", body: SPA_HTML },
      "/global/health": { status: 200, contentType: "application/json", body: '{"healthy":true,"version":"1.18.32"}' },
    }),
  )
  assert.deepEqual(identity, { api: "v1", version: "1.18.32" })
})

test("detectServerApi classifies v1 when health demands a password", async () => {
  const identity = await detectServerApi(
    probe({
      "/api/info": { status: 200, contentType: "text/html", body: SPA_HTML },
      "/global/health": { status: 401, contentType: "", body: "" },
    }),
  )
  assert.deepEqual(identity, { api: "v1" })
})

test("detectServerApi classifies a newer v2 server from its JSON /api/health", async () => {
  // Recorded 2026-12 against a newer v2 build: /api/info is no longer a route
  // (SPA fall-through), and neither is /global/health — only /api/health
  // answers JSON, without a version field.
  const identity = await detectServerApi(
    probe({
      "/api/info": { status: 200, contentType: "text/html", body: SPA_HTML },
      "/global/health": { status: 200, contentType: "text/html", body: SPA_HTML },
      "/api/health": { status: 200, contentType: "application/json", body: '{"healthy":true}' },
    }),
  )
  assert.deepEqual(identity, { api: "v2" })
})

test("detectServerApi classifies a newer v2 server whose /api/health demands a password", async () => {
  // A newer v2 that only guards real routes: unknown paths SPA-fall-through
  // while /api/health 401s. The v1 check runs first, so this 401 — unlike a
  // v1's — cannot be an unknown-route guard: it proves the route exists.
  const identity = await detectServerApi(
    probe({
      "/api/info": { status: 200, contentType: "text/html", body: SPA_HTML },
      "/global/health": { status: 200, contentType: "text/html", body: SPA_HTML },
      "/api/health": { status: 401, contentType: "", body: "" },
    }),
  )
  assert.deepEqual(identity, { api: "v2" })
})

test("detectServerApi rejects a server that answers HTML everywhere", async () => {
  await assert.rejects(
    detectServerApi(
      probe({
        "/api/info": { status: 200, contentType: "text/html", body: SPA_HTML },
        "/global/health": { status: 200, contentType: "text/html", body: SPA_HTML },
        "/api/health": { status: 200, contentType: "text/html", body: SPA_HTML },
      }),
    ),
    /\/api\/info, \/global\/health and \/api\/health all answered with HTML or errors/,
  )
})

test("detectServerApi starts all three probes together, not serially", async () => {
  const requested: string[] = []
  let release: (() => void) | null = null
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const identity = detectServerApi(async (path) => {
    requested.push(path)
    await gate
    if (path === "/api/info") {
      return { status: 200, contentType: "application/json", body: JSON.stringify({ version: "1.18.32" }) }
    }
    return { status: 200, contentType: "text/html", body: SPA_HTML }
  })
  assert.deepEqual(requested.sort(), ["/api/health", "/api/info", "/global/health"], "all probes must start before any resolves")
  release?.()
  assert.deepEqual(await identity, { api: "v2", version: "1.18.32" })
})

test("isLegacyApi only reports v1", () => {
  assert.equal(isLegacyApi("v1"), true)
  assert.equal(isLegacyApi("v2"), false)
  assert.equal(isLegacyApi(undefined), false)
})
