/**
 * Reads a response body with a hard byte limit, so a server can never make us hold more than that, however fast it
 * sends or however well its compression packs. The limit is checked while the body streams (and up front against a
 * declared Content-Length); past it the connection is cancelled and the bytes already read are dropped.
 */

/** Far above any call page, guidance PDF or form we read, far below what several overlapping reads can afford. */
export const MAX_BODY_BYTES = 8 * 1024 * 1024

export class BodyTooLarge extends Error {
  override name = 'BodyTooLarge'
  constructor(max: number) {
    super(`response larger than ${max / 1024 / 1024} MB`)
  }
}

/**
 * The body's bytes, at most `max` of them. Over the limit it throws BodyTooLarge, unless `truncate` is set: then it
 * returns the first `max` bytes (robots.txt, link checks), still never reading further.
 */
export async function readCapped(res: Response, max = MAX_BODY_BYTES, opts: { truncate?: boolean } = {}): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length'))
  if (!opts.truncate && Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => {})
    throw new BodyTooLarge(max)
  }
  if (!res.body) return new Uint8Array(0)
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (total + value.byteLength > max) {
      await reader.cancel().catch(() => {})
      if (!opts.truncate) throw new BodyTooLarge(max)
      chunks.push(value.subarray(0, max - total))
      total = max
      break
    }
    chunks.push(value)
    total += value.byteLength
  }
  const out = new Uint8Array(total)
  let at = 0
  for (const c of chunks) {
    out.set(c, at)
    at += c.byteLength
  }
  return out
}

export const readCappedText = async (res: Response, max = MAX_BODY_BYTES, opts: { truncate?: boolean } = {}) =>
  new TextDecoder().decode(await readCapped(res, max, opts))
