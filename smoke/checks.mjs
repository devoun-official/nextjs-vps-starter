// Post-deploy checks for the failures that hit apps after launch: leaked secret files, keys in
// the client bundle, per-user pages in a shared cache, deep links that 404, missing HTTPS.
// Every check returns { id, status: 'pass' | 'warn' | 'fail' | 'skip', message } and never throws.
import { findSecrets } from './secrets.mjs'
import { createClient, sameSiteUrl, PAGE_BYTES } from './http.mjs'

const DEFAULT_TIMEOUT_MS = 10_000
const MAX_SCRIPTS_SCANNED = 20
const NOT_FOUND_PROBE = '/__smoke-check-not-found__'
const HTML_START = /^\s*<(!doctype|html)/i
const ENV_LINE = /^[A-Za-z_][A-Za-z0-9_]{0,100}=/m
const SCRIPT_SRC = /<script\b[^>]{0,2000}?\bsrc=["']([^"'<>]{1,2000})["']/gi

const SECRET_FILES = [
  { path: '/.env', looksReal: (body) => ENV_LINE.test(body) },
  { path: '/.env.local', looksReal: (body) => ENV_LINE.test(body) },
  { path: '/.env.production', looksReal: (body) => ENV_LINE.test(body) },
  { path: '/app.env', looksReal: (body) => ENV_LINE.test(body) },
  { path: '/.git/config', looksReal: (body) => body.includes('[core]') },
]

const result = (id, status, message) => ({ id, status, message })

/** Header values come from the remote site: keep them short and free of control characters. */
const clean = (value) => String(value ?? '').replace(/[\x00-\x1f\x7f]/g, '').slice(0, 80)

const servedFromSharedCache = (headers) => {
  const xCache = headers.get('x-cache')
  return Boolean(xCache) && xCache.toUpperCase() !== 'BYPASS'
}

function redirectsToHttpsOnSameHost(location, hostname) {
  try {
    const target = new URL(location)
    return target.protocol === 'https:' && target.hostname === hostname
  } catch {
    return false
  }
}

async function checkHttpsRedirect(baseUrl, client) {
  const id = 'https-redirect'
  const url = new URL(baseUrl)
  if (url.protocol !== 'https:') return result(id, 'skip', 'target is plain HTTP')
  if (url.port) return result(id, 'skip', 'target uses a non-default port')
  const { status, headers } = await client.get(`http://${url.hostname}/`, { allowHttp: true })
  const location = headers.get('location') ?? ''
  if (status >= 300 && status < 400 && redirectsToHttpsOnSameHost(location, url.hostname)) {
    return result(id, 'pass', `http:// redirects to https://${url.hostname}`)
  }
  return result(id, 'fail', `http://${url.hostname}/ answered ${status} without redirecting to https://${url.hostname}`)
}

async function checkSecretFiles(client) {
  const id = 'secret-files'
  const exposed = []
  for (const file of SECRET_FILES) {
    const { status, body } = await client.get(file.path)
    if (status === 200 && !HTML_START.test(body) && file.looksReal(body)) exposed.push(file.path)
  }
  if (exposed.length > 0) return result(id, 'fail', `publicly readable: ${exposed.join(', ')}`)
  return result(id, 'pass', `${SECRET_FILES.map((f) => f.path).join(', ')} are not served`)
}

async function checkDeepLinks(deepLinks, client) {
  const id = 'deep-links'
  if (deepLinks.length === 0) return result(id, 'skip', 'no --deep paths given')
  const broken = []
  for (const path of deepLinks) {
    try {
      const { status } = await client.getFollowing(path)
      if (status !== 200) broken.push(`${path} (${status})`)
    } catch (error) {
      broken.push(`${clean(path)} (${describeError(error)})`)
    }
  }
  if (broken.length > 0) return result(id, 'fail', `direct load fails: ${broken.join(', ')}`)
  return result(id, 'pass', `${deepLinks.length} deep link(s) load directly`)
}

async function checkNotFound(client) {
  const id = 'not-found'
  const { status } = await client.getFollowing(NOT_FOUND_PROBE)
  if (status === 404) return result(id, 'pass', 'unknown URLs return 404')
  return result(id, 'warn', `an unknown URL returned ${status}, not 404 (search engines will index error pages)`)
}

async function checkPrivateNotCached(privatePaths, client) {
  const id = 'private-not-cached'
  if (privatePaths.length === 0) return result(id, 'skip', 'no --private paths given')
  const problems = []
  for (const path of privatePaths) {
    try {
      const { headers } = await client.get(path)
      const cacheControl = (headers.get('cache-control') ?? '').toLowerCase()
      if (servedFromSharedCache(headers)) problems.push(`${path} (X-Cache: ${clean(headers.get('x-cache'))})`)
      else if (/\bpublic\b|s-maxage/.test(cacheControl)) problems.push(`${path} (Cache-Control: ${clean(cacheControl)})`)
    } catch (error) {
      problems.push(`${clean(path)} (${describeError(error)})`)
    }
  }
  if (problems.length > 0) return result(id, 'fail', `per-user pages can be cached and shown to other users: ${problems.join(', ')}`)
  return result(id, 'pass', `${privatePaths.length} private path(s) bypass the shared cache`)
}

function checkCookieOnCachedPage(home) {
  const id = 'cookie-on-cached-page'
  if (servedFromSharedCache(home.headers) && home.headers.get('set-cookie')) {
    return result(id, 'fail', 'the home page is cached and sets a cookie: one visitor\'s cookie can be served to others')
  }
  return result(id, 'pass', 'no cookie is set on a cached page')
}

/** Same-site script URLs on the page. Malformed, off-site and credentialed URLs are skipped. */
function sameSiteScripts(html, baseUrl) {
  const urls = new Set()
  for (const match of html.matchAll(SCRIPT_SRC)) {
    try {
      urls.add(sameSiteUrl(match[1], baseUrl).href)
    } catch {
      // not a script on this site: nothing to scan
    }
    if (urls.size >= MAX_SCRIPTS_SCANNED) break
  }
  return [...urls]
}

async function checkClientSecrets(home, baseUrl, client) {
  const id = 'client-secrets'
  const describe = (where, secrets) => secrets.map((s) => `${s.kind} in ${where} (${s.preview})`)
  const findings = describe('the home page HTML', findSecrets(home.body))
  const scripts = sameSiteScripts(home.body, baseUrl)
  for (const scriptUrl of scripts) {
    const { body } = await client.get(scriptUrl, { maxBytes: PAGE_BYTES })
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

/** A short reason for a failed request. Never the raw message, which can contain URLs. */
function describeError(error) {
  if (error?.name === 'OffSiteError') return error.message
  return clean(error?.cause?.code ?? error?.name ?? 'unknown error')
}

/** Turns a thrown error (timeout, DNS, refused connection) into a failed check. */
async function guarded(id, run) {
  try {
    return await run()
  } catch (error) {
    return result(id, 'fail', `request failed: ${describeError(error)}`)
  }
}

export async function runSmoke({ baseUrl, deepLinks = [], privatePaths = [], fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const client = createClient(baseUrl, fetchImpl, timeoutMs)
  let home
  const reachable = await guarded('reachable', async () => {
    const response = await client.get('/', { maxBytes: PAGE_BYTES })
    if (response.status !== 200) return result('reachable', 'fail', `home page returned ${response.status}, expected 200`)
    home = response
    return result('reachable', 'pass', 'home page returns 200')
  })
  if (!home) return [reachable]

  return [
    reachable,
    await guarded('https-redirect', () => checkHttpsRedirect(baseUrl, client)),
    await guarded('secret-files', () => checkSecretFiles(client)),
    await guarded('client-secrets', () => checkClientSecrets(home, baseUrl, client)),
    await guarded('deep-links', () => checkDeepLinks(deepLinks, client)),
    await guarded('not-found', () => checkNotFound(client)),
    await guarded('private-not-cached', () => checkPrivateNotCached(privatePaths, client)),
    await guarded('cookie-on-cached-page', async () => checkCookieOnCachedPage(home)),
    await guarded('security-headers', async () => checkSecurityHeaders(home, baseUrl)),
  ]
}

export function exitCodeFor(results) {
  return results.some((r) => r.status === 'fail') ? 1 : 0
}
