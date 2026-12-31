// Active connection diagnostics: when a connect attempt fails, run a set of
// parallel probes that classify *why* it failed, instead of swallowing the
// opaque RN "Network request failed" string.
import { Platform, Share } from "react-native"
import * as Clipboard from "expo-clipboard"
import * as Device from "expo-device"
import appJson from "../../app.json"
import { log, formatLogLines } from "./logbuffer"
import { type Classification, type ProbeAttempt, type ParsedUrl, parseUrl, classify } from "./diagnostics-classify"
import i18n from "./i18n/config"
import { toBase64Utf8 } from "./headers"
import { fetch as expoFetch } from "expo/fetch"
import { fetchHeadersOnly, setGuardedFetchImpl, withGuardedFetch } from "./guarded-fetch"

setGuardedFetchImpl(expoFetch as never)

export type { Classification, ProbeAttempt } from "./diagnostics-classify"

const PROBE_TIMEOUT_MS = 8_000
// Public 204 endpoints used purely as an "is the internet reachable at all" check.
const INTERNET_CHECK_URL = "https://www.gstatic.com/generate_204"

export interface DiagnosticReport {
  classification: Classification
  summary: string
  url: string
  scheme?: string
  host?: string
  port?: string
  isHostname: boolean
  attempts: ProbeAttempt[]
  tailscaleError?: string
  device: {
    platform: string
    osVersion: string
    model: string
    appVersion: string
  }
  timestamp: string
}

// requireOk: whether a non-2xx HTTP response counts as a probe failure.
// The health probe must actually succeed (2xx) to mean "the server works" —
// otherwise a 401/403/404/500 response was being reported as ok:true, which
// made classify() short-circuit to "connection actually works now" even when
// auth failed or the server errored. The root probe only checks reachability
// (any HTTP response, even an error status, proves something is listening).
async function timedFetch(name: string, target: string, init?: RequestInit, opts?: { requireOk?: boolean }): Promise<ProbeAttempt> {
  const requireOk = opts?.requireOk ?? true
  const start = Date.now()
  try {
    // Headers only (#331 §5): the probe needs the status, never the
    // body — abort/cancel right after headers so a hostile or huge
    // body is never downloaded. expo/fetch keeps the transport
    // consistent with the rest of the app.
    const res = await fetchHeadersOnly(target, init ?? {}, PROBE_TIMEOUT_MS)
    return { name, target, ok: requireOk ? res.ok : true, status: res.status, durationMs: Date.now() - start }
  } catch (error: unknown) {
    const err = error as { name?: string; message?: string; cause?: unknown }
    const timedOut = err?.name === "AbortError" || /timed out/i.test(err?.message ?? "")
    return {
      name,
      target,
      ok: false,
      durationMs: Date.now() - start,
      error: timedOut ? `timeout after ${PROBE_TIMEOUT_MS}ms` : err?.message || String(error),
      errorCause: err?.cause != null ? String((err.cause as { message?: string })?.message ?? err.cause) : undefined,
    }
  }
}

// Version-aware health probe (#…): instead of a single /global/health hit
// (which on a v2 SPA-falls-through to 200 HTML and used to read as "works"
// while every real request then failed), classify the server with the same
// route order the connect path uses. `ok` means the server was recognized as
// a v1 or v2 endpoint we can talk to — a real success, not a SPA answer. The
// base keeps the user's full address (including a /mobile-style path prefix),
// so the probe hits the same routes the app's requests do instead of the
// reverse proxy's root (which answers 200 HTML for anything).
async function probeServerHealth(base: string, headers: Record<string, string>): Promise<ProbeAttempt> {
  const start = Date.now()
  // One probe: status + content-type, never the body (the classifier keys
  // off those; version is optional). Cancel the body so it is not read.
  const probe = async (path: string): Promise<{ status: number; contentType: string }> => {
    const target = `${base}${path}`
    return withGuardedFetch(target, { headers }, PROBE_TIMEOUT_MS, async (response) => {
      const status = response.status
      const contentType = response.headers?.get("content-type") ?? ""
      await response.body?.cancel?.().catch(() => {})
      return { status, contentType }
    })
  }
  const ok = (status: number): ProbeAttempt => ({
    name: "health",
    target: base,
    ok: true,
    status,
    durationMs: Date.now() - start,
  })
  const authFailed = (status: number): ProbeAttempt => ({
    name: "health",
    target: base,
    ok: false,
    status,
    durationMs: Date.now() - start,
    error: `HTTP ${status}`,
  })
  const isJson = (p: { status: number; contentType: string }) => p.contentType.includes("application/json") && p.status < 300
  try {
    // Same route order as the connect-path classifier (api-detect), but a
    // 401/403 here is an authentication problem for the user to fix, not a
    // v1 signature — surface it so classify() reports auth-failed instead of
    // "connection works". Without this the diagnostic could read "OK" while
    // the password is wrong (the exact lie AGE-107 removed for v1 health).
    const info = await probe("/api/info")
    if (info.status === 401 || info.status === 403) return authFailed(info.status)
    if (isJson(info)) return ok(info.status)
    const health = await probe("/global/health")
    if (health.status === 401 || health.status === 403) return authFailed(health.status)
    if (isJson(health)) return ok(health.status)
    const apiHealth = await probe("/api/health")
    if (apiHealth.status === 401 || apiHealth.status === 403) return authFailed(apiHealth.status)
    if (isJson(apiHealth)) return ok(apiHealth.status)
    return {
      name: "health",
      target: base,
      ok: false,
      durationMs: Date.now() - start,
      error: "Unsupported server: no recognized health route",
    }
  } catch (error) {
    // A network error (unreachable, DNS, timeout) must not escape: the
    // diagnostic's job is to classify the failure, not crash. Shape it like
    // timedFetch so classify() sees a normal failed attempt.
    const err = error as { name?: string; message?: string }
    const timedOut = err?.name === "AbortError" || /timed out/i.test(err?.message ?? "")
    return {
      name: "health",
      target: base,
      ok: false,
      durationMs: Date.now() - start,
      error: timedOut ? `timeout after ${PROBE_TIMEOUT_MS}ms` : err?.message ?? String(error),
    }
  }
}

export async function probeConnection(
  url: string,
  auth?: { username: string; password: string },
  opts?: { tailscale?: { connected: boolean; error?: string } },
): Promise<DiagnosticReport> {
  const parsed = parseUrl(url)
  log.info("diag", "probe start", url, "parsed", JSON.stringify(parsed))

  const headers: Record<string, string> = {}
  // UTF-8-safe base64: raw `btoa` is Latin1-only on Hermes and throws on
  // non-ASCII credentials (issue #304). `toBase64Utf8` is byte-identical
  // to plain `btoa` for ASCII input (RFC 7617).
  if (auth) headers["Authorization"] = `Basic ${toBase64Utf8(`${auth.username}:${auth.password}`)}`

  let health: ProbeAttempt
  let root: ProbeAttempt
  let internet: ProbeAttempt

  if (parsed.valid) {
    // Keep the user's full address (including a /mobile-style path prefix):
    // the probes must hit the same routes the app's requests do, not the
    // proxy root, which answers 200 HTML for anything and made the old
    // single /global/health probe read as "works" while the app failed.
    // Strip query/hash and surrounding whitespace so a pasted address with
    // extra characters never corrupts the probe target.
    const base = url.trim().replace(/[?#].*$/, "").replace(/\/+$/, "")
    ;[health, root, internet] = await Promise.all([
      probeServerHealth(base, headers),
      timedFetch("server-root", `${base}/`, { headers }, { requireOk: false }),
      timedFetch("internet", INTERNET_CHECK_URL),
    ])
    health.authProvided = Boolean(auth?.password)
  } else {
    const skipped: ProbeAttempt = { name: "health", target: url, ok: false, durationMs: 0, error: "skipped: malformed url" }
    health = skipped
    root = { ...skipped, name: "server-root" }
    internet = await timedFetch("internet", INTERNET_CHECK_URL)
  }

  const { classification, summary } = classify(parsed, health, internet, root, opts?.tailscale)

  const report: DiagnosticReport = {
    classification,
    summary,
    url,
    scheme: parsed.scheme,
    host: parsed.host,
    port: parsed.port,
    isHostname: parsed.isHostname,
    attempts: [health, root, internet],
    tailscaleError: opts?.tailscale?.error || undefined,
    device: {
      platform: Platform.OS,
      osVersion: String(Platform.Version),
      model: Device.modelName || "unknown",
      appVersion: (appJson as { expo?: { version?: string } }).expo?.version || "unknown",
    },
    timestamp: new Date().toISOString(),
  }

  log.info("diag", "probe result", classification, "-", summary)
  return report
}

// The shared report keeps its English `summary` (it is meant for support/dev
// diagnostics); alerts translate at display time instead.
const FAILURE_SUFFIX: Record<Classification, string> = {
  "ok": "ok",
  "malformed-url": "malformedUrl",
  "no-internet": "noInternet",
  "server-unreachable": "serverUnreachable",
  "auth-failed": "authFailed",
  "auth-required": "authRequired",
  "health-failed": "healthFailed",
  "tls-error": "tlsError",
  "timeout": "timeout",
  "tailscale-down": "tailscaleDown",
  "tailscale-error": "tailscaleError",
  "unknown": "unknown",
}

export function translatedFailureSummary(report: DiagnosticReport): string {
  const health = report.attempts[0]
  const suffix =
    report.classification === "server-unreachable" && report.isHostname
      ? "serverUnreachableDns"
      : FAILURE_SUFFIX[report.classification]
  return i18n.t("connection.failure." + suffix, {
    status: health?.status ?? "error",
    host: report.host,
    port: report.port,
    error: report.tailscaleError ?? report.summary,
    defaultValue: report.summary,
  })
}

export function formatReport(report: DiagnosticReport): string {
  const lines: string[] = []
  lines.push("=== OpenCode Mobile — Connection Diagnostic ===")
  lines.push(`Time:        ${report.timestamp}`)
  lines.push(`Result:      ${report.classification.toUpperCase()}`)
  lines.push(`Summary:     ${report.summary}`)
  lines.push("")
  lines.push(`Target URL:  ${report.url}`)
  lines.push(`  scheme=${report.scheme} host=${report.host} port=${report.port} hostname=${report.isHostname}`)
  lines.push("")
  lines.push("Probes:")
  for (const a of report.attempts) {
    const status = a.ok ? `OK ${a.status ?? ""}`.trim() : `FAIL ${a.error ?? ""}`.trim()
    lines.push(`  - ${a.name.padEnd(12)} ${a.target}`)
    lines.push(`      ${status} (${a.durationMs}ms)${a.errorCause ? ` cause=${a.errorCause}` : ""}`)
  }
  lines.push("")
  lines.push("Device:")
  lines.push(`  ${report.device.platform} ${report.device.osVersion} | ${report.device.model} | app ${report.device.appVersion}`)
  lines.push("")
  lines.push("Recent logs:")
  lines.push(formatLogLines())
  return lines.join("\n")
}

// Build a synthetic DiagnosticReport from a React render crash caught by the
// ErrorBoundary. Reuses the same formatting / share pipeline as connection
// diagnostics so users only ever see one kind of "Share report" UI.
export function buildCrashReport(error: unknown): DiagnosticReport {
  const err = error instanceof Error ? error : new Error(typeof error === "string" ? error : JSON.stringify(error))
  const stackHead = (err.stack ?? "").split("\n").slice(0, 3).join(" | ")
  const attempt: ProbeAttempt = {
    name: "react-render",
    target: "app",
    ok: false,
    durationMs: 0,
    error: err.message,
    errorCause: stackHead || undefined,
  }
  return {
    classification: "unknown",
    summary: `App crashed (react-boundary): ${err.message}`,
    url: "",
    isHostname: false,
    attempts: [attempt],
    device: {
      platform: Platform.OS,
      osVersion: String(Platform.Version),
      model: Device.modelName || "unknown",
      appVersion: (appJson as { expo?: { version?: string } }).expo?.version || "unknown",
    },
    timestamp: new Date().toISOString(),
  }
}

// Copy the report to the clipboard and open the native share sheet. Works
// fully offline: nothing leaves the device unless the user completes the
// share themselves.
export async function shareReport(report: DiagnosticReport): Promise<void> {
  const text = formatReport(report)
  try {
    await Clipboard.setStringAsync(text)
  } catch {
    // clipboard optional
  }
  try {
    await Share.share({ title: "OpenCode connection diagnostic", message: text })
  } catch (e) {
    log.warn("diag", "share failed", String(e))
  }
}
