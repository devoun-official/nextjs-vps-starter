#!/usr/bin/env node
// Post-deploy smoke check. Usage: node smoke/cli.mjs https://www.example.com --deep /pricing --private /dashboard
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runSmoke, exitCodeFor } from './checks.mjs'

const EXIT_USAGE = 2
const EXIT_ERROR = 1
const MAX_TIMEOUT_MS = 120_000
const UNSAFE_PATH = /[\\\x00-\x1f\x7f]/

const USAGE = `Usage: nextjs-vps-smoke <url> [options]

  --deep <paths>      comma-separated pages that must load directly, e.g. /pricing,/blog/hello
  --private <paths>   comma-separated per-user pages that must never be cached, e.g. /dashboard
  --timeout <ms>      per-request timeout, 1 to 120000 (default 10000)
  --help              show this message

Exit code: 0 when no check fails (warnings allowed), 1 when a check fails, 2 on bad arguments.
`

function parsePath(path) {
  if (!path.startsWith('/')) throw new Error(`Paths must start with /: "${path}"`)
  if (path.startsWith('//') || UNSAFE_PATH.test(path)) {
    throw new Error(`Path not allowed (it must stay on the same site): ${JSON.stringify(path)}`)
  }
  return path
}

function parsePaths(value) {
  return value.split(',').map((p) => p.trim()).filter(Boolean).map(parsePath)
}

function parseBaseUrl(value) {
  if (!value) throw new Error('A site URL is required.')
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error(`Not a valid URL: "${value}"`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('The URL must start with http:// or https://')
  return url.origin
}

export function parseArgs(argv) {
  const options = { deepLinks: [], privatePaths: [] }
  let urlArg
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      urlArg = arg
      continue
    }
    const value = argv[i + 1]
    if (!['--deep', '--private', '--timeout'].includes(arg)) throw new Error(`Unknown option: ${arg}`)
    if (value === undefined) throw new Error(`${arg} needs a value`)
    i += 1
    if (arg === '--deep') options.deepLinks = parsePaths(value)
    if (arg === '--private') options.privatePaths = parsePaths(value)
    if (arg === '--timeout') {
      const timeoutMs = Number(value)
      if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
        throw new Error(`--timeout must be a whole number of milliseconds from 1 to ${MAX_TIMEOUT_MS}`)
      }
      options.timeoutMs = timeoutMs
    }
  }
  return { baseUrl: parseBaseUrl(urlArg), ...options }
}

function report(results, baseUrl) {
  const count = (status) => results.filter((r) => r.status === status).length
  const lines = results.map((r) => `${r.status.toUpperCase().padEnd(5)} ${r.id.padEnd(22)} ${r.message}`)
  return `Smoke check: ${baseUrl}\n\n${lines.join('\n')}\n\n${count('pass')} passed, ${count('warn')} warning(s), ${count('fail')} failed, ${count('skip')} skipped\n`
}

export async function main(argv, out = process.stdout) {
  if (argv.includes('--help')) {
    out.write(USAGE)
    return 0
  }
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    out.write(`${error.message}\n\n${USAGE}`)
    return EXIT_USAGE
  }
  try {
    const results = await runSmoke(options)
    out.write(report(results, options.baseUrl))
    return exitCodeFor(results)
  } catch (error) {
    out.write(`Smoke check could not run: ${error?.name ?? 'Error'}\n`)
    return EXIT_ERROR
  }
}

const invokedDirectly = process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) process.exitCode = await main(process.argv.slice(2))
