# nextjs-vps-starter

Self-host a Next.js app on any VPS for the price of the VPS: Docker, automatic HTTPS, a free
page cache that acts like a CDN, and deploy-on-push without a CI service.

This is the setup [Devoun](https://www.devoun.com/) moved to after outgrowing a hobby hosting
plan. It serves production sites today.

```
Internet ─▶ Traefik      HTTPS (Let's Encrypt), gzip/brotli, apex → www
         ─▶ nginx cache   pages cached 10 min (refreshed in the background), /_next/static 1 year
         ─▶ Next.js       standalone server in Docker (output: 'standalone')
```

## Why

- **Predictable cost.** One €5–20/month VPS instead of usage-based billing that can pause your
  site when traffic spikes.
- **Fast without a paid CDN.** nginx serves cached pages from memory and disk; hashed build files
  are cached for a year. `X-Cache: HIT` shows it working.
- **No CI needed.** A systemd timer checks `main` every 2 minutes and deploys new commits. A failed
  build leaves the running site untouched.
- **App Router safe.** The cache key separates HTML from React Server Component payloads
  (`RSC` and `Next-Router-*` headers), the classic bug when caching Next.js behind a proxy.

## Quick start

On a fresh Ubuntu/Debian VPS with Docker installed, and DNS A records for `example.com` and
`www.example.com` pointing at it:

```bash
git clone https://github.com/devoun-official/nextjs-vps-starter /opt/nextjs-site
cd /opt/nextjs-site
cp .env.example .env            # set DOMAIN and ACME_EMAIL
cp app.env.example app.env      # runtime secrets for your app (never committed)
git clone https://github.com/you/your-next-app app
cp Dockerfile app/              # if your app doesn't have one yet
./deploy.sh
```

In your app, set `output: 'standalone'` in `next.config.js` / `next.config.ts`.

### Deploy on push

```bash
cp systemd/autodeploy.* /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now autodeploy.timer
journalctl -u autodeploy -f     # watch deploys
```

For a private repository, add a read-only
[deploy key](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys)
on the server.

### Check a deploy (smoke test)

Most apps that break after launch break in the same few ways: the `.env` file is downloadable, a
secret key ends up in the JavaScript bundle, one user's dashboard is cached and shown to the next
visitor, a page 404s on refresh, or plain HTTP never redirects. `smoke/` checks all of them against
the live site in a few seconds. It needs Node 20+ and nothing else (no dependencies).

```bash
npx github:devoun-official/nextjs-vps-starter https://www.example.com \
  --deep /pricing,/blog/hello \
  --private /dashboard,/account
```

Real output, from running it against devoun.com (served by this starter) with
`--deep /services/vibe-coding-rescue,/open-source/ --private /api/health`:

```
Smoke check: https://www.devoun.com

PASS  reachable              home page returns 200
PASS  https-redirect         http:// redirects to https://www.devoun.com
PASS  secret-files           /.env, /.env.local, /.env.production, /app.env, /.git/config are not served
PASS  client-secrets         no secrets in the home page or the 8 script(s) it loads
PASS  deep-links             2 deep link(s) load directly
PASS  not-found              unknown URLs return 404
PASS  private-not-cached     1 private path(s) bypass the shared cache
PASS  cookie-on-cached-page  no cookie is set on a cached page
WARN  security-headers       missing: strict-transport-security

8 passed, 1 warning(s), 0 failed, 0 skipped
```

It exits `1` when any check fails, so you can run it after `./deploy.sh` or as the last step of a
CI job. Warnings do not fail the run.

| Check | Fails when |
|---|---|
| `reachable` | the home page does not return 200 |
| `https-redirect` | `http://` is served instead of redirecting to `https://` on the same host |
| `secret-files` | `/.env`, `/.env.local`, `/.env.production`, `/app.env` or `/.git/config` is readable |
| `client-secrets` | the home page or a script it loads contains a Stripe live secret key, a Supabase `service_role` key, a private key, an AWS access key id, a GitHub token or an Anthropic API key (shown redacted) |
| `deep-links` | a `--deep` page does not load directly (same-site redirects such as `/pricing` → `/pricing/` are followed) |
| `not-found` | *warning:* an unknown URL does not return 404 |
| `private-not-cached` | a `--private` page comes from the shared cache (`X-Cache`) or is marked `public` / `s-maxage` |
| `cookie-on-cached-page` | the home page is served from cache and sets a cookie |
| `security-headers` | *warning:* HSTS, `X-Content-Type-Options` or clickjacking protection is missing |

**Limits.** This is a smoke test, not a security audit. It reads only public responses and makes a few
dozen GET requests at most, only to the site you name (paths that resolve to another host are
refused), and reads at most 5 MB of any response; it never logs in, sends data or tries an exploit. It cannot see your
database rules: a Supabase table with Row-Level Security off is invisible from the outside, so
check those in the Supabase dashboard (Authentication → Policies) with a second test user. It
scans the home page and up to 20 scripts it loads, not every route. Secret detection is pattern
based, so a key with an unusual format will be missed. Run it only against sites you own.

## Files

| File | What it does |
|---|---|
| `docker-compose.yml` | Traefik, the nginx cache and your app |
| `nginx.conf` | Cache rules: static assets 1 year, pages 10 minutes, `/api` never |
| `Dockerfile` | Multi-stage build of a Next.js standalone server on Node 22 |
| `deploy.sh` | Pull, build, restart, empty the cache |
| `autodeploy.sh` + `systemd/` | Deploy when `main` has a new commit |
| `smoke/` | Post-deploy smoke check (zero dependencies), tested in `test/` |

## Notes

- **Per-user pages** (dashboards, carts) must not be cached: add their paths to the `/api`
  location in `nginx.conf`, or send `Cache-Control: private` and remove `proxy_ignore_headers`
  for them.
- **Build-time public values** (`NEXT_PUBLIC_*`) are build args in `docker-compose.yml`;
  runtime secrets go in `app.env`.
- **Date-based publishing.** `BUILD_DATE` changes every day, so a daily `./deploy.sh`
  (cron or a systemd timer) rebuilds and releases posts dated today.
- **Several sites on one VPS.** Add a service per app and a `map $host` in `nginx.conf`.

## Need help?

Built and maintained by [Devoun](https://www.devoun.com/): AI agents and custom software, with
fixed prices and a money-back guarantee. If your Next.js app (or one built with Lovable, Bolt,
Replit or Cursor) needs to hold up in production,
[we can help](https://www.devoun.com/services/vibe-coding-rescue/).

Author: [Atta Ur Rehman](https://www.attarehman.com/), founder of Devoun.

## License

MIT
