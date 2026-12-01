// Regression tests from the security review: off-site requests, hostile bodies, oversized
// responses, credentials in URLs and log hygiene.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runSmoke } from '../smoke/checks.mjs'
import { findSecrets } from '../smoke/secrets.mjs'
import { parseArgs } from '../smoke/cli.mjs'

const BASE = 'https://www.example.com'
const HEADERS = { 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'strict-transport-security': 'max-age=1' }

/** Stub fetch that records every URL and serves `routes` (pathname -> Response factory) on BASE. */
function recordingFetch(routes = {}) {
  const requested = []
  const fetchImpl = async (url) => {
    const target = new URL(url)
    requested.push(target.href)
    if (target.protocol === 'http:') return new Response(null, { status: 301, headers: { location: `${BASE}/` } })
    const route = routes[target.pathname]
    if (route) return route()
    if (target.pathname === '/') return new Response('<html></html>', { status: 200, headers: HEADERS })
    return new Response('nf', { status: 404 })
  }
  return { fetchImpl, requested }
}

const statusOf = (results, id) => results.find((r) => r.id === id)
const offSite = (requested) => requested.filter((href) => new URL(href).hostname !== 'www.example.com')

test('parseArgs rejects paths that resolve to another host', () => {
  for (const bad of ['//evil.example', '/\\evil.example', '/\t/evil.example', '/a\nb']) {
    assert.throws(() => parseArgs([BASE, '--deep', bad]), /same site|not allowed/, JSON.stringify(bad))
    assert.throws(() => parseArgs([BASE, '--private', bad]), /same site|not allowed/, JSON.stringify(bad))
  }
})

test('runSmoke never requests another host, even for an off-site deep or private path', async () => {
  const { fetchImpl, requested } = recordingFetch()
  const results = await runSmoke({ baseUrl: BASE, deepLinks: ['//evil.example/x'], privatePaths: ['/\\evil.example'], fetchImpl })
  assert.deepEqual(offSite(requested), [])
  assert.equal(statusOf(results, 'deep-links').status, 'fail')
  assert.equal(statusOf(results, 'private-not-cached').status, 'fail')
})

test('a hostile home page cannot stall the secret and script scanners', async () => {
  const hostile = `<html>${'-eyJ'.repeat(200_000)}${'<script '.repeat(100_000)}</html>`
  const { fetchImpl } = recordingFetch({ '/': () => new Response(hostile, { status: 200, headers: HEADERS }) })
  const started = performance.now()
  await runSmoke({ baseUrl: BASE, fetchImpl })
  assert.ok(performance.now() - started < 3000, `took ${Math.round(performance.now() - started)} ms`)
})

test('stops reading a response body after a size limit', async () => {
  let bytesPulled = 0
  const chunk = new Uint8Array(1024 * 1024).fill(97)
  const endless = () => new Response(new ReadableStream({
    pull(controller) {
      bytesPulled += chunk.length
      controller.enqueue(chunk)
    },
  }), { status: 200, headers: HEADERS })
  const { fetchImpl } = recordingFetch({ '/': endless })
  const results = await runSmoke({ baseUrl: BASE, fetchImpl })
  assert.equal(statusOf(results, 'reachable').status, 'pass')
  assert.ok(bytesPulled <= 8 * 1024 * 1024, `pulled ${bytesPulled} bytes`)
})

test('skips a script URL with credentials, never prints them, and still scans the other scripts', async () => {
  const secret = ['sk', 'live', 'Q'.repeat(24)].join('_')
  const home = '<html><script src="https://user:hunter2@www.example.com/a.js"></script><script src="http://[bad"></script><script src="/b.js"></script></html>'
  const { fetchImpl } = recordingFetch({
    '/': () => new Response(home, { status: 200, headers: HEADERS }),
    '/b.js': () => new Response(`k="${secret}"`, { status: 200 }),
  })
  const results = await runSmoke({ baseUrl: BASE, fetchImpl })
  const check = statusOf(results, 'client-secrets')
  assert.equal(check.status, 'fail')
  assert.match(check.message, /b\.js/)
  assert.ok(!JSON.stringify(results).includes('hunter2'))
})

test('a secret preview shows the key type and length but no secret characters', () => {
  const cases = [
    ['sk', 'live', 'A1b2C3d4E5f6G7h8I9j0K1l2'].join('_'),
    'AKIA' + 'Z9Y8X7W6V5U4T3S2',
    'ghp_' + 'q'.repeat(30) + 'XYZ123',
  ]
  for (const value of cases) {
    const [found] = findSecrets(value)
    const body = value.replace(/^(sk_live_|AKIA|ghp_)/, '')
    assert.ok(!found.preview.includes(body.slice(0, 3)), `${found.kind}: ${found.preview}`)
    assert.match(found.preview, /\(\d+ chars\)$/)
  }
})

test('https-redirect fails when http:// redirects to a different host, and prints only the host', async () => {
  const fetchImpl = async (url) => {
    const target = new URL(url)
    if (target.protocol === 'http:') return new Response(null, { status: 301, headers: { location: 'https://evil.example/?token=abc123' } })
    if (target.pathname === '/') return new Response('<html></html>', { status: 200, headers: HEADERS })
    return new Response('nf', { status: 404 })
  }
  const results = await runSmoke({ baseUrl: BASE, fetchImpl })
  const check = statusOf(results, 'https-redirect')
  assert.equal(check.status, 'fail')
  assert.ok(!check.message.includes('abc123'), check.message)
})

test('rejects a timeout above two minutes', () => {
  assert.throws(() => parseArgs([BASE, '--timeout', String(2 ** 31)]), /timeout/)
})

test('a request error is reported without echoing URLs from the error message', async () => {
  const fetchImpl = async () => {
    throw new TypeError('Request cannot be constructed from a URL that includes credentials: https://u:pw@www.example.com/')
  }
  const results = await runSmoke({ baseUrl: BASE, fetchImpl })
  assert.equal(results[0].status, 'fail')
  assert.ok(!JSON.stringify(results).includes('pw@'), JSON.stringify(results))
})
