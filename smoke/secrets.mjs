// Finds secret-shaped strings in text a browser can download (HTML and client scripts).
// Results carry a short redacted preview, never the secret itself.

const PREVIEW_PREFIX_CHARS = 12

const PATTERNS = [
  { kind: 'stripe-live-secret-key', regex: /\b[sr]k_live_[A-Za-z0-9]{16,}/g },
  { kind: 'private-key', regex: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/g },
  { kind: 'aws-access-key-id', regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { kind: 'github-token', regex: /\bgh[pousr]_[A-Za-z0-9]{36,}/g },
  { kind: 'anthropic-api-key', regex: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
]

const JWT = /\beyJ[A-Za-z0-9_-]+\.(eyJ[A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+/g

function redact(value) {
  return `${value.slice(0, PREVIEW_PREFIX_CHARS)}…(${value.length} chars)`
}

function jwtRole(payloadSegment) {
  try {
    return JSON.parse(Buffer.from(payloadSegment, 'base64url').toString('utf8')).role
  } catch {
    return undefined // JWT-shaped text that is not a JWT
  }
}

function serviceRoleKeys(text) {
  return [...text.matchAll(JWT)]
    .filter((match) => jwtRole(match[1]) === 'service_role')
    .map((match) => match[0])
}

/** Distinct secrets found in `text`: [{ kind, preview }]. */
export function findSecrets(text) {
  const hits = new Map()
  for (const { kind, regex } of PATTERNS) {
    for (const match of text.matchAll(regex)) hits.set(match[0], kind)
  }
  for (const key of serviceRoleKeys(text)) hits.set(key, 'supabase-service-role-key')
  return [...hits].map(([value, kind]) => ({ kind, preview: redact(value) }))
}
