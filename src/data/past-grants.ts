import { comparable } from './text'

type PastGrants = {
  period?: string
  total?: number
  examples?: { name: string; country?: string }[]
}

/** The languages funders' lists come in most: a country counts as named when its quote uses any of these names. */
const LANGS = ['en', 'es', 'fr', 'de', 'pt', 'it', 'nl']
const countryNames = (code: string) =>
  LANGS.map((l) => new Intl.DisplayNames([l], { type: 'region' }).of(code)).filter((n): n is string => !!n && n !== code)

/** The digits of every number a quote states, separators dropped ("1,250" and "1 250" are 1250). */
const numbersIn = (quote: string) => (quote.match(/\d[\d.,   ]*\d|\d/g) ?? []).map((n) => n.replace(/[.,   ]/g, ''))

/**
 * Why a programme's past grants don't match their quotes, or nothing: the list's quote comes first, then one quote
 * per example that names the organisation (and its country, when given); every year of the period and the count
 * are stated by one of the quotes.
 */
export function pastGrantsProblems(g: PastGrants, quotes: string[]): { path: (string | number)[]; why: string }[] {
  const out: { path: (string | number)[]; why: string }[] = []
  const examples = g.examples ?? []
  if (quotes.length !== examples.length + 1) {
    out.push({ path: ['evidence', 'past_grants'], why: `the list's quote, then one quote per example: ${examples.length} examples need ${examples.length + 1} quotes, not ${quotes.length}` })
    return out
  }
  for (const [i, e] of examples.entries()) {
    const q = comparable(quotes[i + 1]!)
    if (!q.includes(comparable(e.name))) out.push({ path: ['past_grants', 'examples', i, 'name'], why: `its quote doesn't name ${e.name}` })
    if (e.country && !countryNames(e.country).some((n) => q.includes(comparable(n)))) {
      out.push({ path: ['past_grants', 'examples', i, 'country'], why: `its quote doesn't name ${e.country}; leave the country out` })
    }
  }
  const all = quotes.map(comparable).join(' ')
  for (const y of g.period?.match(/\b(19|20)\d\d\b/g) ?? []) {
    if (!all.includes(y)) out.push({ path: ['past_grants', 'period'], why: `no quote states ${y}` })
  }
  if (g.total !== undefined && !quotes.some((q) => numbersIn(q).includes(String(g.total)))) {
    out.push({ path: ['past_grants', 'total'], why: `no quote states ${g.total}` })
  }
  return out
}
