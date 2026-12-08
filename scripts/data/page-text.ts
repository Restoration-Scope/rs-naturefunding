/// <reference types="bun" />
/**
 * Fetches a funder page and turns it into the plain text quotes are checked against.
 * Used by verify-quotes, sync-sources and the seeding agents, so a quote copied from
 * `bun scripts/data/page-text.ts <url>` is exactly what the checker sees.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { normalise } from '../../src/data/text'
import { officeText } from './convert'
import { isDocx } from './docx'
import { readPdf } from './pdf'
import { fetchCompletingChain } from './tls-chain'

const CACHE_DIR = join(process.cwd(), '.cache', 'pages')
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36 naturefunding.org-checker'

const DROPPED = 'script, style, noscript, template, svg, iframe, head'
const BLOCKS =
  'address, article, aside, blockquote, br, dd, details, div, dl, dt, figcaption, figure, footer, form, h1, h2, h3, h4, h5, h6, header, hr, li, main, nav, ol, p, pre, section, summary, table, tbody, td, th, thead, tr, ul'
const ELEMENT_BOUNDARY = '\uE000'

const NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '-', mdash: '-', hellip: '...',
  lsquo: "'", rsquo: "'", sbquo: "'", ldquo: '"', rdquo: '"', bdquo: '"', laquo: '«', raquo: '»',
  euro: '€', pound: '£', yen: '¥', cent: '¢', copy: '©', reg: '®', trade: '™', deg: '°', middot: '·',
  bull: '•', times: '×', shy: '', zwj: '', zwnj: '', thinsp: ' ', ensp: ' ', emsp: ' ',
  aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú', agrave: 'à', egrave: 'è', ograve: 'ò',
  auml: 'ä', euml: 'ë', iuml: 'ï', ouml: 'ö', uuml: 'ü', acirc: 'â', ecirc: 'ê', ocirc: 'ô', ccedil: 'ç',
  ntilde: 'ñ', atilde: 'ã', otilde: 'õ', szlig: 'ß', Aacute: 'Á', Eacute: 'É', Oacute: 'Ó', Uacute: 'Ú',
  oslash: 'ø', Oslash: 'Ø', aring: 'å', Aring: 'Å', aelig: 'æ', AElig: 'Æ', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü',
  sect: '§',
}

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m
    }
    return NAMED[e] ?? m
  })
}

export { comparable, normalise, quoteOnPage } from '../../src/data/text'

const CHALLENGE = /<title>\s*(just a moment\.\.\.|attention required! \| cloudflare|access denied|are you a robot)|enable javascript and cookies to continue|cf-chl-|incapsula incident id|_incapsula_resource|request unsuccessful\. incapsula|please wait while your request is being verified|\/\.well-known\/sgcaptcha/i

/** A bot-challenge page stands in for the real one; a real page is rarely this small, so long pages that mention one are read. */
export const isChallengePage = (html: string) => html.length < 30_000 && CHALLENGE.test(html)

const closesToken = /[\p{L}\p{N}%)]/u
const opensToken = /[\p{L}\p{N}(]/u
const needsSeparator = (before: string | undefined, after: string | undefined) =>
  !!before && !!after && !/\s/.test(before) && !/\s/.test(after) && closesToken.test(before) && opensToken.test(after)

function separateElementBoundaries(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!
    if (char !== ELEMENT_BOUNDARY) {
      out += char
      continue
    }
    while (text[i + 1] === ELEMENT_BOUNDARY) i++
    const before = out[out.length - 1]
    const after = text.slice(i + 1).match(/[^\uE000]/)?.[0]
    if (needsSeparator(before, after)) out += ' '
  }
  return out
}

export async function htmlToText(html: string, selector: string | null = null): Promise<string> {
  const cleaned = await new HTMLRewriter()
    .on(DROPPED, { element: (el) => { el.remove() } })
    .on(BLOCKS, { element: (el) => { el.before('\n'); el.after('\n') } })
    .on('*', { element: (el) => { el.before(ELEMENT_BOUNDARY); el.after(ELEMENT_BOUNDARY) } })
    .transform(new Response(html))
    .text()
  let text = ''
  let matched = false
  // Without a selector, the whole document: a stray early </body> (grih.info) ends the body for a streaming
  // parser, while a browser still shows what follows.
  const rewriter = selector
    ? new HTMLRewriter().on(selector, { element: () => { matched = true }, text: (t) => { text += t.text } })
    : new HTMLRewriter().onDocument({ text: (t) => { text += t.text } })
  await rewriter.transform(new Response(cleaned)).text()
  if (!matched && selector) throw new Error(`selector ${selector} matched nothing`)
  return normalise(decodeEntities(separateElementBoundaries(text)))
}

export type Page = { url: string; status: number; contentType: string; text: string; fetchedAt: string }

type Cached = { url: string; status: number; contentType: string; fetchedAt: string; file: string }

const key = (url: string) => createHash('sha256').update(url).digest('hex').slice(0, 24)

async function fetchRaw(url: string, fresh: boolean): Promise<{ meta: Cached; bytes: Buffer }> {
  mkdirSync(CACHE_DIR, { recursive: true })
  const metaPath = join(CACHE_DIR, `${key(url)}.json`)
  const today = new Date().toISOString().slice(0, 10)
  if (!fresh && existsSync(metaPath)) {
    const meta: Cached = JSON.parse(readFileSync(metaPath, 'utf8'))
    if (meta.fetchedAt.slice(0, 10) === today) return { meta, bytes: readFileSync(join(CACHE_DIR, meta.file)) }
  }
  const res = await fetchCompletingChain(url, {
    redirect: 'follow',
    headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.8', 'accept-language': 'en' },
    signal: AbortSignal.timeout(45_000),
  })
  const bytes = Buffer.from(await res.arrayBuffer())
  const contentType = res.headers.get('content-type') ?? ''
  const isPdf = contentType.includes('pdf') || bytes.subarray(0, 4).toString() === '%PDF'
  const kind = isPdf ? 'pdf' : isDocx(bytes) ? 'docx' : 'html'
  const meta: Cached = { url, status: res.status, contentType: isPdf ? 'application/pdf' : kind === 'docx' ? DOCX : contentType, fetchedAt: new Date().toISOString(), file: `${key(url)}.${kind}` }
  writeFileSync(join(CACHE_DIR, meta.file), bytes)
  writeFileSync(metaPath, JSON.stringify(meta, null, 2))
  return { meta, bytes }
}

export async function fetchPage(url: string, opts: { selector?: string | null; fresh?: boolean } = {}): Promise<Page> {
  const { meta, bytes } = await fetchRaw(url, opts.fresh ?? false)
  if (meta.status >= 400) throw new Error(`HTTP ${meta.status}`)
  if (meta.status === 202 && bytes.length === 0) throw new Error('HTTP 202 empty response')
  // PDFs with OCR on image pages, and office files, read exactly as the gather and the refresh read them.
  const office = meta.contentType === 'application/pdf' ? null : officeText(new Uint8Array(bytes))
  const html = meta.contentType === 'application/pdf' || office ? null : bytes.toString('utf8')
  if (html !== null && isChallengePage(html)) throw new Error(`blocked: HTTP ${meta.status} bot challenge page`)
  const text = meta.contentType === 'application/pdf'
    ? normalise(readPdf(new Uint8Array(bytes)).pages.join('\n'))
    : office
      ? normalise(office.text)
      : await htmlToText(html!, opts.selector ?? null)
  if (!text && meta.status === 202) throw new Error('HTTP 202 empty response')
  return { url, status: meta.status, contentType: meta.contentType, text, fetchedAt: meta.fetchedAt }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const flag = (name: string) => {
    const i = args.indexOf(name)
    return i === -1 ? null : args.splice(i, 2)[1] ?? null
  }
  const selector = flag('--selector')
  const grep = flag('--grep')
  const fresh = args.includes('--fresh')
  const url = args.find((a) => !a.startsWith('--'))
  if (!url) {
    console.error('usage: bun scripts/data/page-text.ts <url> [--selector css] [--grep word] [--fresh]')
    process.exit(2)
  }
  const page = await fetchPage(url, { selector, fresh })
  if (!grep) console.log(page.text)
  else {
    const lower = page.text.toLowerCase()
    const needle = grep.toLowerCase()
    let i = lower.indexOf(needle)
    if (i === -1) console.log(`(no match for "${grep}")`)
    while (i !== -1) {
      console.log(`… ${page.text.slice(Math.max(0, i - 300), i + 300)} …\n`)
      i = lower.indexOf(needle, i + needle.length)
    }
  }
  console.error(`[${page.status} ${page.contentType} ${page.text.length} chars]`)
}
