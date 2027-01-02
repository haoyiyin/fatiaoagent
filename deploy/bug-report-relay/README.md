# Fatiao Agent Bug Report Relay

Minimal standalone Node.js (built-ins only) service that accepts anonymous in-app bug reports from
Fatiao Agent clients and creates GitHub Issues in the fixed repository `haoyiyin/fatiaoagent`.

- The GitHub token stays server-side only (`GITHUB_ISSUES_TOKEN`); clients never receive or send it.
- Clients do not need an account or login. They must explicitly set `confirmPublic: true`.
- Reports are validated, rate-limited per IP and globally, deduplicated by submission ID and content
  hash, and checked for minimal schema/privacy compliance before reaching GitHub.
- Routes:
  - `GET /healthz` -> `200 { ok: true, configured: boolean }`
  - `POST /api/public/fatiaoagent/bug-reports` -> `201 { ok: true, issueNumber, issueUrl, deduplicated: false }`
    - JSON body, max 16 KiB, `Content-Type: application/json` (charset suffix allowed)
    - Allowed fields only: `title`, `steps`, `expected`, `actual`, `confirmPublic`,
      `clientSubmissionId`, optional `locale`, and the `website` honeypot (must be `""`)
    - Replays with the same `clientSubmissionId` return `200` with `deduplicated: true`

## Configuration

All configuration is via environment variables; no credentials are stored in this repository.

| Variable | Default | Purpose |
|---|---|---|
| `HOST` | `127.0.0.1` | Bind address (`0.0.0.0` inside Docker) |
| `PORT` | `4190` | Listen port |
| `GITHUB_ISSUES_TOKEN` | _(empty)_ | Required to submit; if missing, `/healthz` reports `configured: false` and submissions return `503 E_BUG_REPORT_UNAVAILABLE` |
| `GITHUB_ISSUES_TOKEN_FILE` | _(empty)_ | Alternative to `GITHUB_ISSUES_TOKEN`: path to a file containing the token |
| `GITHUB_API_BASE_URL` | `https://api.github.com` | HTTPS origin, or loopback HTTP only for local mock testing |
| `TRUST_PROXY` | unset | Set to `1` only when behind a **single trusted loopback** reverse proxy; enables rightmost-valid-IP `X-Forwarded-For` extraction (see below) |
| `IP_WINDOW_MS` | `600000` | Per-IP burst window (10 minutes) |
| `IP_MAX_REQUESTS` | `5` | Per-IP burst request limit |
| `IP_DAILY_WINDOW_MS` | `86400000` | Per-IP daily window (24 hours) |
| `IP_DAILY_MAX_REQUESTS` | `15` | Per-IP daily request limit |
| `GLOBAL_WINDOW_MS` | `3600000` | Global window (1 hour) |
| `GLOBAL_MAX_REQUESTS` | `60` | Global hourly request limit |
| `SUBMISSION_CACHE_TTL_MS` | `3600000` | Idempotency receipt cache TTL |
| `CONTENT_HASH_TTL_MS` | `600000` | Duplicate content-hash window |
| `UPSTREAM_TIMEOUT_MS` | `12000` | GitHub API request timeout |
| `MAX_CACHE_ENTRIES` | `2000` | Bound on each in-memory cache map |

The relay never forwards client `Authorization`, `Cookie`, `X-Forwarded-*`, or IP headers upstream.

### `TRUST_PROXY` and client IP extraction

`X-Forwarded-For` is an **append-only** header: every hop appends the address it saw, so the
leftmost entry is whatever the *client* claimed and is fully attacker-controlled. With
`TRUST_PROXY=1` the relay therefore walks the comma-separated list **from right to left** and
uses the first well-formed IP it finds — that entry was added by the single trusted local reverse
proxy and cannot be forged by an anonymous caller. Walking left-to-right instead would let a
caller rotate a spoofed leftmost value (`198.51.100.1, 203.0.113.9`, then
`198.51.100.2, 203.0.113.9`, …) and land in a fresh per-IP bucket on every request, defeating the
rate limiter entirely.

This is only correct when exactly **one** trusted proxy sits in front of the relay. If you add a
second hop (a CDN, a load balancer in front of Nginx), set `TRUST_PROXY=0` until the relay learns to
trust a specific hop count — otherwise the rightmost address is the other proxy, not the client.
The target repository is fixed in code to `haoyiyin/fatiaoagent` and cannot be overridden by request
body or headers.

## Local isolated run (mock GitHub API)

The selfcheck spins up real local HTTP servers on `127.0.0.1:0` (mock GitHub + relay) with zero
external network calls and closes them in `finally`:

```bash
node deploy/bug-report-relay/relay.selfcheck.mjs
```

For a manual local run without contacting GitHub, start a tiny mock Issues API on loopback:

```bash
node -e "require('node:http').createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(201, { 'content-type': 'application/json' }); res.end(JSON.stringify({ number: 1, html_url: 'https://github.com/haoyiyin/fatiaoagent/issues/1' })); }); }).listen(18080, '127.0.0.1')"
```

Then in another terminal start the relay with a synthetic test token:

```bash
GITHUB_ISSUES_TOKEN=SYNTHETIC_TEST_TOKEN \
GITHUB_API_BASE_URL=http://127.0.0.1:18080 \
HOST=127.0.0.1 PORT=4190 \
node deploy/bug-report-relay/server.mjs
```

Example submission (all values are synthetic):

```bash
curl -sS -X POST http://127.0.0.1:4190/api/public/fatiaoagent/bug-reports \
  -H 'Content-Type: application/json' \
  -d '{
    "title": "App crashes on startup",
    "steps": "1. Open the app\n2. Open settings\n3. Observe crash",
    "expected": "Settings opens normally",
    "actual": "Application exits immediately",
    "confirmPublic": true,
    "clientSubmissionId": "local-test-submission-0001",
    "locale": "en-US",
    "website": ""
  }'
```

## Docker Compose deployment

```bash
cd deploy/bug-report-relay
export GITHUB_ISSUES_TOKEN='<token-from-secret-manager>'
docker compose up -d --build
curl -sS http://127.0.0.1:4190/healthz
```

The container runs as the non-root `node` user with a read-only filesystem and
`no-new-privileges:true`; the published port is bound to host loopback only
(`127.0.0.1:4190:4190`). `GITHUB_ISSUES_TOKEN` is supplied at runtime from the host environment
(never hardcoded or baked into the image). To inject it from a secret file instead, mount the file
read-only and set `GITHUB_ISSUES_TOKEN_FILE` to its container path.

## Nginx reverse proxy

Mount the service under the existing `https://fatiaoai.com/api/public/fatiaoagent/bug-reports`
boundary in the existing TLS server block (keep the relay bound to loopback and leave `TRUST_PROXY=1`,
which Compose sets):

```nginx
location = /api/public/fatiaoagent/bug-reports {
    limit_except POST { deny all; }
    client_max_body_size 24k;

    proxy_pass http://127.0.0.1:4190;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    # Overwrite (never append) the client-supplied XFF: $remote_addr is the peer
    # Nginx actually saw, so a spoofed inbound X-Forwarded-For cannot survive the
    # edge and confuse the relay's rightmost-IP extraction.
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;

    # The relay ignores these too, but strip them at the edge as defense in depth.
    proxy_set_header Authorization "";
    proxy_set_header Cookie "";

    proxy_connect_timeout 5s;
    proxy_read_timeout 30s;
}
```

Use `proxy_pass http://127.0.0.1:4190;` without a URI path so the exact request path is preserved.
Check relay health from the host with `curl http://127.0.0.1:4190/healthz` rather than exposing
`/healthz` publicly.

## Least-privilege GitHub credential

Use either a **fine-grained GitHub Personal Access Token** or a **GitHub App** installation scoped
to the single repository `haoyiyin/fatiaoagent`:

- Repository access: **only** `haoyiyin/fatiaoagent` (`haoyiyin/fatiaoagent` must be selected
  explicitly; do not grant access to all repositories).
- Repository permissions: **Issues: Read & Write**.
- All other permissions: **No access** (no contents, actions, pull requests, administration, etc.).
- Store the token in a secret manager or a root/container-readable secret file; pass it only as
  `GITHUB_ISSUES_TOKEN` (or `GITHUB_ISSUES_TOKEN_FILE`) at runtime. Rotate it periodically and
  revoke it if exposed.

If the token is missing the service fails closed (health remains up with `configured: false`,
submissions return `503 E_BUG_REPORT_UNAVAILABLE`). If GitHub rejects the token or is unavailable,
the relay returns `502 E_BUG_REPORT_UPSTREAM_ERROR` or `503 E_BUG_REPORT_UNAVAILABLE` without ever
echoing the token or raw upstream responses.
