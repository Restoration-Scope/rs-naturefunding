import { expect, test } from 'bun:test'
import worker, { upstream } from './worker'

// Origins the relay is allowed to contact. A fix may refuse, rewrite, or throw;
// the outbound origin has to be one of these, and an off-site body must not come back.
const ALLOWED_ORIGINS = new Set(['https://us.i.posthog.com', 'https://us-assets.i.posthog.com'])

const OFFSITE_BODY = 'offsite-body'

// Paths that the URL parser turns into a scheme-relative URL when joined onto the PostHog base.
const RETARGETING_URLS = [
  'https://relay.naturefunding.org//evil.example/collect',
  'https://relay.naturefunding.org//evil.example/collect?x=1',
  'https://relay.naturefunding.org//evil.example',
  'https://relay.naturefunding.org//evil.example:8443/collect',
  'https://relay.naturefunding.org//u@evil.example/collect',
  'https://relay.naturefunding.org//us.i.posthog.com.evil.example/collect',
  'https://relay.naturefunding.org///evil.example/collect',
  'https://relay.naturefunding.org/\\evil.example/collect',
  'https://relay.naturefunding.org/\\/evil.example/collect',
  'https://relay.naturefunding.org/static/..//evil.example/x',
  'https://relay.naturefunding.org/array/..//evil.example/y',
]

function outboundUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

test('events and flags go to the API host, path and query kept', () => {
  expect(upstream(new URL('https://relay.naturefunding.org/e/?ip=0&ver=1')).toString()).toBe('https://us.i.posthog.com/e/?ip=0&ver=1')
  expect(upstream(new URL('https://relay.naturefunding.org/flags/?v=2')).host).toBe('us.i.posthog.com')
})

test('scripts and remote config come from the assets host', () => {
  expect(upstream(new URL('https://relay.naturefunding.org/static/array.js')).host).toBe('us-assets.i.posthog.com')
  expect(upstream(new URL('https://relay.naturefunding.org/array/phc_x/config.js')).host).toBe('us-assets.i.posthog.com')
})

test('upstream stays on a PostHog origin for scheme-relative paths', () => {
  for (const input of RETARGETING_URLS) {
    let target: URL | undefined
    try {
      target = upstream(new URL(input))
    } catch {
      continue
    }
    expect(ALLOWED_ORIGINS.has(target.origin), `${input} -> ${target.href}`).toBe(true)
  }
})

test('the relay does not fetch or return an off-site host', async () => {
  const seen: string[] = []
  const original = globalThis.fetch
  globalThis.fetch = async (input: RequestInfo | URL) => {
    const url = outboundUrl(input)
    seen.push(url)
    const allowed = ALLOWED_ORIGINS.has(new URL(url).origin)
    return new Response(allowed ? 'onsite' : OFFSITE_BODY, {
      status: 200,
      headers: { 'content-type': allowed ? 'text/plain' : 'text/html' },
    })
  }

  try {
    for (const input of RETARGETING_URLS) {
      for (const method of ['GET', 'POST'] as const) {
        seen.length = 0
        let response: Response | undefined
        try {
          response = await worker.fetch(
            new Request(input, {
              method,
              headers: { cookie: 'ignored=1', 'x-custom': 'kept', 'cf-connecting-ip': '203.0.113.5' },
              body: method === 'GET' ? undefined : 'payload',
            }),
          )
        } catch {
          response = undefined
        }
        for (const url of seen) {
          expect(ALLOWED_ORIGINS.has(new URL(url).origin), `${method} ${input} fetched ${url}`).toBe(true)
        }
        if (response) expect(await response.text()).not.toBe(OFFSITE_BODY)
      }
    }
  } finally {
    globalThis.fetch = original
  }
})
