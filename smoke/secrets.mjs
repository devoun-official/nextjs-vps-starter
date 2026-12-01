// Finds secret-shaped strings in text a browser can download (HTML and client scripts).
// Results carry the key type's public prefix and the length only, never secret characters.
// Every pattern is bounded so hostile input cannot cause slow (quadratic) matching.

const PATTERNS = [
  { kind: 'stripe-live-secret-key', prefix: 'sk_live_', regex: /(?<![A-Za-z0-9_])[sr]k_live_[A-Za-z0-9]{16,256}/g },
  { kind: 'private-key', prefix: '-----BEGIN', regex: /-----BEGIN (?:[A-Z]{1,20} )?PRIVATE KEY-----/g },
  { kind: 'aws-access-key-id', prefix: 'AKIA', regex: /(?<![A-Z0-9])AKIA[0-9A-Z]{16}(?![A-Z0-9])/g },
  { kind: 'github-token', prefix: 'gh*_', regex: /(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{36,255}/g },
  { kind: 'anthropic-api-key', prefix: 'sk-ant-', regex: /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{20,256}/g },
]

const JWT_SEGMENT = '[A-Za-z0-9_-]{1,4096}'
const JWT = new RegExp(`(?<![A-Za-z0-9_-])eyJ${JWT_SEGMENT}\\.(eyJ${JWT_SEGMENT})\\.${JWT_SEGMENT}`, 'g')

const redact = (prefix, value) => `${prefix}…(${value.length} chars)`

function jwtRole(payloadSegment) {
  try {
    return JSON.parse(Buffer.from(payloadSegment, 'base64url').toString('utf8')).role
  } catch {
    return undefined // JWT-shaped text that is not a JWT
  }
}

/** Distinct secrets found in `text`: [{ kind, preview }]. */
export function findSecrets(text) {
  const hits = new Map()
  for (const { kind, prefix, regex } of PATTERNS) {
    for (const match of text.matchAll(regex)) hits.set(match[0], { kind, preview: redact(prefix, match[0]) })
  }
  for (const match of text.matchAll(JWT)) {
    if (jwtRole(match[1]) === 'service_role') {
      hits.set(match[0], { kind: 'supabase-service-role-key', preview: redact('eyJ', match[0]) })
    }
  }
  return [...hits.values()]
}
