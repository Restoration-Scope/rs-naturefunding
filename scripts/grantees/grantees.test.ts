import { describe, expect, test } from 'bun:test'
import { factFrom, listLinks, type Answer } from './grantees'

const page = 'https://funder.example/grants/mangrove-fund'
const link = (href: string, text: string, context = '') => ({ href, text, context: context || text })

describe('listLinks', () => {
  test('keeps links named like a list of grantees on the funder’s site, best first', () => {
    const links = [
      link('/about', 'About us'),
      link('/our-grantees', 'Our grantees'),
      link('/news/2024-grants-awarded', 'Read more'),
      link('https://other.example/grantees', 'Grantees elsewhere'),
      link('/mangrove-fund/past-grants', 'Past grants', 'Mangrove Fund: past grants since 2019'),
      link('/files/grantees-2024.pdf', 'Grantees 2024 (PDF)'),
    ]
    expect(listLinks(links, page, ['https://www.funder.example/'], ['mangrove fund']).map((l) => l.url)).toEqual([
      'https://funder.example/mangrove-fund/past-grants',
      'https://funder.example/our-grantees',
      'https://funder.example/news/2024-grants-awarded',
    ])
  })

  test('reads other languages', () => {
    const links = [link('/proyectos-financiados', 'Proyectos financiados'), link('/geforderte-projekte', 'Geförderte Projekte'), link('/laureats', 'Lauréats 2025')]
    expect(listLinks(links, page, [page], [])).toHaveLength(3)
  })
})

describe('factFrom', () => {
  const text = 'Mangrove Fund grantees 2024. In 2024 we awarded 12 grants. Kwale Mangrove Trust, Kenya: 20 ha restored. Jane Doe, PhD student. Selva Viva, Peru: 40 ha reforested.'
  const answer = (over: Partial<Answer> = {}): Answer => ({
    is_list: true,
    for_programme: true,
    list_quote: 'In 2024 we awarded 12 grants.',
    period: '2024',
    total: 12,
    examples: [{ name: 'Kwale Mangrove Trust', country: 'KE', quote: 'Kwale Mangrove Trust, Kenya: 20 ha restored.' }],
    ...over,
  })
  const run = (a: Answer, only = false) => factFrom(a, text, page, '2026-12-01', ['mangrove fund'], only)

  test('writes a list that names the programme, with its quotes', () => {
    const f = run(answer())
    expect(f).toEqual({
      past_grants: { period: '2024', total: 12, examples: [{ name: 'Kwale Mangrove Trust', country: 'KE' }] },
      evidence: [
        { source_url: page, quote: 'In 2024 we awarded 12 grants.', checked_at: '2026-12-01', method: 'page' },
        { source_url: page, quote: 'Kwale Mangrove Trust, Kenya: 20 ha restored.', checked_at: '2026-12-01', method: 'page' },
      ],
    })
  })

  test('drops the funder listed as its own grantee, and an organisation named twice', () => {
    const twice = { name: 'Kwale Mangrove Trust', country: 'KE', quote: 'Kwale Mangrove Trust, Kenya: 20 ha restored.' }
    const self = { name: 'Blue Coast Fund, with partners', country: null, quote: 'In 2024 we awarded 12 grants.' }
    const f = factFrom(answer({ examples: [self, twice, twice] }), text, page, '2026-12-01', ['mangrove fund'], false, 'Blue Coast Fund')
    expect('past_grants' in f && f.past_grants.examples).toEqual([{ name: 'Kwale Mangrove Trust', country: 'KE' }])
  })

  test('a list for the funder at large is a lead; a page that doesn’t name the programme counts only for a funder’s one programme', () => {
    const reject = { reject: 'the list doesn’t name this programme: a lead, not a fact' }
    expect(run(answer({ for_programme: false }))).toEqual(reject)
    expect(run(answer({ for_programme: false }), true)).toEqual(reject)
    const other = (only: boolean) => factFrom(answer(), text, page, '2026-12-01', ['coral fund'], only)
    expect(other(false)).toEqual(reject)
    expect('past_grants' in other(true)).toBe(true)
  })

  test('drops what the page doesn’t state, item by item', () => {
    const f = run(
      answer({
        total: 15,
        period: '2023–2024',
        examples: [
          { name: 'Kwale Mangrove Trust', country: 'TZ', quote: 'Kwale Mangrove Trust, Kenya: 20 ha restored.' },
          { name: 'Invented Org', country: null, quote: 'Invented Org, Chile.' },
          { name: 'Selva Viva', country: 'PE', quote: 'Selva Viva, Peru: 40 ha reforested.' },
        ],
      }),
    )
    expect('past_grants' in f && f.past_grants).toEqual({ examples: [{ name: 'Kwale Mangrove Trust' }, { name: 'Selva Viva', country: 'PE' }] })
  })

  test('a list quote says these are grants, and an example quote is more than the name', () => {
    expect(run(answer({ list_quote: 'Mangrove Fund grantees 2024.' }))).not.toHaveProperty('reject')
    const t = 'Our partners. Kwale Mangrove Trust. In 2024 we awarded 12 grants.'
    expect(factFrom(answer({ list_quote: 'Our partners.' }), t, page, '2026-12-01', ['mangrove fund'], true)).toEqual({ reject: 'the list quote doesn’t say these were grants or grantees' })
    const bare = factFrom(answer({ examples: [{ name: 'Kwale Mangrove Trust', country: null, quote: 'Kwale Mangrove Trust.' }] }), t, page, '2026-12-01', ['mangrove fund'], true)
    expect('past_grants' in bare && bare.past_grants.examples).toBeUndefined()
  })

  test('a list needs an organisation or a count we can quote', () => {
    expect(run(answer({ total: null, examples: [] }))).toEqual({ reject: 'no organisation or count we can quote from the list' })
  })

  test('refuses a list quote that is not on the page, and a page that is not a list', () => {
    expect(run(answer({ list_quote: 'We funded 12 projects in 2024.' }))).toEqual({ reject: 'the list quote is not on the page' })
    expect(run(answer({ is_list: false }))).toEqual({ reject: 'not a list of past grants' })
  })
})

describe('tidy', () => {
  test('trims stray punctuation at the ends only', async () => {
    const { tidy } = await import('./grantees')
    expect(tidy(') Selva Viva, Peru: 40 ha. (')).toBe('Selva Viva, Peru: 40 ha.')
    expect(tidy('Hinthong foundation) Grassroots grant')).toBe('Hinthong foundation) Grassroots grant')
  })
})

describe('review cases', () => {
  test('a link to another site under the same country suffix, or a malformed link, is not the funder’s list', async () => {
    const { listLinks, sameSite } = await import('./grantees')
    expect(sameSite('https://foundation.co.uk/a', 'https://unrelated.co.uk/b')).toBe(false)
    expect(sameSite('https://www.foundation.co.uk/a', 'https://grants.foundation.co.uk/b')).toBe(true)
    const links = [link('https://unrelated.co.uk/past-grantees', 'Past grantees'), link('/old%/past-grantees', 'Past grantees'), link('/grant-application/past-grantees', 'Past grantees')]
    expect(listLinks(links, 'https://foundation.co.uk/fund', ['https://foundation.co.uk/'], []).map((l) => l.url)).toEqual(['https://foundation.co.uk/grant-application/past-grantees'])
  })

  test('countries, periods and counts match whole words in the right quote', async () => {
    const { pastGrantsProblems } = await import('../../src/data/past-grants')
    const list = 'In 2024 we awarded 12 grants worth $1.25 million.'
    const ex = 'Green Future Trust, Nigeria: 20 ha restored.'
    const why = (g: Parameters<typeof pastGrantsProblems>[0], q = [list, ex]) => pastGrantsProblems(g, q).map((p) => p.why)
    expect(why({ examples: [{ name: 'Green Future Trust', country: 'NE' }] })).toEqual(['its quote doesn\'t name NE; leave the country out'])
    expect(why({ examples: [{ name: 'Green Future Trust', country: 'NG' }] })).toEqual([])
    expect(why({ examples: [{ name: 'Gree' }] })).toEqual(['its quote doesn\'t name Gree'])
    expect(why({ total: 125 }, [list])).toEqual(['the list quote doesn\'t state 125'])
    expect(why({ total: 12, period: '2024' }, [list])).toEqual([])
    expect(why({ total: 20, examples: [{ name: 'Green Future Trust' }] })).toEqual(['the list quote doesn\'t state 20'])
    expect(why({ total: 12, period: '2024–99 winter round' }, [list])).toEqual(['no quote states "2024–99 winter round"'])
  })

  test('a list needs a grant word and an organisation or a count', async () => {
    const { pastGrantsProblems } = await import('../../src/data/past-grants')
    expect(pastGrantsProblems({}, ['Subscribe to our newsletter.']).map((p) => p.why)).toEqual([
      'the list quote doesn’t say these were grants or grantees',
      'name an organisation or the count the list states',
    ])
  })
})
