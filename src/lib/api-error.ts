// Pure classification of HTTP auth failures, extracted so it's unit-testable
// under plain `node --test` without pulling in expo/fetch (sdk.ts is RN-only)
// — same pattern as diagnostics-classify.ts.
//
// Why this exists: sdk.ts's request()/events() used to throw a generic Error
// for every non-2xx response, so call sites (the SSE reconnect loop, screen
// error states) had no way to tell "your password is wrong" apart from "the
// server is briefly unreachable" — a 401 got treated like any transient
// failure and retried forever (see events.ts's reconnect loop / issue #76).

/** Thrown for any non-2xx HTTP response, carrying the status code so callers
 *  can distinguish e.g. 404 (older server, endpoint missing) or 409 (session
 *  busy) from other failures without parsing the message string. */
export class ApiError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = "ApiError"
    this.status = status
  }
}

/** Thrown when the server responds 401/403, so call sites can distinguish
 *  "bad credentials" from any other failure (network error, 5xx, timeout)
 *  instead of catching a generic Error. Extends ApiError so generic HTTP
 *  error handling still sees it. */
export class ApiAuthError extends ApiError {
  constructor(status: number, message: string) {
    super(status, message)
    this.name = "ApiAuthError"
  }
}

/** True for HTTP statuses that mean "your credentials are wrong", as opposed
 *  to transient/network/server failures that should keep retrying. */
export function isAuthStatus(status: number): boolean {
  return status === 401 || status === 403
}

/** Build the right error type for a failed HTTP response. */
export function apiErrorFor(status: number, message: string): ApiError {
  return isAuthStatus(status) ? new ApiAuthError(status, message) : new ApiError(status, message)
}

/** Type guard for call sites (e.g. the SSE reconnect loop) that need to branch
 *  on whether a caught error was an auth failure. */
export function isAuthError(error: unknown): error is ApiAuthError {
  return error instanceof ApiAuthError
}
