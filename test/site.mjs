// A small real HTTP server standing in for a deployed site. Tests override single routes
// to reproduce one production failure at a time.
import http from 'node:http'

const HOME = '<!doctype html><html><head><script src="/_next/static/app.js"></script></head><body>home</body></html>'

const HEALTHY = {
  '/': { status: 200, headers: { 'content-type': 'text/html', 'x-content-type-options': 'nosniff', 'x-frame-options': 'SAMEORIGIN', 'x-cache': 'HIT' }, body: HOME },
  '/pricing': { status: 200, headers: { 'content-type': 'text/html' }, body: '<html>pricing</html>' },
  '/_next/static/app.js': { status: 200, headers: { 'content-type': 'application/javascript' }, body: 'console.info("app")' },
  '/dashboard': { status: 200, headers: { 'content-type': 'text/html', 'cache-control': 'private, no-store' }, body: '<html>me</html>' },
}

export async function startSite(overrides = {}) {
  const routes = { ...HEALTHY, ...overrides }
  const server = http.createServer((req, res) => {
    const route = routes[new URL(req.url, 'http://x').pathname]
    if (!route) {
      res.writeHead(404, { 'content-type': 'text/html' })
      res.end('<html>not found</html>')
      return
    }
    res.writeHead(route.status, route.headers)
    res.end(route.body ?? '')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}
