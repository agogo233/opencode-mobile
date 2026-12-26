// Guarded HTTP reads (#331 byte-bound fix, design §1.5/§1.6).
//
// Every API body in both SDKs is read through expo/fetch (streaming), never
// the RN Blob-backed global fetch: a whole-body byte[] in the Java heap is
// the -5/-13 OOM mechanism. The timer here spans headers + body
// consumption (the old fetchWithTimeout cleared at headers, leaving body
// reads untimed). Non-message reads are size-capped; error bodies read a
// bounded prefix; the null-body fallback trusts Content-Length <=8 MiB
// (5x Java transient bound, design §0A row 15).
//
// The transport is injected (sdk.ts/sdk-v1.ts call setGuardedFetchImpl
// with expo/fetch at module init) so this module stays importable under
// plain `node --test`, where expo/fetch does not resolve.

import { CappedParseError } from "./capped-json.ts"

export class ResponseTooLargeError extends Error {
  constructor(message = "response too large") {
    super(message)
    this.name = "ResponseTooLargeError"
  }
}

export class RequestTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Request timed out after ${timeoutMs}ms`)
    this.name = "RequestTimeoutError"
  }
}

export function isRequestCancelled(err: unknown): boolean {
  return err instanceof Error && (err.name === "AbortError" || err.message === "Request aborted")
}

export const GUARDED_READ_CAP = 16 * 1024 * 1024
export const FALLBACK_BODY_CAP = 8 * 1024 * 1024
export const ERROR_PREFIX_CAP = 64 * 1024
export const ERROR_TEXT_SLICE = 8 * 1024

type FetchImpl = (url: string, init?: RequestInit) => Promise<Response>

let fetchImpl: FetchImpl = (url, init) => globalThis.fetch(url, init)

/** Wire the streaming transport (expo/fetch) — called by both SDKs. */
export function setGuardedFetchImpl(impl: FetchImpl): void {
  fetchImpl = impl
}

/** Build-time seam proving the null-body fallback in the harness (A15). */
export function forceCappedFallback(): boolean {
  try {
    return process.env.EXPO_PUBLIC_FORCE_CAPPED_FALLBACK === "1"
  } catch {
    return false
  }
}

export function contentLengthOf(response: Response): number | null {
  const raw = response.headers?.get?.("content-length")
  if (raw === null || raw === undefined) return null
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : null
}

type ReaderLike = {
  read: () => Promise<{ done?: boolean; value?: Uint8Array }>
  cancel?: () => Promise<void>
  releaseLock?: () => void
}

function readerOf(response: Response): ReaderLike | null {
  const body = (response as { body?: { getReader?: () => ReaderLike } | null }).body
  if (!body || typeof body.getReader !== "function") return null
  return body.getReader()
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await (response as { body?: { cancel?: () => Promise<void> } | null }).body?.cancel?.()
  } catch {
    // Best-effort: the connection is being abandoned either way.
  }
}

/**
 * Read a whole text body under a byte cap. Reader path aborts past
 * `maxBytes`; the Content-Length pre-read guard rejects before any body
 * read. Without a reader, falls back to text() only when Content-Length
 * <=8 MiB (the Java-transient bound) — otherwise throws ResponseTooLarge.
 */
export async function readTextCapped(response: Response, maxBytes: number = GUARDED_READ_CAP): Promise<string> {
  const length = contentLengthOf(response)
  if (length !== null && length > maxBytes) {
    await cancelBody(response)
    throw new ResponseTooLargeError(`response too large: content-length ${length} > ${maxBytes}`)
  }
  const reader = forceCappedFallback() ? null : readerOf(response)
  if (!reader) {
    if (length === null || length > FALLBACK_BODY_CAP) {
      await cancelBody(response)
      throw new ResponseTooLargeError("response too large: no streaming body and content-length missing or over fallback bound")
    }
    return response.text()
  }
  const decoder = new TextDecoder()
  let total = 0
  let out = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel?.().catch(() => {})
          throw new ResponseTooLargeError(`response too large: body exceeded ${maxBytes} bytes`)
        }
        out += decoder.decode(value, { stream: true })
      }
    }
    out += decoder.decode()
    return out
  } finally {
    reader.releaseLock?.()
  }
}

/**
 * Read a bounded prefix (error bodies, probes). Without a reader, requires
 * Content-Length <=1 MiB; otherwise returns "" so callers surface a generic
 * error without body detail.
 */
export async function readTextPrefix(response: Response, maxBytes: number = ERROR_PREFIX_CAP): Promise<string> {
  const reader = forceCappedFallback() ? null : readerOf(response)
  if (!reader) {
    const length = contentLengthOf(response)
    if (length === null || length > 1024 * 1024) {
      await cancelBody(response)
      return ""
    }
    const text = await response.text()
    return text.slice(0, maxBytes)
  }
  const decoder = new TextDecoder()
  let total = 0
  let out = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        total += value.byteLength
        out += decoder.decode(value, { stream: true })
        if (total >= maxBytes) break
      }
    }
    out += decoder.decode()
  } finally {
    await reader.cancel?.().catch(() => {})
    reader.releaseLock?.()
  }
  return out.slice(0, maxBytes)
}

/**
 * Fetch with a timer spanning headers + body consumption. `consume` reads
 * the body (capped helpers / capped parser); the timer clears only after
 * it settles. Timeout maps to RequestTimeoutError; a parent-signal abort
 * propagates as "Request aborted" even if the fetch impl ignores the signal.
 */
export async function withGuardedFetch<T>(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  consume: (response: Response) => Promise<T>,
): Promise<T> {
  const attempt = async (): Promise<T> => {
    const parentSignal = init.signal
    if (parentSignal?.aborted) throw new Error("Request aborted")
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    const onParentAbort = () => controller.abort()
    parentSignal?.addEventListener("abort", onParentAbort)
    let abortListener: (() => void) | null = null
    const aborted = new Promise<never>((_resolve, reject) => {
      const fail = () => reject(new Error("Request aborted"))
      if (controller.signal.aborted) {
        fail()
        return
      }
      abortListener = fail
      controller.signal.addEventListener("abort", fail, { once: true })
    })
    try {
      const response = await Promise.race([
        fetchImpl(url, { ...init, signal: controller.signal }),
        aborted,
      ])
      return await Promise.race([consume(response), aborted])
    } catch (error) {
      if (timedOut) throw new RequestTimeoutError(timeoutMs)
      throw error
    } finally {
      clearTimeout(timer)
      parentSignal?.removeEventListener("abort", onParentAbort)
      if (abortListener) controller.signal.removeEventListener("abort", abortListener)
    }
  }
  // expo/fetch Android NativeResponse races its IO pump thread against
  // startStreaming(): the pump appends body chunks to an unsynchronized
  // sink queue while JS finalizes it, so a chunk can land after
  // finalize() and vanish (body loses a middle slice -> capped parse
  // "malformed"), or finalize()'s ByteBuffer.put can overflow
  // (BufferOverflow). Both are transport chunk loss, not server
  // content: retries for idempotent GETs re-dial from scratch and
  // re-parse the whole body (the native sink patch removes the race;
  // retries stay as belt-and-braces for any residual loss). A genuinely
  // malformed server body fails every retry identically (fail-soft
  // stands). Deterministic parse trips (structural/node budgets) never
  // retry.
  const method = (init.method ?? "GET").toUpperCase()
  for (let retries = 0; ; retries++) {
    try {
      return await attempt()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const transportLoss =
        /startStreaming|BufferOverflow/.test(message) ||
        (error instanceof CappedParseError && error.kind === "malformed")
      if (method !== "GET" || !transportLoss || retries >= 3) throw error
    }
  }
}

/** Headers-only probe: abort + cancel the body once headers arrive. */
export async function fetchHeadersOnly(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ status: number; ok: boolean }> {
  return withGuardedFetch(url, init, timeoutMs, async (response) => {
    const out = { status: response.status, ok: response.ok }
    await cancelBody(response)
    return out
  })
}

/**
 * Async-iterable of body chunks for the capped parser, with the null-body
 * fallback: Content-Length <=8 MiB -> text() as one chunk; absent or over
 * -> ResponseTooLargeError (no commit). `forceFallback` is the A15 seam.
 */
export async function* cappedBodyChunks(
  response: Response,
  forceFallback: boolean = forceCappedFallback(),
): AsyncGenerator<Uint8Array> {
  const reader = forceFallback ? null : readerOf(response)
  if (!reader) {
    const length = contentLengthOf(response)
    if (length === null || length > FALLBACK_BODY_CAP) {
      await cancelBody(response)
      throw new ResponseTooLargeError("response too large: no streaming body and content-length missing or over fallback bound")
    }
    const text = await response.text()
    yield new TextEncoder().encode(text)
    return
  }
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      // Slice transport chunks (#331 §1.1): one 50 MiB read must never
      // reach the decoder/parser as a single giant unit.
      if (value) {
        for (let off = 0; off < value.byteLength; off += 256 * 1024) {
          yield value.subarray(off, off + 256 * 1024)
        }
      }
    }
  } finally {
    reader.releaseLock?.()
  }
}

// Page fast-path (#perf): typical message pages are small, and the
// char-by-char capped tokenizer is 3-10x slower than native JSON.parse on
// them. Bodies up to this bound are read whole and parsed natively, then
// shaped through the SAME cap pipeline (shape + enforcePageBudget), so the
// retained-char/byte bounds are unchanged — that pipeline trims AFTER parse
// in both paths, so the bound only caps the transient parse spike, not the
// retained result. Sessions carrying large tool outputs commonly exceed
// 512 KiB per page (the bound that used to push them onto the 3-10x slower
// parser); 2 MiB keeps those on the native path while adversarial bodies
// still stream through the capped parser as before. Set to 0 to disable the
// fast path.
export const FAST_PAGE_BODY_MAX = 2 * 1024 * 1024
// Misconfiguration guard: the env override must not be able to disable the
// bounded slow-path protection by asking for an unbounded native parse.
export const FAST_PAGE_BODY_CEILING = 8 * 1024 * 1024
export function fastPageBodyMax(): number {
  try {
    const raw = Number(process.env.EXPO_PUBLIC_PAGE_FAST_PATH_MAX)
    return Number.isFinite(raw) && raw >= 0 ? Math.min(raw, FAST_PAGE_BODY_CEILING) : FAST_PAGE_BODY_MAX
  } catch {
    return FAST_PAGE_BODY_MAX
  }
}

export type BodyPeek =
  | { kind: "small"; text: string; bytesRead: number }
  | { kind: "stream"; chunks: AsyncGenerator<Uint8Array> }

/**
 * Peek at a streaming body: accumulate up to `maxBytes`, then hand back
 * either the decoded text (body fits) or a chunk generator that replays
 * the buffered reads and continues on the SAME reader (body overflows the
 * peek bound — the capped parser keeps consuming exactly what
 * `cappedBodyChunks` would have yielded, no byte re-read, no double lock).
 * Returns null when the fast path is not usable (no streaming reader, or
 * the A15 fallback seam is forced) — callers fall back to `cappedBodyChunks`.
 */
export async function peekBody(response: Response, maxBytes: number = fastPageBodyMax()): Promise<BodyPeek | null> {
  if (maxBytes <= 0 || forceCappedFallback()) return null
  const reader = readerOf(response)
  if (!reader) return null
  const buffered: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      buffered.push(value)
      total += value.byteLength
      if (total > maxBytes) {
        // Overflow: replay buffered + continue on the SAME reader; the lock
        // stays held until the consumer (capped parser) finishes, released
        // exactly once in peekedChunks' finally. peekedChunks drops each
        // buffered chunk reference as it replays, so the transient buffer is
        // not pinned for the whole capped parse.
        return { kind: "stream", chunks: peekedChunks(buffered, reader) }
      }
    }
  } catch (error) {
    // Mid-peek transport loss (the chunk-loss races withGuardedFetch
    // retries): drop the lock before the error propagates, exactly once.
    reader.releaseLock?.()
    throw error
  }
  // Small body: fully consumed, so the lock can be released right here.
  reader.releaseLock?.()
  // Decode chunks incrementally instead of concatenating them into one
  // whole-body byte buffer first: the only full-size allocation is the
  // decoded string itself (no transient 2 MiB copy + bytes copy). The
  // streaming decoder carries split UTF-8 sequences across chunk edges and
  // strips a leading BOM exactly like the one-shot decode.
  const decoder = new TextDecoder()
  const pieces: string[] = []
  for (const chunk of buffered) {
    const piece = decoder.decode(chunk, { stream: true })
    if (piece) pieces.push(piece)
  }
  const tail = decoder.decode()
  if (tail) pieces.push(tail)
  const text = pieces.length === 0 ? "" : pieces.length === 1 ? pieces[0] : pieces.join("")
  return { kind: "small", text, bytesRead: total }
}

const EMPTY_CHUNK = new Uint8Array(0)

/**
 * Replay buffered chunks, then keep reading from the same reader; both
 * halves sliced at 256 Ki so the capped parser's byte accounting sees the
 * same units as `cappedBodyChunks`. The reader stays locked until the
 * consumer (or the capped parser) finishes; released exactly once in
 * finally (including early consumer exit). Buffered slots are cleared as
 * they replay. Contract: the returned generator must be consumed; the
 * caller (parseCappedStream via for-await) always starts it.
 */
async function* peekedChunks(buffered: Uint8Array[], reader: ReaderLike): AsyncGenerator<Uint8Array> {
  try {
    // Release each buffered chunk as soon as its slices have been yielded:
    // an overflowed peek can hold up to the full bound, and the capped
    // parser runs for a while after the replay, so keeping the array intact
    // would pin that transient copy for the whole parse.
    for (let i = 0; i < buffered.length; i++) {
      const chunk = buffered[i]
      buffered[i] = EMPTY_CHUNK
      for (let off = 0; off < chunk.byteLength; off += 256 * 1024) {
        yield chunk.subarray(off, off + 256 * 1024)
      }
    }
    buffered.length = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      for (let off = 0; off < value.byteLength; off += 256 * 1024) {
        yield value.subarray(off, off + 256 * 1024)
      }
    }
  } finally {
    // Early consumer exit / parse error: drop the not-yet-replayed chunks
    // too, and release the lock exactly once.
    buffered.length = 0
    reader.releaseLock?.()
  }
}

/** Fallback text read for the capped parser's string entry point (A15). */
export async function readFallbackText(response: Response): Promise<string> {
  const length = contentLengthOf(response)
  if (length === null || length > FALLBACK_BODY_CAP) {
    await cancelBody(response)
    throw new ResponseTooLargeError("response too large: content-length missing or over fallback bound")
  }
  return response.text()
}

export function hasStreamingBody(response: Response): boolean {
  return readerOf(response) !== null
}
