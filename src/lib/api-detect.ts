// Decide which server API a connection speaks, from the response envelope alone.
//
// Recorded against live servers:
//
//   2026-09-24:
//   opencode v2.0.16   GET /api/info       -> 401 (route exists, auth required)
//                                        -> 200 application/json when authenticated
//                      GET /global/health  -> 200 text/html   (SPA fall-through)
//   opencode 1.18.32   GET /api/info       -> 200 text/html   (SPA fall-through)
//                      GET /global/health  -> 200 application/json {healthy, version}
//   2026-12:
//   newer v2 builds    GET /api/info       -> 200 text/html   (route removed, SPA fall-through)
//                      GET /global/health  -> 200 text/html   (SPA fall-through)
//                      GET /api/health     -> 200 application/json {healthy: true} (no version)
//
// The discriminator is the content type, never the status code: an unknown route on
// either server answers 200 with the web SPA's HTML, which is exactly how a v1 server
// used to pass v2's health check and then fail on every later request.
//
// An auth-enabled v1 server also 401s /api/info (its auth middleware guards
// unknown routes before the SPA fall-through), so that 401 alone looks like
// a v2-with-auth answer. The tie-breaker is v1's health route, probed right
// after: on a v2 it SPA-falls-through to 200 HTML (verified on the live
// auth-enabled v2.0.16 above), while on a v1 it is a real route — JSON when
// unauthenticated routes are open, or the same 401 when auth is on.
//
// Kept free of transport imports so it runs under plain `node --test` (same
// pattern as api-error.ts / diagnostics-classify.ts).
export type ServerApi = "v1" | "v2"

export interface ServerIdentity {
  api: ServerApi
  version?: string
}

export interface ProbeResponse {
  status: number
  contentType: string
  body: string
}

/** Fetch one path and report the envelope. Implemented by sdk.ts over fetch. */
export type ProbeRequest = (path: string) => Promise<ProbeResponse>

function isJson(contentType: string): boolean {
  return contentType.includes("application/json")
}

/** 401/403 means the route exists but wants credentials — a route that does not
 *  exist would have fallen through to the SPA (200 HTML), so the API is known even
 *  though the body is not readable. */
function wantsAuth(status: number): boolean {
  return status === 401 || status === 403
}

function versionFrom(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as { version?: unknown }
    return typeof parsed.version === "string" ? parsed.version : undefined
  } catch {
    return undefined
  }
}

/** Classify a server from the two probes. Throws when neither route answers as JSON,
 *  which means the endpoint is not an opencode server we can talk to. */
export async function detectServerApi(probe: ProbeRequest): Promise<ServerIdentity> {
  // Fire all three probes together: a v1 server used to pay three serial
  // round-trips (and a cold start an 8s timeout per unreachable hop) before
  // the transport was known. They are read in the original priority order
  // below, so classification is unchanged; each rejection is captured now so
  // an unused probe can neither be unhandled nor delay an early answer.
  const settle = (promise: Promise<ProbeResponse>) =>
    promise.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    )
  const infoP = settle(probe("/api/info"))
  const healthP = settle(probe("/global/health"))
  const apiHealthP = settle(probe("/api/health"))

  const infoR = await infoP
  if (!infoR.ok) throw infoR.error
  const info = infoR.value
  if (isJson(info.contentType) && info.status < 300) {
    return { api: "v2", version: versionFrom(info.body) }
  }

  const healthR = await healthP
  if (!healthR.ok) throw healthR.error
  const health = healthR.value
  // A v1 health route: JSON when the server answers it open, or the same
  // 401/403 as /api/info when auth is on. A v2 never answers this path as
  // JSON or 401 — it SPA-falls-through to HTML — so either JSON or a
  // 401/403 here is proof of a v1, even one sitting behind the ambiguous
  // /api/info 401.
  if ((isJson(health.contentType) && health.status < 300) || wantsAuth(health.status)) {
    const version = versionFrom(health.body)
    return { api: "v1", ...(version ? { version } : {}) }
  }
  // Newer v2 builds removed /api/info and answer /api/health with JSON
  // { healthy: true } (no version field). Checked after the v1 tie-breaker:
  // a v1 401s unknown routes before the SPA fall-through, and that 401 must
  // not be read as a v2.
  const apiHealthR = await apiHealthP
  if (!apiHealthR.ok) throw apiHealthR.error
  const apiHealth = apiHealthR.value
  if ((isJson(apiHealth.contentType) && apiHealth.status < 300) || wantsAuth(apiHealth.status)) {
    const version = versionFrom(apiHealth.body)
    return { api: "v2", ...(version ? { version } : {}) }
  }

  // /api/info wanted credentials yet both health routes SPA-fell-through:
  // that is the older v2-with-auth shape.
  if (wantsAuth(info.status)) {
    return { api: "v2" }
  }

  throw new Error(
    "Unsupported server: /api/info, /global/health and /api/health all answered with HTML or errors. " +
      "This looks like an opencode web page, not a server API.",
  )
}

/** True when a detected server is old enough that v2-only affordances must be hidden. */
export function isLegacyApi(api: ServerApi | undefined): boolean {
  return api === "v1"
}
