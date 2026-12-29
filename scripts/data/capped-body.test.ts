import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fetchRaw, readPage, readPages } from '../refresh/fetch'
import { BodyTooLarge, MAX_BODY_BYTES, readCapped } from './capped-body'
import { fetchPage } from './page-text'

const CHUNK = 32 * 1024
/** Over loopback the kernel holds the server's send buffer and our receive buffer (up to 4 + 6 MiB on Linux), beyond what we read. */
const SOCKET_BUFFERS = 16 * 1024 * 1024
const OFFERED = 64 * 1024 * 1024

/** An endless-looking body that counts how much of it was ever pulled. */
function counted(total: number, prefix = '<html><body><p>') {
  const pulled = { n: 0 }
  const head = new TextEncoder().encode(prefix)
  const stream = new ReadableStream<Uint8Array>({
    pull(c) {
      if (pulled.n >= total) return c.close()
      const chunk = pulled.n === 0 && head.length ? head : new Uint8Array(Math.min(CHUNK, total - pulled.n)).fill(0x61)
      pulled.n += chunk.length
      c.enqueue(chunk)
    },
  })
  return { stream, pulled }
}

describe('readCapped', () => {
  test('stops pulling a body once it passes the cap', async () => {
    const { stream, pulled } = counted(OFFERED)
    await expect(readCapped(new Response(stream))).rejects.toBeInstanceOf(BodyTooLarge)
    expect(pulled.n).toBeLessThanOrEqual(MAX_BODY_BYTES + 2 * CHUNK)
  })

  test('refuses a declared Content-Length over the cap without reading', async () => {
    const { stream, pulled } = counted(OFFERED)
    const res = new Response(stream, { headers: { 'content-length': String(OFFERED) } })
    await expect(readCapped(res)).rejects.toBeInstanceOf(BodyTooLarge)
    expect(pulled.n).toBeLessThanOrEqual(CHUNK)
  })

  test('truncate returns the first bytes and reads no further', async () => {
    const { stream, pulled } = counted(OFFERED, '')
    const bytes = await readCapped(new Response(stream), 100_000, { truncate: true })
    expect(bytes.length).toBe(100_000)
    expect(pulled.n).toBeLessThanOrEqual(100_000 + 2 * CHUNK)
  })

  test('a body under the cap is returned whole', async () => {
    const body = new Uint8Array(3 * 1024 * 1024).fill(0x62)
    expect((await readCapped(new Response(body))).length).toBe(body.length)
  })
})

function host(body: () => Response) {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (req) => (new URL(req.url).pathname === '/robots.txt' ? new Response('User-agent: *\nAllow: /\n') : body()),
  })
  return { server, url: `http://127.0.0.1:${server.port}/call` }
}

function bomb() {
  const pulls: { n: number }[] = []
  const hosted = host(() => {
    const { stream, pulled } = counted(OFFERED)
    pulls.push(pulled)
    return new Response(stream, { headers: { 'content-type': 'text/html' } })
  })
  return { ...hosted, pulls }
}

const stoppedEarly = (pulls: { n: number }[]) => {
  expect(pulls.length).toBeGreaterThan(0)
  for (const p of pulls) expect(p.n).toBeLessThan(MAX_BODY_BYTES + SOCKET_BUFFERS)
}
const noPayload = (r: { ok: boolean }) => {
  expect(r.ok).toBe(false)
  expect(JSON.stringify(r).length).toBeLessThan(8_000)
}

describe('funder readers refuse oversized bodies', () => {
  test('fetchRaw and readPage', async () => {
    const b = bomb()
    try {
      const raw = await fetchRaw(b.url, [])
      noPayload(raw)
      if (!raw.ok) expect(raw.kind).toBe('unreadable')
      noPayload(await readPage(b.url, null))
      stoppedEarly(b.pulls)
    } finally {
      b.server.stop(true)
    }
  })

  test('a compressed body is capped on what it expands to', async () => {
    const packed = Bun.gzipSync(new Uint8Array(OFFERED).fill(0x61))
    const { server, url } = host(() => new Response(packed, { headers: { 'content-type': 'text/html', 'content-encoding': 'gzip' } }))
    try {
      noPayload(await fetchRaw(url, []))
    } finally {
      server.stop(true)
    }
  })

  test('readPages refuses overlapping oversized hosts and still reads a normal page', async () => {
    const phrase = 'Applications are open for community groups restoring coastal habitat this season.'
    const bombs = Array.from({ length: 4 }, bomb)
    const small = host(() => new Response(`<html><body><p>${phrase}</p></body></html>`, { headers: { 'content-type': 'text/html' } }))
    const items = [...bombs, small].map((h) => ({ url: h.url, selector: null }))
    try {
      const results = await readPages(items)
      for (const [item, r] of results) {
        if (item.url === small.url) expect(r.ok && r.text).toContain(phrase)
        else noPayload(r)
      }
      for (const b of bombs) stoppedEarly(b.pulls)
    } finally {
      for (const h of [...bombs, small]) h.server.stop(true)
    }
  }, 60_000)

  test('fetchPage throws and caches nothing', async () => {
    const b = bomb()
    const cache = join(process.cwd(), '.cache', 'pages')
    const before = new Set(existsSync(cache) ? readdirSync(cache) : [])
    try {
      await expect(fetchPage(b.url, { fresh: true })).rejects.toBeInstanceOf(BodyTooLarge)
      stoppedEarly(b.pulls)
      const added = existsSync(cache) ? readdirSync(cache).filter((n) => !before.has(n)) : []
      for (const n of added) expect(statSync(join(cache, n)).size).toBeLessThanOrEqual(MAX_BODY_BYTES)
      expect(added).toEqual([])
    } finally {
      for (const n of existsSync(cache) ? readdirSync(cache) : []) if (!before.has(n)) rmSync(join(cache, n), { force: true })
      b.server.stop(true)
    }
  })
})
