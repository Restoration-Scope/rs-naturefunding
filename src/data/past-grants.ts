import { comparable } from './text'

type PastGrants = {
  period?: string
  total?: number
  examples?: { name: string; country?: string }[]
}

/** Words that say a list is of grants made: the list's quote must use one. */
export const FUNDED_WORDS = /(grant|award|fund|recipient|successful applicants|beneficiar|f(ö|oe)rder|financ|subvenc|ayuda|laur[ée]at|ganador|apoiad|sostenut|toegekend|bidrag|助成)/i

/** The languages funders' lists come in most: a country counts as named when its quote uses any of these names. */
const LANGS = ['en', 'es', 'fr', 'de', 'pt', 'it', 'nl']
const countryNames = (code: string) =>
  LANGS.map((l) => new Intl.DisplayNames([l], { type: 'region' }).of(code)).filter((n): n is string => !!n && n !== code)

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** `words` stands on its own in `text`: "Niger" is not in "Nigeria". Both already comparable. */
const hasWords = (text: string, words: string) => new RegExp(`(^|[^\\p{L}\\p{N}])${escape(words)}($|[^\\p{L}\\p{N}])`, 'u').test(text)

/** Every whole number a quote states: "1,250", "1 250" and "98.250" are 1250 and 98250; "$1.25 million" is 1 and 25. */
const numbersIn = (quote: string) =>
  (quote.match(/\d{1,3}(?:[.,   ]\d{3})+(?!\d)|\d+/g) ?? []).map((n) => n.replace(/[.,   ]/g, ''))

/**
 * Why a programme's past grants don't match their quotes, or nothing: the list's quote comes first and says these
 * are grants (and states the count, if one is given), then one quote per example names the organisation (and its
 * country, when given); a quote states the period as written. A list needs an organisation or a count.
 */
export function pastGrantsProblems(g: PastGrants, quotes: string[]): { path: (string | number)[]; why: string }[] {
  const out: { path: (string | number)[]; why: string }[] = []
  const examples = g.examples ?? []
  if (quotes.length !== examples.length + 1) {
    out.push({ path: ['evidence', 'past_grants'], why: `the list's quote, then one quote per example: ${examples.length} examples need ${examples.length + 1} quotes, not ${quotes.length}` })
    return out
  }
  if (!FUNDED_WORDS.test(quotes[0]!)) out.push({ path: ['evidence', 'past_grants', 0], why: 'the list quote doesn’t say these were grants or grantees' })
  if (!examples.length && g.total === undefined) out.push({ path: ['past_grants'], why: 'name an organisation or the count the list states' })
  for (const [i, e] of examples.entries()) {
    const q = comparable(quotes[i + 1]!)
    if (!hasWords(q, comparable(e.name))) out.push({ path: ['past_grants', 'examples', i, 'name'], why: `its quote doesn't name ${e.name}` })
    if (e.country && !countryNames(e.country).some((n) => hasWords(q, comparable(n)))) {
      out.push({ path: ['past_grants', 'examples', i, 'country'], why: `its quote doesn't name ${e.country}; leave the country out` })
    }
  }
  if (g.period && !quotes.some((q) => hasWords(comparable(q), comparable(g.period!)))) {
    out.push({ path: ['past_grants', 'period'], why: `no quote states "${g.period}"` })
  }
  if (g.total !== undefined && !numbersIn(quotes[0]!).includes(String(g.total))) {
    out.push({ path: ['past_grants', 'total'], why: `the list quote doesn't state ${g.total}` })
  }
  return out
}
