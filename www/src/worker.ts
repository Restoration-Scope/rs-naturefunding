// Cloudflare Worker for www.naturefunding.org: every request gets a 301 to the same path and query on
// https://naturefunding.org, the address the pages declare as canonical. It reads nothing else and logs nothing.
// The path is set on a URL that already has its host, so `//example.com/` can't redirect off the site.
export function apex(url: URL): string {
  const to = new URL('https://naturefunding.org')
  to.pathname = url.pathname
  to.search = url.search
  return to.toString()
}

export default {
  fetch(request: Request): Response {
    return Response.redirect(apex(new URL(request.url)), 301)
  },
}
