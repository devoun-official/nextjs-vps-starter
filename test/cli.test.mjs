import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseArgs, main } from '../smoke/cli.mjs'
import { startSite } from './site.mjs'

function capture() {
  const lines = []
  return { write: (text) => lines.push(text), text: () => lines.join('') }
}

test('parses the URL, deep links and private paths', () => {
  const options = parseArgs(['https://www.example.com/', '--deep', '/pricing,/blog/a', '--private', '/dashboard', '--timeout', '3000'])
  assert.deepEqual(options, {
    baseUrl: 'https://www.example.com',
    deepLinks: ['/pricing', '/blog/a'],
    privatePaths: ['/dashboard'],
    timeoutMs: 3000,
  })
})

test('rejects a missing URL, a non-http URL, a relative path and an unknown flag', () => {
  assert.throws(() => parseArgs([]), /URL/)
  assert.throws(() => parseArgs(['ftp://example.com']), /http/)
  assert.throws(() => parseArgs(['https://example.com', '--deep', 'pricing']), /start with \//)
  assert.throws(() => parseArgs(['https://example.com', '--nope']), /Unknown option/)
  assert.throws(() => parseArgs(['https://example.com', '--timeout', 'soon']), /timeout/)
  assert.throws(() => parseArgs(['https://example.com', '--deep']), /needs a value/)
})

test('prints one line per check and exits 0 on a healthy site', async () => {
  const site = await startSite()
  const out = capture()
  try {
    const code = await main([site.url, '--deep', '/pricing', '--private', '/dashboard'], out)
    assert.equal(code, 0)
    assert.match(out.text(), /PASS\s+reachable/)
    assert.match(out.text(), /0 failed/)
  } finally {
    await site.close()
  }
})

test('exits 1 and names the failing check when the site leaks /.env', async () => {
  const site = await startSite({ '/.env': { status: 200, headers: {}, body: 'STRIPE_SECRET=abc\n' } })
  const out = capture()
  try {
    const code = await main([site.url], out)
    assert.equal(code, 1)
    assert.match(out.text(), /FAIL\s+secret-files/)
  } finally {
    await site.close()
  }
})

test('exits 2 with usage on bad arguments', async () => {
  const out = capture()
  assert.equal(await main([], out), 2)
  assert.match(out.text(), /Usage:/)
})

test('prints usage and exits 0 for --help', async () => {
  const out = capture()
  assert.equal(await main(['--help'], out), 0)
  assert.match(out.text(), /Usage:/)
})
