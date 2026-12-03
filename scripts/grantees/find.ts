/**
 * Finds who a programme funded before, on the funder's own site, and writes `past_grants` with its quotes.
 *
 *   bun scripts/grantees/find.ts <id…>          these programmes
 *   bun scripts/grantees/find.ts --next 40      the next 40 without past_grants, open and upcoming calls first,
 *                                               skipping any an earlier run report found nothing or only a lead for
 *
 * Options: --retry (with --next, also those earlier runs tried), --model <name> (default cursor:gpt-5.6-luna-high; gpt-*, claude-* or cursor:<model>), --dry (report only),
 * --concurrency <n> (programmes at once, default 6).
 * It reads the programme's cited pages and the funder's home page, follows links named like a list of grantees on
 * the funder's own site, asks the model to copy the list's facts, and keeps only what code can check on the page
 * (`factFrom`). A list that doesn't name the programme is a lead in the report, never a fact. The list page joins
 * sources.json so the refresh re-reads it. Report: .cache/grantees/runs/<time>.json.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { loadData } from '../../src/data/load'
import { programme as programmeSchema, type Programme, type Source } from '../../src/data/schema'
import { htmlToText } from '../data/page-text'
import { linksFrom, politeReader, programmeNames, seedsOf } from '../requirements/gather'
import { claudeModel, cursorModel, openaiModel, type JsonModel } from '../requirements/models'
import { serialise } from '../requirements/write'
import { answerSchema, factFrom, LIST_WORDS, listLinks, sameSite, SYSTEM, userPrompt } from './grantees'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    next: { type: 'string' },
    model: { type: 'string', default: 'cursor:gpt-5.6-luna-high' },
    dry: { type: 'boolean', default: false },
    retry: { type: 'boolean', default: false },
    concurrency: { type: 'string', default: '6' },
  },
})

const positive = (name: string, v: string | undefined) => {
  if (v !== undefined && !/^[1-9]\d*$/.test(v)) throw new Error(`--${name} takes a whole number above 0, not ${v}`)
}
positive('next', values.next)
positive('concurrency', values.concurrency)

const MAX_LINKS = 3
const MAX_CHARS = 60_000
const today = new Date().toISOString().slice(0, 10)
const picked: JsonModel | null = values.model!.startsWith('cursor:')
  ? cursorModel(values.model!.slice('cursor:'.length))
  : values.model!.startsWith('claude-')
    ? claudeModel(values.model!)
    : openaiModel(values.model!, { effort: 'medium' })
if (!picked) throw new Error(`no key for ${values.model}: set OPENAI_API_KEY, or use cursor:<model>`)
const model = picked

const { programmes, sources } = loadData()
const byFunder = new Map<string, number>()
for (const p of programmes) byFunder.set(p.funder.name, (byFunder.get(p.funder.name) ?? 0) + 1)
const hasChildren = new Set(programmes.map((p) => p.parent).filter(Boolean))

const runs = join('.cache', 'grantees', 'runs')
/** Programmes an earlier run already tried without writing: --next skips them unless --retry. */
const triedBefore = new Set<string>(
  values.retry || !existsSync(runs)
    ? []
    : readdirSync(runs).flatMap((f) => (JSON.parse(readFileSync(join(runs, f), 'utf8')) as Row[]).filter((r) => r.outcome === 'none' || r.outcome === 'lead').map((r) => r.id)),
)

let ids = positionals
if (values.next) {
  const rank = (p: Programme) => (p.calls.some((c) => c.status === 'open') ? 0 : p.calls.some((c) => c.status === 'upcoming') ? 1 : 2)
  ids = programmes
    .filter((p) => !p.past_grants && !p.parent && !triedBefore.has(p.id))
    .sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id))
    .slice(0, Number(values.next))
    .map((p) => p.id)
}

const read = politeReader(join('.cache', 'grantees', 'pages'))
const textOf = async (url: string) => {
  const r = await read(url)
  if (!r.ok || r.pdf) return null
  return { finalUrl: r.finalUrl, html: r.html, text: await htmlToText(r.html) }
}

type Row = { id: string; outcome: 'written' | 'lead' | 'none' | 'error'; url?: string; why: string; tried: string[] }
const rows: Row[] = []
let nextSources: Source[] = sources.map((s) => ({ ...s }))

async function one(id: string) {
  const p = programmes.find((x) => x.id === id)
  if (!p) {
    rows.push({ id, outcome: 'error', why: 'no such programme', tried: [] })
    return
  }
  const names = programmeNames(p)
  // A funder with one listing here, and no partner programmes under it: its list can only be this programme's.
  const onlyProgramme = byFunder.get(p.funder.name) === 1 && !hasChildren.has(p.id) && p.parent === null
  const funderUrls = [p.url, p.funder.url]
  const seeds = [...new Set([...seedsOf(p).slice(0, 4), p.funder.url])]
  const candidates = new Map<string, { url: string; score: number }>()
  for (const seed of seeds) {
    const page = await textOf(seed).catch(() => null)
    if (!page) continue
    // A programme page that lists earlier grants itself ("Previous grantees") is a candidate too.
    if (seed !== p.funder.url && LIST_WORDS.test(page.text) && !candidates.has(page.finalUrl)) candidates.set(page.finalUrl, { url: page.finalUrl, score: 1 })
    for (const l of listLinks(await linksFrom(page.html, page.finalUrl), page.finalUrl, funderUrls, names)) {
      if ((candidates.get(l.url)?.score ?? -1) < l.score) candidates.set(l.url, l)
    }
  }
  const tried: string[] = []
  let row: Row = { id, outcome: 'none', why: candidates.size ? 'no link led to a list we could use' : 'no link named like a list of grantees', tried }
  for (const c of [...candidates.values()].sort((a, b) => b.score - a.score).slice(0, MAX_LINKS)) {
    tried.push(c.url)
    const page = await textOf(c.url).catch(() => null)
    if (!page || page.text.length < 300) continue
    // A link that redirects off the funder's site no longer leads to the funder's own list.
    if (!sameSite(page.finalUrl, c.url)) continue
    let answer
    try {
      answer = (await model.json(SYSTEM, userPrompt(p, page.finalUrl, page.text.slice(0, MAX_CHARS)), answerSchema)).value
    } catch (e) {
      row = { id, outcome: 'error', url: page.finalUrl, why: (e as Error).message.slice(0, 200), tried }
      continue
    }
    const found = factFrom(answer, page.text, page.finalUrl, today, names, onlyProgramme, p.funder.name)
    if ('reject' in found) {
      if (answer.is_list && row.outcome !== 'lead') row = { id, outcome: 'lead', url: page.finalUrl, why: found.reject, tried }
      continue
    }
    const next = { ...p, past_grants: found.past_grants, evidence: { ...p.evidence, past_grants: found.evidence } }
    const parsed = programmeSchema.safeParse(next)
    if (!parsed.success) {
      row = { id, outcome: 'error', url: page.finalUrl, why: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ').slice(0, 300), tried }
      continue
    }
    row = { id, outcome: 'written', url: page.finalUrl, why: JSON.stringify(found.past_grants), tried }
    if (!values.dry) {
      // The watcher first, then the programme: a run cut off between the two still loads.
      if (!nextSources.some((s) => s.programme_id === id && s.url === page.finalUrl)) {
        const n = Math.max(0, ...nextSources.filter((s) => s.programme_id === id).map((s) => Number(s.id.slice(id.length + 1)) || 0))
        nextSources = [...nextSources, { id: `${id}-${n + 1}`, programme_id: id, url: page.finalUrl, selector: null, hint: null, cycle: 'monthly' }]
        writeFileSync(join('data', 'sources.json'), `${JSON.stringify(nextSources, null, 2)}\n`)
      }
      const file = join('data', 'programmes', `${id}.json`)
      writeFileSync(file, serialise(parsed.data, readFileSync(file, 'utf8')))
    }
    break
  }
  rows.push(row)
  console.log(`${row.outcome.padEnd(7)} ${id}${row.url ? ` ${row.url}` : ''}: ${row.why}`)
}

// Several programmes at once; the reader still waits between requests to one host.
const queue = [...ids]
await Promise.all(Array.from({ length: Number(values.concurrency) }, async () => {
  for (let id = queue.shift(); id; id = queue.shift()) await one(id)
}))

mkdirSync(runs, { recursive: true })
const file = join(runs, `${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
writeFileSync(file, JSON.stringify(rows, null, 1))
const count = (o: Row['outcome']) => rows.filter((r) => r.outcome === o).length
console.log(`\n${rows.length} programmes: ${count('written')} written, ${count('lead')} leads, ${count('none')} none, ${count('error')} errors. Report: ${file}`)
