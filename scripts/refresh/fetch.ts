/**
 * Reads funder pages politely: an honest user agent, robots.txt, a timeout, and a gap
 * between requests to the same host. Pages turn into the same text the seeding and
 * quote checks use (scripts/data/page-text.ts); only its hash is kept.
 */
import { createHash } from 'node:crypto'
import { BodyTooLarge, readCapped, readCappedText } from '../data/capped-body'
import { officeText } from '../data/convert'
import { htmlToText, normalise } from '../data/page-text'
import { readPdf, withoutOcr } from '../data/pdf'
import { fetchCompletingChain } from '../data/tls-chain'

export const USER_AGENT = 'Mozilla/5.0 (compatible; naturefunding-refresh/1.0; +https://naturefunding.org/about/)'
const ROBOTS_TOKEN = 'naturefunding-refresh'
const TIMEOUT_MS = 30_000
export const HOST_GAP_MS = 4_000
const PARALLEL_HOSTS = 4
/** RFC 9309 asks crawlers to parse at least the first 500 KiB of robots.txt; the rest is never read. */
const ROBOTS_MAX_BYTES = 512 * 1024

export type FailureKind = 'blocked' | 'robots' | 'http' | 'timeout' | 'network' | 'selector' | 'unreadable'

export type Fetched =
  /** `finalUrl` is where redirects ended. */
  | { ok: true; url: string; finalUrl: string; status: number; pdf: boolean; text: string; hash: string }
  | { ok: false; url: string; kind: FailureKind; message: string }

/** The page's hash, over its text layer: OCR text is left out, so the tesseract a run has never reads as a change. */
export const hashText = (text: string) => `sha256:${createHash('sha256').update(normalise(withoutOcr(text))).digest('hex')}`

const CHALLENGE = /<title>\s*(just a moment\.\.\.|attention required! \| cloudflare|access denied|are you a robot)|enable javascript and cookies to continue|cf-chl-|incapsula incident id|_incapsula_resource|request unsuccessful\. incapsula/i

/** A failed response or a bot-challenge page, or null when the page can be read. */
export function classifyResponse(status: number, body: string): { kind: FailureKind; message: string } | null {
  const challenge = body.length < 30_000 && CHALLENGE.test(body)
  if ([401, 403, 429, 451].includes(status)) return { kind: 'blocked', message: `HTTP ${status}` }
  if (status === 503 && challenge) return { kind: 'blocked', message: 'HTTP 503 bot challenge' }
  if (status >= 400) return { kind: 'http', message: `HTTP ${status}` }
  if (challenge) return { kind: 'blocked', message: `HTTP ${status} bot challenge page` }
  return null
}

/** Whether robots.txt lets us read a path: our own group if present, else `*`. Longest match wins; Allow wins ties. */
export function robotsAllows(robots: string, path: string): boolean {
  const groups: { agents: string[]; rules: { allow: boolean; prefix: string }[] }[] = []
  let current: (typeof groups)[number] | null = null
  let lastWasAgent = false
  for (const raw of robots.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim()
    const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line)
    if (!m) continue
    const field = m[1].toLowerCase()
    const value = m[2].trim()
    if (field === 'user-agent') {
      if (!current || !lastWasAgent) groups.push((current = { agents: [], rules: [] }))
      current.agents.push(value.toLowerCase())
      lastWasAgent = true
    } else if ((field === 'allow' || field === 'disallow') && current) {
      if (value) current.rules.push({ allow: field === 'allow', prefix: value.replace(/\*$/, '') })
      lastWasAgent = false
    } else {
      lastWasAgent = false
    }
  }
  const ours = groups.filter((g) => g.agents.some((a) => a !== '*' && ROBOTS_TOKEN.startsWith(a)))
  const rules = (ours.length ? ours : groups.filter((g) => g.agents.includes('*'))).flatMap((g) => g.rules)
  let best: { allow: boolean; prefix: string } | null = null
  for (const r of rules) {
    if (!path.startsWith(r.prefix)) continue
    if (!best || r.prefix.length > best.prefix.length || (r.prefix.length === best.prefix.length && r.allow)) best = r
  }
  return best?.allow ?? true
}

/** A server that leaves out its intermediate certificate is read the way a browser reads it (tls-chain.ts). */
const get = (url: string) =>
  fetchCompletingChain(url, {
    redirect: 'follow',
    headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.8', 'accept-language': 'en' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })

const robotsCache = new Map<string, Promise<string>>()
function robotsFor(origin: string): Promise<string> {
  let p = robotsCache.get(origin)
  if (!p) {
    p = get(`${origin}/robots.txt`)
      .then((r) => (r.ok ? readCappedText(r, ROBOTS_MAX_BYTES, { truncate: true }) : ''))
      .catch(() => '')
    robotsCache.set(origin, p)
  }
  return p
}

export type Raw =
  | { ok: true; url: string; finalUrl: string; status: number; pdf: boolean; contentType: string; bytes: Uint8Array; body: string }
  | { ok: false; url: string; kind: FailureKind; message: string }

/** The waits before each retry of a transient failure: two retries, then the failure stands. */
export const RETRY_DELAYS_MS = [5_000, 20_000]

/** A dropped connection, no answer or a server error (5xx), which a later try often gets past. Never a block, robots or a 404. */
export const isTransient = (f: { kind: FailureKind; message: string }) =>
  f.kind === 'network' || f.kind === 'timeout' || (f.kind === 'http' && /^HTTP 5\d\d$/.test(f.message))

/**
 * One polite read: robots.txt first, then the bytes, refused when blocked or failed. A transient failure is
 * retried after each wait in `delays`. Shared by the refresh and the requirements gather.
 */
export async function fetchRaw(url: string, delays: number[] = RETRY_DELAYS_MS): Promise<Raw> {
  const u = new URL(url)
  if (!robotsAllows(await robotsFor(u.origin), u.pathname + u.search)) {
    return { ok: false, url, kind: 'robots', message: 'robots.txt disallows this page' }
  }
  for (let attempt = 0; ; attempt++) {
    const r = await fetchOnce(url)
    if (r.ok || !isTransient(r)) return r
    if (attempt >= delays.length) return resetToBlocked(r)
    await Bun.sleep(delays[attempt])
  }
}

/**
 * A server that resets the connection on every try is filtering bots by user agent (a browser reads the
 * same page), not down: it counts as blocked, so it joins the browser-read queue and is never marked dead.
 */
export const resetToBlocked = <R extends { ok: false; kind: FailureKind; message: string }>(r: R): R =>
  r.kind === 'network' && /ECONNRESET/.test(r.message)
    ? { ...r, kind: 'blocked', message: 'connection reset on every try: the server filters bots' }
    : r

async function fetchOnce(url: string): Promise<Raw> {
  let res: Response
  let bytes: Uint8Array
  try {
    res = await get(url)
    bytes = await readCapped(res)
  } catch (e) {
    const err = e as Error
    if (err instanceof BodyTooLarge) return { ok: false, url, kind: 'unreadable', message: err.message }
    const timeout = err.name === 'TimeoutError' || err.name === 'AbortError'
    return { ok: false, url, kind: timeout ? 'timeout' : 'network', message: timeout ? `no answer in ${TIMEOUT_MS / 1000}s` : err.message }
  }
  const contentType = res.headers.get('content-type') ?? ''
  const pdf = contentType.includes('pdf') || new TextDecoder().decode(bytes.subarray(0, 4)) === '%PDF'
  const body = pdf ? '' : new TextDecoder().decode(bytes)
  const failure = classifyResponse(res.status, body)
  if (failure) return { ok: false, url, ...failure }
  return { ok: true, url, finalUrl: res.url || url, status: res.status, pdf, contentType, bytes, body }
}

export async function readPage(url: string, selector: string | null): Promise<Fetched> {
  const raw = await fetchRaw(url)
  if (!raw.ok) return raw
  const { pdf, bytes, body } = raw
  const res = { url: raw.finalUrl, status: raw.status }
  try {
    const office = pdf ? null : officeText(bytes)
    const text = pdf ? normalise(readPdf(bytes).pages.join('\n')) : office ? normalise(office.text) : await htmlToText(body, selector)
    if (text.length < 40) return { ok: false, url, kind: 'unreadable', message: `only ${text.length} characters of text` }
    return { ok: true, url, finalUrl: res.url || url, status: res.status, pdf, text, hash: hashText(text) }
  } catch (e) {
    const message = (e as Error).message
    return { ok: false, url, kind: message.includes('selector') ? 'selector' : 'unreadable', message }
  }
}

/** Reads every page, a few hosts at once, one request at a time per host with a gap between. */
export async function readPages<T extends { url: string; selector: string | null }>(
  items: T[],
  read: (url: string, selector: string | null) => Promise<Fetched> = readPage,
  gapMs = HOST_GAP_MS,
): Promise<Map<T, Fetched>> {
  const byHost = new Map<string, T[]>()
  for (const item of items) {
    const host = new URL(item.url).host
    byHost.set(host, [...(byHost.get(host) ?? []), item])
  }
  const queues = [...byHost.values()]
  const results = new Map<T, Fetched>()
  await Promise.all(
    Array.from({ length: Math.min(PARALLEL_HOSTS, queues.length) }, async () => {
      for (let queue = queues.shift(); queue; queue = queues.shift()) {
        for (const [i, item] of queue.entries()) {
          if (i > 0) await Bun.sleep(gapMs)
          results.set(item, await read(item.url, item.selector))
        }
      }
    }),
  )
  return results
}
