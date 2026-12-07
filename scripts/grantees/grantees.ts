/**
 * Finding a programme's past grants on the funder's own site: which links may lead to its list of grantees,
 * what we ask a model to read from that list, and the code checks that turn an answer into a fact.
 */
import { z } from 'zod'
import { FUNDED_WORDS, pastGrantsProblems } from '../../src/data/past-grants'
import { iso2, type Evidence, type Programme } from '../../src/data/schema'
import { comparable, quoteOnPage } from '../../src/data/text'
import { siteOf } from '../refresh/discover-web'
import type { Link } from '../requirements/gather'

export { FUNDED_WORDS }

/** Pages for people who already hold a grant, or for applying: never the list itself. */
export const NOT_LIST = /\b(resources?|forms?|polic(y|ies)|faq|how to|apply|application|guidelines?|reporting|login|portal|contest|photograph)/i

/** Words for a list of past grants or grantees, in the languages funders' sites use most. */
export const LIST_WORDS =
  /\b(grantees?|our projects|supported projects|project (map|database|list)|grants? list|list of (grants|grantees|projects|awards)|awards? (made|list)|funded (groups|organi[sz]ations|work)|grant ?recipients?|awardees?|(past|previous|recent|current) (grants|grantees|projects|awards|winners|recipients|rounds?)|grants? (awarded|made|database|map)|funded projects|projects? (we('ve| have)? )?(funded|supported)|who we('ve| have)? funded|our grants|award(ed)? (projects|list|grants)|winners|portfolio|projets? (financ|soutenu|laur)|laur[ée]ats|beneficiari|proyectos? (financiad|apoyad|seleccionad|ganador)|ganadores|projetos? (apoiad|financiad|selecionad)|gef(ö|oe)rderte projekte|f(ö|oe)rderprojekte|progetti (finanziat|sostenut|vincitor)|gesteunde projecten|toegekende)/i

/** Both URLs on one funder's site: "foundation.co.uk" and "other.co.uk" are not. */
export const sameSite = (a: string, b: string) => {
  const host = (u: string) => siteOf(new URL(u).hostname)
  try {
    return host(a) === host(b)
  } catch {
    return false
  }
}

export type ListLink = { url: string; text: string; score: number }

/**
 * The links on a funder's page that may lead to its list of past grants, best first: on the funder's own site,
 * named like a list of grantees, ranked up when the link or its surroundings name the programme.
 */
export function listLinks(links: Link[], pageUrl: string, funderUrls: string[], names: string[]): ListLink[] {
  const out = new Map<string, ListLink>()
  for (const l of links) {
    let url: string
    try {
      url = new URL(l.href, pageUrl).toString().replace(/#.*$/, '')
    } catch {
      continue
    }
    if (!/^https?:/.test(url) || /\.(pdf|docx?|xlsx?|zip|jpe?g|png)(\?|$)/i.test(url)) continue
    if (!funderUrls.some((f) => sameSite(url, f))) continue
    let path: string
    try {
      path = decodeURIComponent(new URL(url).pathname)
    } catch {
      continue
    }
    // The page's own path segment says what it is; a parent folder ("/grant-application/past-grantees") doesn't.
    const own = path.replace(/\/$/, '').split('/').at(-1)!.replace(/[-_]+/g, ' ')
    path = path.replace(/[-_/]+/g, ' ')
    const inText = LIST_WORDS.test(l.text)
    const inPath = LIST_WORDS.test(path)
    if (!inText && !inPath) continue
    if (NOT_LIST.test(l.text) || NOT_LIST.test(own)) continue
    const named = names.some((n) => comparable(l.context).includes(n) || comparable(l.text).includes(n))
    const score = (inText ? 2 : 0) + (inPath ? 1 : 0) + (named ? 2 : 0)
    const key = url.replace(/\/$/, '')
    if ((out.get(key)?.score ?? -1) < score) out.set(key, { url, text: l.text, score })
  }
  return [...out.values()].sort((a, b) => b.score - a.score)
}

/** What the model reads from a page that may list the programme's past grants. */
export const answerSchema = z.object({
  is_list: z.boolean().describe('true when the page lists grants or grantees the funder already funded (a list, table, map or database of awards), not a call for applications or one news story.'),
  for_programme: z.boolean().describe('true when the page says the list is for this programme; false when it is for the funder at large, another programme or theme, or unclear.'),
  list_quote: z.string().nullable().describe('A sentence or heading copied exactly from the page that names the list and, where the page says them, the round, years or count.'),
  period: z.string().nullable().describe('The round or years the list covers, as the page gives them ("2025 round", "2019–2024"); null when it doesn’t say.'),
  total: z.number().int().positive().nullable().describe('How many grants or grantees the list holds, only when the page states the count; null otherwise. Never counted by you.'),
  examples: z
    .array(
      z.object({
        name: z.string().describe('An organisation the page lists as funded, exactly as written.'),
        country: iso2.nullable().describe('ISO 3166-1 alpha-2 code of where the project is, only when the quote names the country.'),
        quote: z.string().describe('The list entry for this organisation copied exactly from the page: its row or sentence with the project, place or amount, not the name alone (at most 300 characters). When the entry names a person, copy only a part that names the organisation without the person.'),
      }),
    )
    .describe('Up to three organisations from the list, the most recent first. Organisations only: never a private person, a student or a researcher by name.'),
})
export type Answer = z.infer<typeof answerSchema>

export const SYSTEM = `You read one web page from a funder's own site for naturefunding.org, a free listing of nature grants. Decide whether the page lists who a named programme already funded, and copy facts from it.
Rules:
- Copy every quote exactly as the page writes it, character for character, in the page's language. Never paraphrase or join text from different places.
- Never infer: a period or count the page doesn't state is null.
- Examples are organisations only, never the funder itself or its own staff projects. Leave out private people, students and researchers named as grantees, and keep people's names out of every quote.
- list_quote is the heading or sentence that says these are grants, grantees or awards ("2025 grant recipients", "Meet past grantees").
- for_programme is true only when the page says the list is for this programme, by its name or as the only grants the page covers for this programme's purpose. A list of the funder's other programmes (another theme, such as education when the programme is marine) is false.`

export const userPrompt = (p: Pick<Programme, 'name' | 'funder'>, url: string, text: string) =>
  `Programme: ${p.name}\nFunder: ${p.funder.name}\nPage: ${url}\n\nPage text:\n${text}`

/** A quote without the stray punctuation it was cut at, at either end; the words between stay as the page has them. */
export const tidy = (q: string) => q.trim().replace(/^[)\]\s,;:|–-]+/, '').replace(/[(\[\s,;:|–-]+$/, '').trim()

export type Found = { past_grants: NonNullable<Programme['past_grants']>; evidence: Evidence[] }

/**
 * The fact the code can stand behind, or why not: the list is this programme's, every quote is on the page, an
 * example whose quote doesn't name it is dropped, and a period or count no quote states is dropped.
 */
export function factFrom(a: Answer, page: string, url: string, today: string, names: string[], onlyProgramme: boolean, funder = ''): Found | { reject: string } {
  if (!a.is_list) return { reject: 'not a list of past grants' }
  const text = comparable(page)
  const namesIt = names.some((n) => text.includes(n))
  if (!a.for_programme || (!namesIt && !onlyProgramme)) return { reject: 'the list doesn’t name this programme: a lead, not a fact' }
  const listQuote = tidy(a.list_quote ?? '')
  if (!listQuote || !quoteOnPage(text, listQuote)) return { reject: 'the list quote is not on the page' }
  if (!FUNDED_WORDS.test(listQuote)) return { reject: 'the list quote doesn’t say these were grants or grantees' }
  if (listQuote.length > 400) return { reject: 'the list quote is longer than 400 characters' }
  const ev = (quote: string): Evidence => ({ source_url: url, quote, checked_at: today, method: 'page' })
  const letters = (s: string) => comparable(s).replace(/[^\p{L}\p{N}]/gu, '')
  const funderKey = letters(funder)
  const seen = new Set<string>()
  const examples = a.examples
    .map((e) => ({ ...e, quote: tidy(e.quote) }))
    // A funder listed among its own grantees (its in-house projects) shows nothing about who else it funds.
    .filter((e) => !funderKey || !letters(e.name).includes(funderKey))
    .filter((e) => !seen.has(letters(e.name)) && !!seen.add(letters(e.name)))
    // The entry, not the name alone: a bare "(Birds Georgia)" doesn't show what was funded.
    .filter((e) => e.quote.length <= 400 && quoteOnPage(text, e.quote) && comparable(e.quote).replace(/[^\p{L}\p{N}]/gu, '').length >= comparable(e.name).replace(/[^\p{L}\p{N}]/gu, '').length + 8)
    .slice(0, 3)
    .map((e) => ({ name: e.name.trim().slice(0, 120), ...(e.country ? { country: e.country } : {}), quote: e.quote }))
  const fact = () => ({
    ...(period ? { period } : {}),
    ...(total ? { total } : {}),
    ...(kept.length ? { examples: kept.map(({ quote: _q, ...x }) => x) } : {}),
  })
  let period = a.period && a.period.length >= 3 && a.period.length <= 60 ? a.period : undefined
  let total = a.total ?? undefined
  let kept = examples
  // Drop what the checks fault, one item at a time: a bad example alone, a country alone, an unstated period or count.
  for (let round = 0; round < 8; round++) {
    const problems = pastGrantsProblems(fact(), [listQuote, ...kept.map((e) => e.quote)])
    if (!problems.length) break
    const [where, , i, key] = problems[0]!.path
    if (problems[0]!.path.length === 1) break
    if (where === 'past_grants' && problems[0]!.path[1] === 'period') period = undefined
    else if (where === 'past_grants' && problems[0]!.path[1] === 'total') total = undefined
    else if (where === 'past_grants' && key === 'country') kept = kept.map((e, j) => (j === i ? { name: e.name, quote: e.quote } : e))
    else if (where === 'past_grants' && typeof i === 'number') kept = kept.filter((_, j) => j !== i)
    else return { reject: problems[0]!.why }
  }
  if (!kept.length && !total) return { reject: 'no organisation or count we can quote from the list' }
  return { past_grants: fact(), evidence: [ev(listQuote), ...kept.map((e) => ev(e.quote))] }
}
