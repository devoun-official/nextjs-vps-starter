import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findSecrets } from '../smoke/secrets.mjs'

// Fake values are assembled at runtime so no secret-shaped literal lives in this repo.
const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url')
const jwt = (payload) => `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.${'s'.repeat(43)}`
const stripeLive = ['sk', 'live', 'A'.repeat(24)].join('_')

test('returns nothing for ordinary page text', () => {
  assert.deepEqual(findSecrets('<html><body>Hello, pricing starts at $10</body></html>'), [])
})

test('flags a Stripe live secret key', () => {
  const found = findSecrets(`const stripe = Stripe("${stripeLive}")`)
  assert.deepEqual(found.map((f) => f.kind), ['stripe-live-secret-key'])
})

test('flags a Supabase service_role JWT', () => {
  const found = findSecrets(`createClient(url, "${jwt({ role: 'service_role', iss: 'supabase' })}")`)
  assert.deepEqual(found.map((f) => f.kind), ['supabase-service-role-key'])
})

test('does not flag a Supabase anon JWT, which is meant to be public', () => {
  assert.deepEqual(findSecrets(`createClient(url, "${jwt({ role: 'anon', iss: 'supabase' })}")`), [])
})

test('ignores JWT-shaped text whose payload is not JSON', () => {
  assert.deepEqual(findSecrets(`eyJhbGciOiJIUzI1NiJ9.eyJ${'!'.repeat(0)}bm90LWpzb24.${'s'.repeat(43)}`), [])
})

test('flags a private key block', () => {
  const found = findSecrets(`-----BEGIN ${'PRIVATE'} KEY-----\nMIIE`)
  assert.deepEqual(found.map((f) => f.kind), ['private-key'])
})

test('flags an AWS access key id and a GitHub token', () => {
  const kinds = findSecrets(`a=${'AKIA' + 'B'.repeat(16)} b=${'ghp_' + 'c'.repeat(36)}`).map((f) => f.kind)
  assert.deepEqual(kinds.sort(), ['aws-access-key-id', 'github-token'])
})

test('never returns the secret itself, only a short redacted preview', () => {
  const [found] = findSecrets(stripeLive)
  assert.ok(!found.preview.includes(stripeLive))
  assert.match(found.preview, /^sk_live_.{0,4}…\(\d+ chars\)$/)
})

test('reports each distinct secret once even when repeated', () => {
  assert.equal(findSecrets(`${stripeLive} ${stripeLive}`).length, 1)
})
