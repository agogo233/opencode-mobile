import { test } from "node:test"
import assert from "node:assert/strict"
import {
  ResponseTooLargeError,
  RequestTimeoutError,
  cappedBodyChunks,
  fastPageBodyMax,
  isRequestCancelled,
  peekBody,
  readFallbackText,
  readTextCapped,
  readTextPrefix,
  setGuardedFetchImpl,
  withGuardedFetch,
} from "./guarded-fetch.ts"
import { CappedParseError } from "./capped-json.ts"

// #331 byte-bound design §6 A13/A15 (unit legs): guarded reads bound every
// body; the null-body fallback trusts Content-Length <=8 MiB only.

function fakeResponse(
  body: string,
  opts: { contentLength?: number | null; streaming?: boolean; chunkSize?: number; onRelease?: () => void } = {},
): Response {
  const bytes = new TextEncoder().encode(body)
  const headers = new Map<string, string>()
  if (opts.contentLength !== null) headers.set("content-length", String(opts.contentLength ?? bytes.byteLength))
  let cancelled = false
  const streaming = opts.streaming ?? true
  const chunkSize = opts.chunkSize ?? 1024
  return {
    ok: true,
    status: 200,
    headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
    body: streaming
      ? {
          getReader: () => {
            let i = 0
            return {
              read: async () => {
                if (cancelled || i >= bytes.length) return { done: true, value: undefined }
                const value = bytes.slice(i, i + chunkSize)
                i += chunkSize
                return { done: false, value }
              },
              cancel: async () => {
                cancelled = true
              },
              releaseLock: () => {
                opts.onRelease?.()
              },
            }
          },
          cancel: async () => {
            cancelled = true
          },
        }
      : null,
    text: async () => body,
  } as unknown as Response
}

test("readTextCapped returns small bodies whole", async () => {
  assert.equal(await readTextCapped(fakeResponse('{"ok":true}')), '{"ok":true}')
})

test("readTextCapped aborts past the byte cap mid-stream", async () => {
  await assert.rejects(readTextCapped(fakeResponse("x".repeat(5000), { contentLength: null }), 1000), ResponseTooLargeError)
})

test("readTextCapped pre-read guard rejects on Content-Length before reading", async () => {
  await assert.rejects(readTextCapped(fakeResponse("small", { contentLength: 99 * 1024 * 1024 })), ResponseTooLargeError)
})

test("A15 fallback: no reader + Content-Length <=8 MiB reads via text()", async () => {
  const body = "y".repeat(1000)
  assert.equal(await readTextCapped(fakeResponse(body, { streaming: false })), body)
  assert.equal(await readFallbackText(fakeResponse(body, { streaming: false })), body)
})

test("A15 fallback: no reader + absent or >8 MiB Content-Length errors, no commit", async () => {
  await assert.rejects(readTextCapped(fakeResponse("z", { streaming: false, contentLength: null })), ResponseTooLargeError)
  await assert.rejects(readFallbackText(fakeResponse("z", { streaming: false, contentLength: 9 * 1024 * 1024 })), ResponseTooLargeError)
  await assert.rejects(readFallbackText(fakeResponse("z", { streaming: false, contentLength: null })), ResponseTooLargeError)
})

test("readTextPrefix bounds error bodies to 64 KiB", async () => {
  const prefix = await readTextPrefix(fakeResponse("e".repeat(200 * 1024), { contentLength: null }))
  assert.equal(prefix.length, 64 * 1024)
})

test("readTextPrefix without reader and unknown length returns empty (generic error)", async () => {
  assert.equal(await readTextPrefix(fakeResponse("secret detail", { streaming: false, contentLength: null })), "")
})

test("cappedBodyChunks streams reader chunks; fallback yields text once", async () => {
  const collect = async (gen: AsyncGenerator<Uint8Array>) => {
    const parts: Uint8Array[] = []
    for await (const c of gen) parts.push(c)
    return new TextDecoder().decode(Buffer.concat(parts))
  }
  assert.equal(await collect(cappedBodyChunks(fakeResponse("streamed body"))), "streamed body")
  assert.equal(await collect(cappedBodyChunks(fakeResponse("fallback body", { streaming: false }))), "fallback body")
  await assert.rejects(collect(cappedBodyChunks(fakeResponse("x", { streaming: false, contentLength: null }))), ResponseTooLargeError)
})

test("withGuardedFetch timer spans body consumption (slow body times out)", async () => {
  setGuardedFetchImpl(async () => fakeResponse("slow"))
  await assert.rejects(
    withGuardedFetch("http://x/", {}, 30, async (res) => {
      await new Promise((r) => setTimeout(r, 200))
      return res.status
    }),
    (err: unknown) => err instanceof RequestTimeoutError && /Request timed out after 30ms/.test(err.message),
  )
  const ok = await withGuardedFetch("http://x/", {}, 1000, async (res) => res.status)
  assert.equal(ok, 200)
})

test("withGuardedFetch aborts in-flight calls when the parent signal aborts", async () => {
  let dials = 0
  setGuardedFetchImpl(async () => {
    dials++
    return new Promise<Response>(() => {})
  })
  const controller = new AbortController()
  const pending = withGuardedFetch("http://x/", { signal: controller.signal }, 1000, async (res) => res.status)
  controller.abort()
  await assert.rejects(pending, /Request aborted/)
  assert.equal(dials, 1)

  const preAborted = new AbortController()
  preAborted.abort()
  let preDials = 0
  setGuardedFetchImpl(async () => {
    preDials++
    return fakeResponse("body")
  })
  await assert.rejects(
    withGuardedFetch("http://x/", { signal: preAborted.signal }, 1000, async (res) => res.status),
    /Request aborted/,
  )
  assert.equal(preDials, 0)
})

test("isRequestCancelled recognizes only client-side abort errors", () => {
  assert.equal(isRequestCancelled(new Error("Request aborted")), true)
  const abort = new Error("native abort")
  abort.name = "AbortError"
  assert.equal(isRequestCancelled(abort), true)
  assert.equal(isRequestCancelled(new Error("Request timed out after 30ms")), false)
  assert.equal(isRequestCancelled(new RequestTimeoutError(30)), false)
  assert.equal(isRequestCancelled("Request aborted"), false)
})

test("withGuardedFetch retries a GET on transport chunk loss (malformed parse)", async () => {
  let dials = 0
  setGuardedFetchImpl(async () => {
    dials++
    return fakeResponse("body")
  })
  let consumes = 0
  const ok = await withGuardedFetch("http://x/", {}, 1000, async (res) => {
    consumes++
    if (consumes === 1) throw new CappedParseError("malformed", "unexpected end of input")
    return res.status
  })
  assert.equal(ok, 200)
  assert.equal(dials, 2)
  assert.equal(consumes, 2)
})

test("withGuardedFetch does not retry deterministic parse trips or non-GETs", async () => {
  let dials = 0
  setGuardedFetchImpl(async () => {
    dials++
    return fakeResponse("body")
  })
  await assert.rejects(
    withGuardedFetch("http://x/", {}, 1000, async () => {
      throw new CappedParseError("node-budget", "node budget exceeded")
    }),
    CappedParseError,
  )
  assert.equal(dials, 1)
  await assert.rejects(
    withGuardedFetch("http://x/", { method: "POST" }, 1000, async () => {
      throw new CappedParseError("malformed", "unexpected end of input")
    }),
    CappedParseError,
  )
  assert.equal(dials, 2)
  // A malformed body that stays malformed fails after 3 retries
  // (4 attempts total), then propagates.
  await assert.rejects(
    withGuardedFetch("http://x/", {}, 1000, async () => {
      throw new CappedParseError("malformed", "invalid escape")
    }),
    CappedParseError,
  )
  assert.equal(dials, 6)
})

// --- page fast-path peek (#perf): small bodies are read whole and parsed
// natively; over the bound the SAME reader continues into the capped
// parser, byte for byte. ---

test("peekBody returns small bodies whole with byte count", async () => {
  const body = '{"a":1}'
  const peek = await peekBody(fakeResponse(body), 1024)
  assert.equal(peek?.kind, "small")
  assert.equal(peek?.text, body)
  assert.equal(peek?.bytesRead, new TextEncoder().encode(body).byteLength)
})

test("peekBody is exact at the bound (<= maxBytes stays small)", async () => {
  const body = "x".repeat(100)
  const peek = await peekBody(fakeResponse(body), 100)
  assert.equal(peek?.kind, "small")
  assert.equal(peek?.text, body)
})

test("peekBody decodes alternating chunks without corrupting split UTF-8", async () => {
  const body = '{"text":"héllo 漢字 😀"}'
  const bytes = new TextEncoder().encode(body)
  // chunkSize 2 splits every multi-byte sequence across reads; the small
  // path must stream-decode instead of concatenating/copying bytes first.
  const peek = await peekBody(fakeResponse(body, { chunkSize: 2 }), 1024)
  assert.equal(peek?.kind, "small")
  assert.equal(peek?.text, body)
  assert.equal(peek?.bytesRead, bytes.byteLength)
})

test("peekBody overflow releases buffered chunks + reader lock when the consumer stops early", async () => {
  let releases = 0
  const body = "w".repeat(600 * 1024)
  const peek = await peekBody(
    fakeResponse(body, { chunkSize: 100 * 1024, onRelease: () => releases++ }),
    150 * 1024,
  )
  assert.equal(peek?.kind, "stream")
  if (peek?.kind !== "stream") return
  const gen = peek.chunks
  const first = await gen.next()
  assert.equal(first.done, false)
  assert.equal(first.value?.byteLength, 100 * 1024)
  await gen.return(undefined)
  assert.equal(releases, 1, "the lock must be released exactly once on early exit")
})

test("peekBody over the bound hands back a generator replaying buffered + rest", async () => {
  const body = "y".repeat(300)
  const peek = await peekBody(fakeResponse(body, { chunkSize: 100 }), 150)
  assert.equal(peek?.kind, "stream")
  const parts: Uint8Array[] = []
  for await (const c of peek?.chunks ?? (async function* () {})()) {
    parts.push(c)
  }
  assert.equal(new TextDecoder().decode(Buffer.concat(parts)), body)
})

test("peekBody slices the hand-back at 256 Ki units", async () => {
  const body = "z".repeat(600 * 1024)
  const peek = await peekBody(fakeResponse(body, { chunkSize: 600 * 1024 }), 100)
  assert.equal(peek?.kind, "stream")
  const sizes: number[] = []
  for await (const c of peek?.chunks ?? (async function* () {})()) {
    sizes.push(c.byteLength)
  }
  // 600 Ki replayed as 256 + 256 + 88 — every unit within the 256 Ki slice.
  assert.deepEqual(sizes, [256 * 1024, 256 * 1024, 88 * 1024])
})

test("peekBody is a no-op without a streaming reader or when disabled", async () => {
  assert.equal(await peekBody(fakeResponse("x", { streaming: false }), 100), null)
  assert.equal(await peekBody(fakeResponse("x"), 0), null)
})

test("peekBody respects the forced-fallback seam", async () => {
  process.env.EXPO_PUBLIC_FORCE_CAPPED_FALLBACK = "1"
  try {
    assert.equal(await peekBody(fakeResponse("x"), 100), null)
  } finally {
    delete process.env.EXPO_PUBLIC_FORCE_CAPPED_FALLBACK
  }
})

test("fastPageBodyMax honors the env override", () => {
  process.env.EXPO_PUBLIC_PAGE_FAST_PATH_MAX = "1024"
  try {
    assert.equal(fastPageBodyMax(), 1024)
    process.env.EXPO_PUBLIC_PAGE_FAST_PATH_MAX = String(1024 * 1024 * 1024)
    assert.equal(fastPageBodyMax(), 8 * 1024 * 1024, "an oversized override clamps to the ceiling")
  } finally {
    delete process.env.EXPO_PUBLIC_PAGE_FAST_PATH_MAX
  }
  assert.equal(fastPageBodyMax(), 2 * 1024 * 1024)
})
