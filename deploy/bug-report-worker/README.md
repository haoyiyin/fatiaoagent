# Fatiao Agent Bug Report Worker (Cloudflare Workers)

Anonymous, login-free, email-free bug-report ingress for Fatiao Agent, implemented as a
pure Web Standards Cloudflare Worker. `wrangler.jsonc` points `"main"` at
`deploy/bug-report-worker/src/entry.mjs`, a thin default-only entrypoint that re-exports the
`ExportedHandler` from `src/index.mjs`. It validates reports, runs a server-side
sensitive-information check, enforces Cloudflare's native Rate Limiting API bindings plus
isolate-local sliding windows and zero-database deduplication, and creates public Issues
exclusively through a least-privilege **GitHub App** in the fixed repository
`haoyiyin/fatiaoagent`.

`src/entry.mjs` exists because `workerd` requires every named export on the Worker main module
to be an RPC Entrypoint (`function` or `ExportedHandler`). `src/index.mjs` intentionally also
exports constants/helpers (`FIXED_REPO`, `SUBMIT_PATH`, `HEALTH_PATH`, `BUG_REPORT_LIMITS`,
validation/formatting helpers) for unit and E2E tests, so it cannot be the deployed main module
itself; `src/entry.mjs` exports only `default`, keeping tests and runtime green with the same
implementation.

- Candidate domain (not deployed yet): `https://fatiaoagent-feedback.haoyi.workers.dev`
  - Client endpoint override: `FATIAO_BUG_REPORT_ENDPOINT` (full submit URL) or
    `FATIAO_BUG_REPORT_BASE_URL` (origin; the submit path is
    `/api/public/fatiaoagent/bug-reports`).
- Routes:
  - `GET /healthz` -> `200 { ok: true, configured, authMode: "github_app", repo, rateLimitBinding }`
  - `POST /api/public/fatiaoagent/bug-reports` -> `201 { ok: true, issueNumber, issueUrl, deduplicated: false }`
    - JSON body, max 16 KiB, `Content-Type: application/json` (charset suffix allowed)
    - Allowed fields only: `title`, `steps`, `expected`, `actual`, `confirmPublic`,
      `clientSubmissionId`, optional `locale`, and the `website` honeypot (must be `""`)
    - Replays with the same `clientSubmissionId` return `200` with `deduplicated: true`
    - Sensitive content returns `422 E_BUG_REPORT_SENSITIVE_CONTENT` with only sorted
      category slugs (`credential`, `email`, `local_path`, `private_key`) — never the matched
      secret text and never a GitHub call. The scanner catches Unix/Windows home paths even at
      punctuation/whitespace/end-of-string boundaries (`"/Users/alice"`, `/home/bob,`,
      `C:\Users\jane`), while still allowing placeholder users (`example`, `user`, `username`)
      and `~/` paths. It also rejects credentials embedded in HTTP/database URLs
      (`https://user:password123@host/...`, `postgresql://user:secret@db/...`) without flagging
      normal URLs such as `https://github.com/haoyiyin/fatiaoagent`.
- Authentication is **GitHub App only**. Personal access tokens (`GITHUB_ISSUES_TOKEN`, `ghp_*`,
  `github_pat_*`, etc.) are never accepted or read. `validateGitHubApiBaseUrl` pins HTTPS to the
  exact origin `https://api.github.com` with no custom pathname (rejecting arbitrary HTTPS hosts
  so App JWTs/installation tokens cannot be forwarded elsewhere); plain HTTP is accepted only
  for loopback test hosts (`127.0.0.1`, `localhost`, `[::1]`, `::1`).

## GitHub App setup (least privilege)

Create a GitHub App owned by the `haoyiyin` account/org (or reuse an existing internal one):

1. **Repository access:** select **Only select repositories** and choose exactly
   `haoyiyin/fatiaoagent`. Do not grant access to all repositories.
2. **Repository permissions:**
   - `Issues`: **Read & write**
   - `Metadata`: **Read-only** (mandatory baseline)
   - All other permissions: **No access** (no contents, actions, pull requests, administration,
     workflows, etc.).
3. Generate an App private key (`.pem`). Both PKCS#1 (RSA private key PEM) and
   PKCS#8 (standard private key PEM) formats are supported; literal `\n` escapes in
   secret strings are also normalized.
4. Install the App on the `haoyiyin/fatiaoagent` repository only. Record the numeric App ID and
   the numeric Installation ID (from the installation URL/settings, not a token).

The Worker signs an RS256 app JWT (`iat = now-60`, `exp = now+540`) in-isolate with
`crypto.subtle` and exchanges it at
`POST /app/installations/<installationId>/access_tokens` with the strict scope
`{ "repositories": ["fatiaoagent"], "permissions": { "issues": "write" } }`. The short-lived
installation token is cached in isolate memory only and refreshed when less than two minutes
remain before `expires_at`. The app JWT and installation token never reach clients and are
never included in error responses or logs.

## Secret provisioning (Wrangler)

Never put private keys or tokens in `wrangler.jsonc`. Provision the three secrets with
`wrangler secret put`:

```bash
cd deploy/bug-report-worker

wrangler secret put GITHUB_APP_ID
wrangler secret put GITHUB_APP_INSTALLATION_ID

# Pipe the PEM directly from the downloaded key file (works for PKCS#1 and PKCS#8 PEM).
wrangler secret put GITHUB_APP_PRIVATE_KEY < /secure/path/fatiaoagent-feedback.private-key.pem
```

Do **not** create or set `GITHUB_ISSUES_TOKEN` or any personal access token. If the App secrets
are missing **or** `GITHUB_API_BASE_URL` fails validation, `/healthz` reports `configured: false`
and submissions fail closed with `503 E_BUG_REPORT_UNAVAILABLE`.

`wrangler.jsonc` only holds non-secret runtime defaults:

| Variable | Default | Purpose |
|---|---|---|
| `GITHUB_API_BASE_URL` | `https://api.github.com` | Strictly `https://api.github.com` (no custom pathname) in production; loopback HTTP is allowed only for local isolated tests |
| `IP_RATE_LIMIT_PERIOD_SEC` | `60` | `Retry-After` value used when the IP rate-limit binding rejects |
| `GLOBAL_RATE_LIMIT_PERIOD_SEC` | `60` | `Retry-After` value used when the global rate-limit binding rejects |

## Module Inventory & Direct Multipart Deployment

The Worker has **four pure Web Standards ESM modules** with zero npm or Node.js dependencies
(no `node:*`, no bare specifiers, no parent-directory imports):

| Module | Role |
|---|---|
| `deploy/bug-report-worker/src/entry.mjs` | Worker main module (`main_module: "src/entry.mjs"`): imports the default handler and has ONLY `export default worker;` (zero named exports, as required by `workerd` RPC entrypoint validation) |
| `deploy/bug-report-worker/src/index.mjs` | Request routing, payload validation, native + isolate rate limiting, zero-DB deduplication, sensitive-content gating, and GitHub Issue creation |
| `deploy/bug-report-worker/src/githubApp.mjs` | GitHub App RS256 JWT signing, installation token exchange/caching, strict `https://api.github.com` host allowlist (loopback HTTP only for local tests) |
| `deploy/bug-report-worker/src/sensitiveCheck.mjs` | Server-side 422 sensitive-content scanner (returns category slugs only, never echoed values) |

The same four files work for both standard Wrangler bundling and unbundled direct multipart
upload; keep them relative (`./*.mjs`) and free of Node/npm imports.

### 1. Standard Wrangler deploy

Provision secrets with `wrangler secret put` (see above), then deploy using `wrangler.jsonc`
(`"main": "src/entry.mjs"`, `compatibility_date: "2026-12-01"`, non-secret vars, and the two
native `ratelimits` bindings):

```bash
cd deploy/bug-report-worker
wrangler deploy
```

### 2. Direct Cloudflare Workers REST API multipart ESM upload

Use `PUT /client/v4/accounts/<ACCOUNT_ID>/workers/scripts/fatiaoagent-feedback` with all four
modules as `application/javascript+module` parts and metadata matching `wrangler.jsonc`:
`main_module: "src/entry.mjs"`, `compatibility_date: "2026-12-01"`, the non-secret `vars`, the
native `ratelimit` bindings (`BUG_REPORT_IP_LIMITER` namespace `1001` 5/60s and
`BUG_REPORT_GLOBAL_LIMITER` namespace `1002` 30/60s), `keep_bindings: ["secret_text", "secret_key"]`,
and `observability: { "enabled": true }` (secrets are provisioned separately with `wrangler secret put`
and are not sent in metadata):

```bash
curl -X PUT \
  "https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers/scripts/fatiaoagent-feedback" \
  -H "Authorization: Bearer ${CF_API_TOKEN}" \
  -F 'metadata={
        "main_module":"src/entry.mjs",
        "compatibility_date":"2026-12-01",
        "keep_bindings":["secret_text","secret_key"],
        "observability":{"enabled":true},
        "bindings":[
          {"type":"plain_text","name":"GITHUB_API_BASE_URL","text":"https://api.github.com"},
          {"type":"plain_text","name":"IP_RATE_LIMIT_PERIOD_SEC","text":"60"},
          {"type":"plain_text","name":"GLOBAL_RATE_LIMIT_PERIOD_SEC","text":"60"},
          {"type":"ratelimit","name":"BUG_REPORT_IP_LIMITER","namespace_id":"1001","simple":{"limit":5,"period":60}},
          {"type":"ratelimit","name":"BUG_REPORT_GLOBAL_LIMITER","namespace_id":"1002","simple":{"limit":30,"period":60}}
        ]
      };type=application/json' \
  -F 'src/entry.mjs=@deploy/bug-report-worker/src/entry.mjs;filename=src/entry.mjs;type=application/javascript+module' \
  -F 'src/index.mjs=@deploy/bug-report-worker/src/index.mjs;filename=src/index.mjs;type=application/javascript+module' \
  -F 'src/githubApp.mjs=@deploy/bug-report-worker/src/githubApp.mjs;filename=src/githubApp.mjs;type=application/javascript+module' \
  -F 'src/sensitiveCheck.mjs=@deploy/bug-report-worker/src/sensitiveCheck.mjs;filename=src/sensitiveCheck.mjs;type=application/javascript+module'
```

Each module part carries an explicit `;filename=src/<file>`, which is required so `curl` preserves
the `src/` prefix in its `Content-Disposition` header. Without it `curl` strips the directory from
`-F name=@path` and sends `filename="entry.mjs"`, which does not match
`metadata.main_module: "src/entry.mjs"`. Wrangler's `createWorkerUploadForm` sends
`filename="src/entry.mjs"`, and `;filename=src/<file>` makes `name` and `filename` match the
`main_module` identically.

A flat multipart layout also works with the exact same files: set `main_module: "entry.mjs"`
and upload the parts as `entry.mjs`, `index.mjs`, `githubApp.mjs`, and `sensitiveCheck.mjs`
(all relative `./*.mjs` imports resolve inside the flat module namespace). Never put private
keys, PATs, or other secrets in `metadata` or in any tracked file.

## Native rate limiting and zero-DB deduplication

`wrangler.jsonc` declares two Cloudflare Workers native `ratelimits` bindings (no D1, KV,
Postgres, or Redis):

- `BUG_REPORT_IP_LIMITER` (`namespace_id: "1001"`, `5` requests / `60s`, keyed `ip:<clientIp>`)
- `BUG_REPORT_GLOBAL_LIMITER` (`namespace_id: "1002"`, `30` requests / `60s`, keyed
  `global:bug-reports`)

Client IP extraction trusts Cloudflare's `CF-Connecting-IP` first (validated IPv4/IPv6).
`X-Forwarded-For` is only parsed right-to-left when `CF-Connecting-IP` is absent **and**
`ALLOW_DEV_IP_HEADER=1` for local tests. Isolate-local sliding-window safeguards mirror the
bindings (`ISOLATE_IP_MAX_REQUESTS` default `5`, `ISOLATE_IP_WINDOW_MS` default `60000`,
`ISOLATE_GLOBAL_MAX_REQUESTS` default `30`, `ISOLATE_GLOBAL_WINDOW_MS` default `60000`) as
inner/fallback protection.

Zero-database deduplication is intentionally best-effort across isolates:

- In-flight isolate locks (`inFlightSubmissions`, `inFlightContentHashes`) collapse concurrent
  same-ID clicks and same-content submissions.
- Bounded isolate TTL caches store idempotency receipts (`clientSubmissionId` -> `{issueNumber,
  issueUrl}`, 1 hour, max 2000 entries) and content hashes (10 minutes, max 2000 entries).
- Cloudflare `caches.default` is resolved lazily inside request handling (not at module/handler
  initialization), while an explicit `deps.cache` override still wins for tests. It stores the
  same receipt (`https://bug-report-dedupe.internal/sub/<sha256>`, `max-age=3600`) and content
  marker (`.../content/<sha256>`, `max-age=600`) via `ctx.waitUntil`, allowing other isolates/PoPs
  to answer replays with `deduplicated: true` and duplicate content with
  `409 E_BUG_REPORT_DUPLICATE` without leaking any prior issue URL/number.
- Failed upstream calls are never cached, so a retry with the same `clientSubmissionId` after a
  `502`/`503` proceeds cleanly.

The fixed repository is compiled into code (`haoyiyin/fatiaoagent`); request bodies cannot
select another repository, and every GitHub Issue receipt is verified to equal exact
`https://github.com/haoyiyin/fatiaoagent/issues/<number>`.

## Post-deploy verification

After `wrangler deploy`, verify the candidate Worker with only harmless probes (none of these
create a real GitHub Issue):

```bash
BASE=https://fatiaoagent-feedback.haoyi.workers.dev

# 1. Health: must be configured:true and both native rate-limit bindings present.
curl -sS "$BASE/healthz"

# 2. Unconfirmed submission must fail validation with 400 E_BUG_REPORT_CONFIRM_REQUIRED.
curl -sS -i -X POST "$BASE/api/public/fatiaoagent/bug-reports" \
  -H 'Content-Type: application/json' \
  -d '{
    "title": "Deployment probe report",
    "steps": "1. Open the app\n2. Open the bug report form",
    "expected": "The form opens normally",
    "actual": "The form did not open",
    "confirmPublic": false,
    "clientSubmissionId": "deploy-probe-0000000000000001"
  }'

# 3. Sensitive-content check must return 422 E_BUG_REPORT_SENSITIVE_CONTENT
#    without creating an Issue and without echoing the matched values.
curl -sS -i -X POST "$BASE/api/public/fatiaoagent/bug-reports" \
  -H 'Content-Type: application/json' \
  -d '{
    "title": "Sensitive probe report",
    "steps": "1. Open settings\n2. Paste test contact alice@company.com\n3. Save",
    "expected": "Sensitive details are rejected before submit",
    "actual": "The probe shows the sensitive checker response",
    "confirmPublic": true,
    "clientSubmissionId": "deploy-probe-0000000000000002"
  }'
```

## Local isolated verification (no external network, no real GitHub)

The unit selfcheck uses ephemeral RSA-2048 keys (PKCS#8 and PKCS#1) and a loopback mock
GitHub App API server; it never contacts `api.github.com` or Cloudflare:

```bash
node deploy/bug-report-worker/worker.selfcheck.mjs
```

The runtime verifier boots real local Cloudflare `workerd` instances through Miniflare with real
native `ratelimits` bindings and `caches.default`, using an ephemeral PKCS#1 key and a loopback
mock GitHub API. It no longer synthesizes an in-memory wrapper: it reads `wrangler.jsonc`'s
`"main": "src/entry.mjs"`, loads the four real on-disk `src/*.mjs` modules directly into
`workerd` (both nested `src/entry.mjs` and flat multipart layouts), runs a real
`wrangler deploy --dry-run --outdir` bundle and boots the emitted bundle in `workerd`, and
starts real `wrangler dev --local` servers for both the bare unconfigured Worker (`/healthz`
`configured:false` + `POST` `503`) and the configured Worker against the loopback mock GitHub
API (`/healthz` `configured:true` + `POST` `201` creating a mock Issue):

```bash
node deploy/bug-report-worker/workerRuntime.verify.mjs
# optional overrides if Cloudflare tooling lives elsewhere:
CF_TOOLS_MINIFLARE=/path/to/cf-tools/node_modules/miniflare/dist/src/index.js \
CF_TOOLS_WRANGLER=/path/to/cf-tools/node_modules/.bin/wrangler \
  node deploy/bug-report-worker/workerRuntime.verify.mjs
```

The harness resolves `miniflare` and `wrangler` from `CF_TOOLS_MINIFLARE` /
`CF_TOOLS_WRANGLER` when set, and otherwise falls back to `miniflare` in local
`node_modules` and a `wrangler` executable found on `PATH`.

For a manual local run, start a loopback mock GitHub API on `127.0.0.1`, set
`GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY` (test-only key), and
`GITHUB_API_BASE_URL=http://127.0.0.1:<port>` via `wrangler dev --local` (whose config now
loads the default-only `src/entry.mjs` main module), then point the client at the local endpoint
with `FATIAO_BUG_REPORT_ENDPOINT=http://127.0.0.1:8787/api/public/fatiaoagent/bug-reports`.
Never commit test keys or real credentials.
