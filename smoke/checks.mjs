// Post-deploy checks for the failures that hit apps after launch: leaked secret files, keys in
// the client bundle, per-user pages in a shared cache, deep links that 404, missing HTTPS.
// Every check returns { id, status: 'pass' | 'warn' | 'fail' | 'skip', message } and never throws.
import { findSecrets } from './secrets.mjs'

const DEFAULT_TIMEOUT_MS = 10_000
const MAX_SCRIPTS_SCANNED = 20
const MAX_REDIRECTS = 5
const NOT_FOUND_PROBE = '/__smoke-check-not-found__'
const HTML_START = /^\s*<(!doctype|html)/i

const SECRET_FILES = [
  { path: '/.env', looksReal: (body) => /^[A-Za-z_][A-Za-z0-9_]*=/m.test(body) },
  { path: '/.env.local', looksReal: (body) => /^[A-Za-z_][A-Za-z0-9_]*=/m.test(body) },
  { path: '/.env.production', looksReal: (body) => /^[A-Za-z_][A-Za-z0-9_]*=/m.test(body) },
  { path: '/app.env', looksReal: (body) => /^[A-Za-z_][A-Za-z0-9_]*=/m.test(body) },
  { path: '/.git/config', looksReal: (body) => body.includes('[core]') },
]

const result = (id, status, message) => ({ id, status, message })

function createClient(baseUrl, fetchImpl, timeoutMs) {
  return async function get(pathOrUrl) {
    const response = await fetchImpl(new URL(pathOrUrl, baseUrl), {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': 'nextjs-vps-smoke' },
    })
    return { status: response.status, headers: response.headers, body: await response.text() }
  }
}

/** GET that follows redirects inside the same site (e.g. /pricing -> /pricing/), up to a limit. */
async function getFollowingSameSite(path, baseUrl, get) {
  const origin = new URL(baseUrl).origin
  let target = new URL(path, baseUrl)
  let response = await get(target)
  for (let hop = 0; hop < MAX_REDIRECTS; hop += 1) {
    const location = response.headers.get('location')
    if (response.status < 300 || response.status >= 400 || !location) break
    target = new URL(location, target)
    if (target.origin !== origin) break
    response = await get(target)
  }
  return response
}

const servedFromSharedCache = (headers) => {
  const xCache = headers.get('x-cache')
  return Boolean(xCache) && xCache.toUpperCase() !== 'BYPASS'
}

async function checkHttpsRedirect(baseUrl, get) {
  const id = 'https-redirect'
  const url = new URL(baseUrl)
  if (url.protocol !== 'https:') return result(id, 'skip', 'target is plain HTTP')
  const { status, headers } = await get(`http://${url.host}/`)
  const location = headers.get('location') ?? ''
  if (status >= 300 && status < 400 && location.startsWith('https://')) {
    return result(id, 'pass', `http:// redirects to ${location}`)
  }
  return result(id, 'fail', `http://${url.host}/ answered ${status} without redirecting to HTTPS`)
}

async function checkSecretFiles(get) {
  const id = 'secret-files'
  const exposed = []
  for (const file of SECRET_FILES) {
    const { status, body } = await get(file.path)
    if (status === 200 && !HTML_START.test(body) && file.looksReal(body)) exposed.push(file.path)
  }
  if (exposed.length > 0) return result(id, 'fail', `publicly readable: ${exposed.join(', ')}`)
  return result(id, 'pass', `${SECRET_FILES.map((f) => f.path).join(', ')} are not served`)
}

async function checkDeepLinks(deepLinks, baseUrl, get) {
  const id = 'deep-links'
  if (deepLinks.length === 0) return result(id, 'skip', 'no --deep paths given')
  const broken = []
  for (const path of deepLinks) {
    const { status } = await getFollowingSameSite(path, baseUrl, get)
    if (status !== 200) broken.push(`${path} (${status})`)
  }
  if (broken.length > 0) return result(id, 'fail', `direct load fails: ${broken.join(', ')}`)
  return result(id, 'pass', `${deepLinks.length} deep link(s) load directly`)
}

async function checkNotFound(baseUrl, get) {
  const id = 'not-found'
  const { status } = await getFollowingSameSite(NOT_FOUND_PROBE, baseUrl, get)
  if (status === 404) return result(id, 'pass', 'unknown URLs return 404')
  return result(id, 'warn', `an unknown URL returned ${status}, not 404 (search engines will index error pages)`)
}

async function checkPrivateNotCached(privatePaths, get) {
  const id = 'private-not-cached'
  if (privatePaths.length === 0) return result(id, 'skip', 'no --private paths given')
  const cached = []
  for (const path of privatePaths) {
    const { headers } = await get(path)
    const cacheControl = (headers.get('cache-control') ?? '').toLowerCase()
    if (servedFromSharedCache(headers)) cached.push(`${path} (X-Cache: ${headers.get('x-cache')})`)
    else if (/\bpublic\b|s-maxage/.test(cacheControl)) cached.push(`${path} (Cache-Control: ${cacheControl})`)
  }
  if (cached.length > 0) return result(id, 'fail', `per-user pages can be cached and shown to other users: ${cached.join(', ')}`)
  return result(id, 'pass', `${privatePaths.length} private path(s) bypass the shared cache`)
}

function checkCookieOnCachedPage(home) {
  const id = 'cookie-on-cached-page'
  if (servedFromSharedCache(home.headers) && home.headers.get('set-cookie')) {
    return result(id, 'fail', 'the home page is cached and sets a cookie: one visitor\'s cookie can be served to others')
  }
  return result(id, 'pass', 'no cookie is set on a cached page')
}

function sameOriginScripts(html, baseUrl) {
  const origin = new URL(baseUrl).origin
  const urls = [...html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)]
    .map((match) => new URL(match[1], baseUrl))
    .filter((url) => url.origin === origin)
    .map((url) => url.href)
  return [...new Set(urls)].slice(0, MAX_SCRIPTS_SCANNED)
}

async function checkClientSecrets(home, baseUrl, get) {
  const id = 'client-secrets'
  const describe = (where, secrets) => secrets.map((s) => `${s.kind} in ${where} (${s.preview})`)
  const findings = describe('the home page HTML', findSecrets(home.body))
  const scripts = sameOriginScripts(home.body, baseUrl)
  for (const scriptUrl of scripts) {
    const { body } = await get(scriptUrl)
    findings.push(...describe(new URL(scriptUrl).pathname, findSecrets(body)))
  }
  if (findings.length > 0) return result(id, 'fail', `secrets shipped to the browser: ${findings.join('; ')}`)
  return result(id, 'pass', `no secrets in the home page or the ${scripts.length} script(s) it loads`)
}

function checkSecurityHeaders(home, baseUrl) {
  const id = 'security-headers'
  const { headers } = home
  const missing = []
  if (new URL(baseUrl).protocol === 'https:' && !headers.get('strict-transport-security')) missing.push('strict-transport-security')
  if (!headers.get('x-content-type-options')) missing.push('x-content-type-options')
  const csp = headers.get('content-security-policy') ?? ''
  if (!headers.get('x-frame-options') && !csp.includes('frame-ancestors')) missing.push('x-frame-options or CSP frame-ancestors')
  if (missing.length > 0) return result(id, 'warn', `missing: ${missing.join(', ')}`)
  return result(id, 'pass', 'HSTS, nosniff and clickjacking protection are set')
}

/** Turns a thrown error (timeout, DNS, refused connection) into a failed check. */
async function guarded(id, run) {
  try {
    return await run()
  } catch (error) {
    return result(id, 'fail', `request failed: ${error.cause?.code ?? error.name}: ${error.message}`)
  }
}

export async function runSmoke({ baseUrl, deepLinks = [], privatePaths = [], fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const get = createClient(baseUrl, fetchImpl, timeoutMs)
  let home
  const reachable = await guarded('reachable', async () => {
    home = await get('/')
    if (home.status === 200) return result('reachable', 'pass', 'home page returns 200')
    const { status } = home
    home = undefined
    return result('reachable', 'fail', `home page returned ${status}, expected 200`)
  })
  if (!home) return [reachable]

  return [
    reachable,
    await guarded('https-redirect', () => checkHttpsRedirect(baseUrl, get)),
    await guarded('secret-files', () => checkSecretFiles(get)),
    await guarded('client-secrets', () => checkClientSecrets(home, baseUrl, get)),
    await guarded('deep-links', () => checkDeepLinks(deepLinks, baseUrl, get)),
    await guarded('not-found', () => checkNotFound(baseUrl, get)),
    await guarded('private-not-cached', () => checkPrivateNotCached(privatePaths, get)),
    checkCookieOnCachedPage(home),
    checkSecurityHeaders(home, baseUrl),
  ]
}

export function exitCodeFor(results) {
  return results.some((r) => r.status === 'fail') ? 1 : 0
}
