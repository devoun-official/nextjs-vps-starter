import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runSmoke, exitCodeFor } from '../smoke/checks.mjs'
import { startSite } from './site.mjs'

const statusOf = (results, id) => results.find((r) => r.id === id)?.status

async function smoke(overrides, options = {}) {
  const site = await startSite(overrides)
  try {
    return await runSmoke({ baseUrl: site.url, deepLinks: ['/pricing'], privatePaths: ['/dashboard'], ...options })
  } finally {
    await site.close()
  }
}

test('a healthy site passes every check and exits 0', async () => {
  const results = await smoke({})
  const notOk = results.filter((r) => r.status === 'fail' || r.status === 'warn')
  assert.deepEqual(notOk, [])
  assert.equal(exitCodeFor(results), 0)
})

test('fails when the home page does not return 200', async () => {
  const results = await smoke({ '/': { status: 500, headers: {}, body: 'boom' } })
  assert.equal(statusOf(results, 'reachable'), 'fail')
  assert.equal(exitCodeFor(results), 1)
})

test('fails when /.env is served', async () => {
  const results = await smoke({ '/.env': { status: 200, headers: { 'content-type': 'text/plain' }, body: 'DATABASE_URL=postgres://x\n' } })
  assert.equal(statusOf(results, 'secret-files'), 'fail')
})

test('fails when /.git/config is served', async () => {
  const results = await smoke({ '/.git/config': { status: 200, headers: {}, body: '[core]\n\trepositoryformatversion = 0\n' } })
  assert.equal(statusOf(results, 'secret-files'), 'fail')
})

test('does not fail when /.env returns the app HTML shell (SPA fallback)', async () => {
  const results = await smoke({ '/.env': { status: 200, headers: { 'content-type': 'text/html' }, body: '<!doctype html><html></html>' } })
  assert.equal(statusOf(results, 'secret-files'), 'pass')
})

test('fails when a deep link returns 404 on a direct load', async () => {
  const results = await smoke({}, { deepLinks: ['/pricing', '/missing-route'] })
  const check = results.find((r) => r.id === 'deep-links')
  assert.equal(check.status, 'fail')
  assert.match(check.message, /\/missing-route/)
})

test('skips deep links and private paths when none are given', async () => {
  const results = await smoke({}, { deepLinks: [], privatePaths: [] })
  assert.equal(statusOf(results, 'deep-links'), 'skip')
  assert.equal(statusOf(results, 'private-not-cached'), 'skip')
  assert.equal(exitCodeFor(results), 0)
})

test('warns when an unknown URL returns 200 instead of 404', async () => {
  const results = await smoke({ '/__smoke-check-not-found__': { status: 200, headers: {}, body: '<html>home</html>' } })
  assert.equal(statusOf(results, 'not-found'), 'warn')
  assert.equal(exitCodeFor(results), 0)
})

test('fails when a private path is served through the shared page cache', async () => {
  const results = await smoke({ '/dashboard': { status: 200, headers: { 'x-cache': 'HIT' }, body: '<html>someone else</html>' } })
  assert.equal(statusOf(results, 'private-not-cached'), 'fail')
})

test('fails when a private path is marked publicly cacheable', async () => {
  const results = await smoke({ '/dashboard': { status: 200, headers: { 'cache-control': 'public, s-maxage=600' }, body: '' } })
  assert.equal(statusOf(results, 'private-not-cached'), 'fail')
})

test('passes a private path that redirects to login without following it', async () => {
  const results = await smoke({ '/dashboard': { status: 307, headers: { location: '/login' } } })
  assert.equal(statusOf(results, 'private-not-cached'), 'pass')
})

test('fails when a cached page sets a cookie', async () => {
  const results = await smoke({ '/': { status: 200, headers: { 'x-cache': 'HIT', 'set-cookie': 'session=abc', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY' }, body: '<html></html>' } })
  assert.equal(statusOf(results, 'cookie-on-cached-page'), 'fail')
})

test('fails when a script the page loads contains a secret, without printing it', async () => {
  const secret = ['sk', 'live', 'Z'.repeat(24)].join('_')
  const results = await smoke({ '/_next/static/app.js': { status: 200, headers: {}, body: `fetch("/pay",{headers:{Authorization:"Bearer ${secret}"}})` } })
  const check = results.find((r) => r.id === 'client-secrets')
  assert.equal(check.status, 'fail')
  assert.match(check.message, /app\.js/)
  assert.ok(!check.message.includes(secret))
})

test('warns, but exits 0, when security headers are missing', async () => {
  const results = await smoke({ '/': { status: 200, headers: { 'content-type': 'text/html' }, body: '<html></html>' } })
  const check = results.find((r) => r.id === 'security-headers')
  assert.equal(check.status, 'warn')
  assert.match(check.message, /x-content-type-options/)
  assert.equal(exitCodeFor(results), 0)
})

test('accepts CSP frame-ancestors in place of X-Frame-Options', async () => {
  const results = await smoke({ '/': { status: 200, headers: { 'x-content-type-options': 'nosniff', 'content-security-policy': "frame-ancestors 'self'" }, body: '<html></html>' } })
  assert.equal(statusOf(results, 'security-headers'), 'pass')
})

test('reports a check as failed, not a crash, when a request errors', async () => {
  const results = await runSmoke({ baseUrl: 'http://127.0.0.1:9', deepLinks: [], privatePaths: [], timeoutMs: 500 })
  assert.equal(statusOf(results, 'reachable'), 'fail')
  assert.equal(exitCodeFor(results), 1)
})

// HTTPS behavior is exercised with a stub fetch: a local test server has no certificate.
function httpsFetchStub({ redirectTo, hsts }) {
  return async (url, init) => {
    const target = new URL(url)
    if (target.protocol === 'http:') {
      return new Response(null, { status: redirectTo ? 301 : 200, headers: redirectTo ? { location: redirectTo } : {} })
    }
    if (target.pathname === '/') {
      const headers = { 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY' }
      if (hsts) headers['strict-transport-security'] = 'max-age=31536000'
      return new Response('<html></html>', { status: 200, headers })
    }
    return new Response('nf', { status: 404 })
  }
}

test('passes when plain HTTP redirects to HTTPS and HSTS is set', async () => {
  const results = await runSmoke({ baseUrl: 'https://www.example.com', fetchImpl: httpsFetchStub({ redirectTo: 'https://www.example.com/', hsts: true }) })
  assert.equal(statusOf(results, 'https-redirect'), 'pass')
  assert.equal(statusOf(results, 'security-headers'), 'pass')
})

test('fails when plain HTTP is served without a redirect to HTTPS', async () => {
  const results = await runSmoke({ baseUrl: 'https://www.example.com', fetchImpl: httpsFetchStub({ redirectTo: null, hsts: true }) })
  assert.equal(statusOf(results, 'https-redirect'), 'fail')
})

test('warns when an HTTPS site sends no HSTS header', async () => {
  const results = await runSmoke({ baseUrl: 'https://www.example.com', fetchImpl: httpsFetchStub({ redirectTo: 'https://www.example.com/', hsts: false }) })
  const check = results.find((r) => r.id === 'security-headers')
  assert.equal(check.status, 'warn')
  assert.match(check.message, /strict-transport-security/)
})

test('skips the HTTPS redirect check for a plain HTTP target', async () => {
  const results = await smoke({})
  assert.equal(statusOf(results, 'https-redirect'), 'skip')
})

// Found against a real site: with `trailingSlash: true`, Next.js answers /pricing with a 308
// to /pricing/. A redirect inside the same site is a working page, not a failure.
test('follows a same-site trailing-slash redirect on a deep link', async () => {
  const results = await smoke({
    '/pricing': { status: 308, headers: { location: '/pricing/' } },
    '/pricing/': { status: 200, headers: {}, body: '<html>pricing</html>' },
  })
  assert.equal(statusOf(results, 'deep-links'), 'pass')
})

test('follows a trailing-slash redirect before judging the 404 page', async () => {
  const results = await smoke({ '/__smoke-check-not-found__': { status: 308, headers: { location: '/__smoke-check-not-found__/' } } })
  assert.equal(statusOf(results, 'not-found'), 'pass')
})

test('fails a deep link that redirects in a loop instead of hanging', async () => {
  const results = await smoke({ '/pricing': { status: 308, headers: { location: '/pricing' } } })
  const check = results.find((r) => r.id === 'deep-links')
  assert.equal(check.status, 'fail')
  assert.match(check.message, /\/pricing \(308\)/)
})

test('does not follow a deep link that redirects to another site', async () => {
  const results = await smoke({ '/pricing': { status: 302, headers: { location: 'https://elsewhere.example/pricing' } } })
  assert.equal(statusOf(results, 'deep-links'), 'fail')
})
