// Cloudflare Worker for relay.naturefunding.org: passes the site's PostHog requests to PostHog US, so ad
// blockers that drop third-party analytics hosts still let the cookieless visit counts through.
// It keeps nothing and logs nothing; the visitor's IP goes on only as X-Forwarded-For, which PostHog
// needs for its daily visitor hash and then discards (the project anonymizes IPs).
const API_HOST = 'us.i.posthog.com'
const ASSET_HOST = 'us-assets.i.posthog.com'
const ALLOWED_ORIGINS = new Set([`https://${API_HOST}`, `https://${ASSET_HOST}`])

// The path is set on a URL that already has the PostHog host; parsing it as a relative URL instead
// would let a path like //evil.example/ pick the host.
export function upstream(url: URL): URL {
  const assets = url.pathname.startsWith('/static/') || url.pathname.startsWith('/array/')
  const target = new URL(`https://${assets ? ASSET_HOST : API_HOST}/`)
  target.pathname = url.pathname
  target.search = url.search
  if (!ALLOWED_ORIGINS.has(target.origin)) throw new Error('off-site upstream')
  return target
}

export default {
  async fetch(request: Request): Promise<Response> {
    let target: URL
    try {
      target = upstream(new URL(request.url))
    } catch {
      return new Response('Bad request', { status: 400 })
    }
    const headers = new Headers(request.headers)
    headers.delete('cookie')
    const ip = request.headers.get('cf-connecting-ip')
    if (ip) headers.set('x-forwarded-for', ip)
    return fetch(target, {
      method: request.method,
      headers,
      body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
      redirect: 'manual',
    })
  },
}
