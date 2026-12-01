// The only way the checks reach the network. Every request stays on the site under test,
// never carries credentials, never follows redirects on its own, has a timeout, and reads at
// most `maxBytes` of the body so an endless or huge response cannot exhaust memory.

export const PAGE_BYTES = 5 * 1024 * 1024
export const PROBE_BYTES = 64 * 1024
const MAX_REDIRECTS = 5

export class OffSiteError extends Error {
  constructor() {
    super('refused: the path resolves to another site or contains credentials')
    this.name = 'OffSiteError'
  }
}

/** Resolves `pathOrUrl` against `baseUrl`, or throws OffSiteError if it leaves the site. */
export function sameSiteUrl(pathOrUrl, baseUrl) {
  const base = new URL(baseUrl)
  const url = new URL(pathOrUrl, base)
  if (url.origin !== base.origin || url.username || url.password) throw new OffSiteError()
  return url
}

async function readCapped(response, maxBytes) {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  while (size < maxBytes) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    size += value.byteLength
  }
  await reader.cancel().catch(() => {}) // stop the download; a failed cancel changes nothing here
  return Buffer.concat(chunks).subarray(0, maxBytes).toString('utf8')
}

export function createClient(baseUrl, fetchImpl, timeoutMs) {
  async function get(pathOrUrl, { maxBytes = PROBE_BYTES, allowHttp = false } = {}) {
    const url = allowHttp ? new URL(pathOrUrl) : sameSiteUrl(pathOrUrl, baseUrl)
    const response = await fetchImpl(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': 'nextjs-vps-smoke' },
    })
    return { status: response.status, headers: response.headers, body: await readCapped(response, maxBytes), url }
  }

  /** GET that follows redirects inside the same site (e.g. /pricing -> /pricing/). */
  async function getFollowing(path, options) {
    let response = await get(path, options)
    for (let hop = 0; hop < MAX_REDIRECTS; hop += 1) {
      const location = response.headers.get('location')
      if (response.status < 300 || response.status >= 400 || !location) break
      let next
      try {
        next = sameSiteUrl(new URL(location, response.url), baseUrl)
      } catch {
        break // an off-site or malformed redirect is reported by its status, never requested
      }
      response = await get(next, options)
    }
    return response
  }

  return { get, getFollowing }
}
