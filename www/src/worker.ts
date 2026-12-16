// Cloudflare Worker for www.naturefunding.org: every request gets a 301 to the same path and query on
// https://naturefunding.org, the address the pages declare as canonical. It reads nothing else and logs nothing.
// The path is set on a URL that already has the apex host; parsing it as a relative URL instead
// would let a path like //evil.example/ pick the redirect target.
export function apex(url: URL): string {
  const target = new URL('https://naturefunding.org/')
  target.pathname = url.pathname
  target.search = url.search
  return target.toString()
}

export default {
  fetch(request: Request): Response {
    return Response.redirect(apex(new URL(request.url)), 301)
  },
}
