import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { parsePageBodyFast } from "../src/lib/page-fast-path.ts"
import { parseCappedString } from "../src/lib/capped-json.ts"
import { splitMarkdownChunks, MARKDOWN_CHUNK_MAX } from "../src/lib/markdown-chunks.ts"
import { applyPartDelta } from "../src/lib/message-merge.ts"
import { SSEParser } from "../src/lib/sse.ts"

const MiB = 1024 * 1024
const WARMUP = 2
const ITERATIONS = 15
const ROUNDS = 3

function pageFixture() {
  const rows = Array.from({ length: 576 }, (_, i) => ({
    id: `m-${i}`,
    type: i % 2 === 0 ? "assistant" : "user",
    time: { created: i },
    content: [
      {
        type: "text",
        id: `t-${i}`,
        text: `message ${i} ` + "line ".repeat(700),
      },
    ],
  }))
  return JSON.stringify({ data: rows, cursor: { next: "c-next" } })
}

function cappedFixture() {
  return JSON.stringify({
    data: [
      {
        id: "m-1",
        type: "assistant",
        content: [{ type: "text", id: "t-1", text: "A".repeat(MiB) }],
      },
    ],
    cursor: { next: "c-next" },
  })
}

function markdownFixture() {
  const sections = []
  for (let i = 0; i < 124; i++) {
    sections.push(
      `## Section ${i}\n\n${"paragraph words here ".repeat(120)}\n\n\`\`\`ts\n${"const value = 1;\n".repeat(100)}\`\`\`\n\n`,
    )
  }
  return sections.join("")
}

function deltaFixture() {
  const target = {
    id: "p-target",
    messageID: "m-1",
    type: "text",
    text: "seed ",
  }
  const parts = Array.from({ length: 100 }, (_, i) =>
    i === 60 ? target : { id: `p-${i}`, messageID: "m-1", type: "text", text: "x" },
  )
  const deltas = Array.from({ length: 2600 }, (_, i) => `delta-${i} `.repeat(12))
  return { parts, deltas }
}

function sseFixture() {
  const frames = []
  for (let i = 0; i < 8000; i++) {
    frames.push(
      `event: message\ndata: ${JSON.stringify({ type: "message.updated", properties: { id: `m-${i}`, text: "payload" } })}\n\n`,
    )
  }
  const text = frames.join("")
  const chunks = []
  for (let off = 0; off < text.length; off += 16 * 1024) chunks.push(text.slice(off, off + 16 * 1024))
  return chunks
}

const cases = {
  "page-fast-path-2MiB": {
    setup: () => {
      const input = pageFixture()
      return {
        input,
        run: (value) => parsePageBodyFast(value),
        verify: (_input, result) => {
          if (result.rows.length !== 576 || result.cursor !== "c-next") return false
          return true
        },
      }
    },
    maxP95Ms: 100,
    maxRssMiB: 32,
  },
  "capped-json-1MiB-overflow": {
    setup: () => {
      const input = cappedFixture()
      return {
        input,
        run: (value) => parseCappedString(value),
        verify: (value, result) => {
          if (result.bytesRead !== Buffer.byteLength(value)) return false
          return result.truncations.size === 1
        },
      }
    },
    maxP95Ms: 100,
    maxRssMiB: 32,
  },
  "markdown-chunks-512KiB": {
    setup: () => {
      const input = markdownFixture()
      return {
        input,
        run: (value) => splitMarkdownChunks(value),
        verify: (_input, chunks) => chunks.length >= 4 && chunks.every((chunk) => chunk.length <= MARKDOWN_CHUNK_MAX),
      }
    },
    maxP95Ms: 100,
    maxRssMiB: 32,
  },
  "part-delta-2.6k-appends": {
    setup: () => {
      const input = deltaFixture()
      return {
        input,
        run: ({ parts, deltas }) => {
          let current = parts
          for (const delta of deltas) {
            current = applyPartDelta(current, "p-target", "text", delta).parts
          }
          return current
        },
        verify: ({ deltas }, result) => {
          const target = result[60]
          return result.length === 100 && !!target.truncated && target.text.endsWith(deltas.at(-1))
        },
      }
    },
    maxP95Ms: 1000,
    maxRssMiB: 128,
  },
  "sse-parser-8k-events": {
    setup: () => {
      const chunks = sseFixture()
      return {
        input: chunks,
        run: (value) => {
          const parser = new SSEParser()
          let count = 0
          for (const chunk of value) count += parser.push(chunk).payloads.length
          return count
        },
        verify: (_value, count) => count === 8000,
      }
    },
    maxP95Ms: 150,
    maxRssMiB: 64,
  },
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0
  const pos = (sorted.length - 1) * p
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  if (lo === hi) return sorted[lo]
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo)
}

function fixtureBytes(input) {
  if (typeof input === "string") return Buffer.byteLength(input)
  if (Array.isArray(input)) return input.reduce((sum, value) => sum + Buffer.byteLength(String(value)), 0)
  return Buffer.byteLength(JSON.stringify(input))
}

function runCase(name) {
  const spec = cases[name]
  if (!spec) throw new Error(`unknown benchmark case: ${name}`)
  const { input, run, verify } = spec.setup()
  if (global.gc) global.gc()
  const rssBefore = process.memoryUsage().rss
  const heapBefore = process.memoryUsage().heapUsed
  let retained = run(input)
  const peakRss = process.memoryUsage().rss
  if (global.gc) global.gc()
  const retainedHeap = Math.max(0, process.memoryUsage().heapUsed - heapBefore)
  if (retained === undefined) throw new Error(`benchmark produced no result: ${name}`)
  if (verify && !verify(input, retained)) throw new Error(`benchmark result verification failed: ${name}`)
  retained = null
  if (global.gc) global.gc()

  for (let i = 0; i < WARMUP; i++) run(input)
  const samples = []
  for (let round = 0; round < ROUNDS; round++) {
    for (let i = 0; i < ITERATIONS; i++) {
      const start = performance.now()
      run(input)
      samples.push(performance.now() - start)
    }
  }
  if (global.gc) global.gc()
  const leakHeap = Math.max(0, process.memoryUsage().heapUsed - heapBefore)
  samples.sort((a, b) => a - b)
  const metrics = {
    name,
    p50Ms: percentile(samples, 0.5),
    p95Ms: percentile(samples, 0.95),
    peakRssMiB: Math.max(0, peakRss - rssBefore) / MiB,
    retainedHeapMiB: Math.max(retainedHeap, leakHeap) / MiB,
    fixtureBytes: fixtureBytes(input),
  }
  process.stdout.write(`${JSON.stringify(metrics)}\n`)
}

const caseArg = process.argv.indexOf("--case")
if (caseArg !== -1) {
  runCase(process.argv[caseArg + 1])
} else {
  const names = Object.keys(cases)
  const rows = []
  const failures = []
  for (const name of names) {
    const child = spawnSync(
      process.execPath,
      [
        "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
        "--expose-gc",
        fileURLToPath(import.meta.url),
        "--case",
        name,
      ],
      { encoding: "utf8", timeout: 120_000 },
    )
    if (child.error || child.status !== 0) {
      process.stderr.write(child.stderr || "")
      throw new Error(`benchmark case failed: ${name}: ${child.error?.message || "non-zero exit"}`)
    }
    let metrics
    try {
      metrics = JSON.parse(child.stdout.trim().split("\n").at(-1))
    } catch {
      throw new Error(`bad benchmark output for ${name}: ${child.stdout.trim()}`)
    }
    rows.push(metrics)
    const spec = cases[name]
    if (metrics.p95Ms > spec.maxP95Ms) {
      failures.push(`${name}: p95 ${metrics.p95Ms.toFixed(1)}ms > ${spec.maxP95Ms}ms`)
    }
    if (metrics.peakRssMiB > spec.maxRssMiB) {
      failures.push(`${name}: peak RSS +${metrics.peakRssMiB.toFixed(1)}MiB > ${spec.maxRssMiB}MiB`)
    }
    if (metrics.retainedHeapMiB > spec.maxRssMiB) {
      failures.push(`${name}: retained heap +${metrics.retainedHeapMiB.toFixed(1)}MiB > ${spec.maxRssMiB}MiB`)
    }
  }

  console.log("case                         size       p50     p95    peakRSS   retained")
  for (const row of rows) {
    const size = row.fixtureBytes ? `${(row.fixtureBytes / 1024).toFixed(0)}KiB` : "-"
    console.log(
      `${row.name.padEnd(28)} ${size.padEnd(9)} ${row.p50Ms.toFixed(1).padStart(6)}ms ${row.p95Ms
        .toFixed(1)
        .padStart(7)}ms ${`+${row.peakRssMiB.toFixed(1)}MiB`.padStart(9)} ${`${row.retainedHeapMiB.toFixed(1)}MiB`.padStart(9)}`,
    )
  }
  if (failures.length) {
    console.error("\nperformance budget exceeded:")
    for (const failure of failures) console.error(`- ${failure}`)
    process.exit(1)
  }
  console.log("\nperformance budgets: pass")
}
