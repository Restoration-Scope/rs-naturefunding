/**
 * Hostile funder responses must not be buffered without a limit.
 *
 * The daily refresh (scripts/refresh/run.ts) and the weekly sponsor re-read call readPages, which
 * calls readPage and fetchRaw. Those readers, and the quote checker's fetchPage, follow redirects
 * and copy each body into one buffer. A host already in the due set can send far more than a call
 * page, as fast as the socket allows, for the whole timeout. These tests use a local server so the
 * payload never leaves the machine. They fail while the reader still takes the whole body.
 *
 * Untested lookalikes, named so a fix can cover them separately:
 * - scripts/refresh/weekly.ts checkLink buffers HTML with res.text() and is not exported; importing
 *   that module runs the weekly job.
 * - scripts/data/tls-chain.ts defaultDeps.download buffers a CA Issuers file, not a call page.
 * - scripts/refresh/discover.ts buffers search-API JSON, not a due funder page.
 */
import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fetchPage } from '../data/page-text'
import { fetchRaw, readPage, readPages } from './fetch'

/**
 * Most one response may cause the reader to pull. A few megabytes holds a call page; this ceiling
 * leaves room for a cap in that range and for one extra chunk already in flight. It is far below a
 * body large enough that several overlapping reads exhaust the process.
 */
const MAX_PULL = 8 * 1024 * 1024 + 256 * 1024
/** Offered by the hostile server. Larger than MAX_PULL, so a reader with no cap takes the lot. */
const OFFERED = 20 * 1024 * 1024
const CHUNK = 32 * 1024

const HTML_PREFIX = new TextEncoder().encode('<html><body><p>')

function bombStream(total: number, reads: number[], prefix?: Uint8Array): ReadableStream<Uint8Array> {
  let sent = 0
  let idx = -1
  return new ReadableStream({
    start() {
      idx = reads.length
      reads.push(0)
    },
    pull(controller) {
      if (prefix && sent < prefix.length) {
        const slice = prefix.subarray(sent)
        const n = Math.min(slice.length, total - sent)
        controller.enqueue(slice.subarray(0, n))
        sent += n
        reads[idx] = sent
        return
      }
      if (sent >= total) {
        controller.close()
        return
      }
      const n = Math.min(CHUNK, total - sent)
      const chunk = new Uint8Array(n)
      chunk.fill(0x61)
      sent += n
      reads[idx] = sent
      controller.enqueue(chunk)
    },
  })
}

function expectStoppedEarly(reads: number[]) {
  expect(reads.length).toBeGreaterThan(0)
  for (const n of reads) {
    expect(n).toBeLessThan(OFFERED)
    expect(n).toBeLessThanOrEqual(MAX_PULL)
  }
}

function expectNoPayload<T extends { ok: boolean }>(result: T) {
  expect(result.ok).toBe(false)
  expect(JSON.stringify(result).length).toBeLessThan(8_000)
}

function serve(fetch: (req: Request) => Response | Promise<Response>) {
  return Bun.serve({ port: 0, hostname: '127.0.0.1', fetch })
}

/** robots.txt that allows the crawl, then a streamed body on `path`. */
function hostWith(path: string, body: (reads: number[]) => Response, reads: number[]) {
  const server = serve((req) => {
    const name = new URL(req.url).pathname
    if (name === '/robots.txt') return new Response('User-agent: *\nAllow: /\n', { status: 200 })
    if (name === path) return body(reads)
    return new Response('missing', { status: 404 })
  })
  return { server, url: `http://127.0.0.1:${server.port}${path}` }
}

describe('uncapped funder responses', () => {
  test('a fast oversized HTML body is refused before the whole payload is read', async () => {
    const reads: number[] = []
    const { server, url } = hostWith('/call', (bucket) => new Response(bombStream(OFFERED, bucket, HTML_PREFIX), {
      headers: { 'content-type': 'text/html; charset=utf-8' },
    }), reads)
    try {
      const raw = await fetchRaw(url, [])
      expectStoppedEarly(reads)
      expectNoPayload(raw)
    } finally {
      server.stop(true)
    }
  })

  test('a fast oversized PDF body is refused before the whole payload is read', async () => {
    const reads: number[] = []
    const { server, url } = hostWith('/guide.pdf', (bucket) => new Response(bombStream(OFFERED, bucket), {
      headers: { 'content-type': 'application/pdf' },
    }), reads)
    try {
      const raw = await fetchRaw(url, [])
      expectStoppedEarly(reads)
      expectNoPayload(raw)
    } finally {
      server.stop(true)
    }
  })

  test('an oversized robots.txt is not taken in full, and the page is still not a success if it is oversized too', async () => {
    const robotsReads: number[] = []
    const pageReads: number[] = []
    const server = serve((req) => {
      const name = new URL(req.url).pathname
      if (name === '/robots.txt') {
        return new Response(bombStream(OFFERED, robotsReads), { headers: { 'content-type': 'text/plain' } })
      }
      return new Response(bombStream(OFFERED, pageReads, HTML_PREFIX), { headers: { 'content-type': 'text/html' } })
    })
    try {
      const raw = await fetchRaw(`http://127.0.0.1:${server.port}/call`, [])
      expectStoppedEarly(robotsReads)
      expectNoPayload(raw)
      // The page may never be requested once robots.txt itself will not fit. If it is, it is capped too.
      if (pageReads.length) expectStoppedEarly(pageReads)
    } finally {
      server.stop(true)
    }
  })

  test('a redirect to an oversized body is refused before that body is read', async () => {
    const reads: number[] = []
    const bomb = serve((req) => {
      const name = new URL(req.url).pathname
      if (name === '/robots.txt') return new Response('', { status: 404 })
      return new Response(bombStream(OFFERED, reads, HTML_PREFIX), { headers: { 'content-type': 'text/html' } })
    })
    const front = serve((req) => {
      const name = new URL(req.url).pathname
      if (name === '/robots.txt') return new Response('User-agent: *\nAllow: /\n', { status: 200 })
      return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${bomb.port}/payload` } })
    })
    try {
      const raw = await fetchRaw(`http://127.0.0.1:${front.port}/call`, [])
      expectStoppedEarly(reads)
      expectNoPayload(raw)
    } finally {
      front.stop(true)
      bomb.stop(true)
    }
  })

  test('readPage refuses an oversized page the daily refresh would fetch', async () => {
    const reads: number[] = []
    const { server, url } = hostWith('/call', (bucket) => new Response(bombStream(OFFERED, bucket, HTML_PREFIX), {
      headers: { 'content-type': 'text/html; charset=utf-8' },
    }), reads)
    try {
      const page = await readPage(url, null)
      expectStoppedEarly(reads)
      expectNoPayload(page)
    } finally {
      server.stop(true)
    }
  }, { timeout: 90_000 })

  test('overlapping hosts are each refused without the payload, and a normal page still reads', async () => {
    const phrase = 'Applications are open for community groups restoring coastal habitat this season.'
    const bombs = Array.from({ length: 4 }, () => {
      const reads: number[] = []
      const hosted = hostWith('/call', (bucket) => new Response(bombStream(OFFERED, bucket, HTML_PREFIX), {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }), reads)
      return { ...hosted, reads }
    })
    const smallReads: number[] = []
    const small = serve((req) => {
      const name = new URL(req.url).pathname
      if (name === '/robots.txt') return new Response('User-agent: *\nAllow: /\n', { status: 200 })
      const html = `<html><body><p>${phrase}</p></body></html>`
      smallReads.push(new TextEncoder().encode(html).length)
      return new Response(html, { headers: { 'content-type': 'text/html' } })
    })
    const items = [
      ...bombs.map((b) => ({ url: b.url, selector: null as string | null })),
      { url: `http://127.0.0.1:${small.port}/call`, selector: null as string | null },
    ]
    try {
      const results = await readPages(items)
      for (const bomb of bombs) expectStoppedEarly(bomb.reads)
      expect(results.size).toBe(items.length)
      for (const [item, result] of results) {
        if (item.url.includes(String(small.port))) {
          expect(result.ok).toBe(true)
          if (result.ok) expect(result.text).toContain(phrase)
        } else {
          expectNoPayload(result)
        }
      }
      expect(Math.max(...smallReads)).toBeLessThan(MAX_PULL)
    } finally {
      for (const bomb of bombs) bomb.server.stop(true)
      small.stop(true)
    }
  }, { timeout: 120_000 })

  test('fetchPage refuses an oversized page and does not leave the payload in the page cache', async () => {
    const reads: number[] = []
    const { server, url } = hostWith('/call', (bucket) => new Response(bombStream(OFFERED, bucket, HTML_PREFIX), {
      headers: { 'content-type': 'text/html; charset=utf-8' },
    }), reads)
    const cache = join(process.cwd(), '.cache', 'pages')
    const before = new Set(existsSync(cache) ? readdirSync(cache) : [])
    try {
      let refused = false
      try {
        await fetchPage(url, { fresh: true })
      } catch {
        refused = true
      }
      expectStoppedEarly(reads)
      expect(refused).toBe(true)
      if (existsSync(cache)) {
        for (const name of readdirSync(cache)) {
          if (before.has(name)) continue
          expect(statSync(join(cache, name)).size).toBeLessThanOrEqual(MAX_PULL)
        }
      }
    } finally {
      if (existsSync(cache)) {
        for (const name of readdirSync(cache)) {
          if (!before.has(name)) rmSync(join(cache, name), { force: true })
        }
      }
      server.stop(true)
    }
  }, { timeout: 60_000 })
})
