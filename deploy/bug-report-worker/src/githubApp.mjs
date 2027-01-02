/**
 * GitHub App authentication for the Fatiao Agent bug-report Cloudflare Worker.
 *
 * Pure Web Standards ESM: only crypto.subtle, TextEncoder, atob/btoa, fetch,
 * AbortController, and URL. No Node built-ins, no third-party packages, and no
 * personal access token (PAT) support. The app JWT is signed in-isolate with
 * RS256 and exchanged for a short-lived installation token scoped strictly to
 * `haoyiyin/fatiaoagent` with `issues: write`.
 */

export const FIXED_OWNER = 'haoyiyin';
export const FIXED_REPO_NAME = 'fatiaoagent';
export const FIXED_REPO = `${FIXED_OWNER}/${FIXED_REPO_NAME}`;
export const DEFAULT_GITHUB_API_BASE_URL = 'https://api.github.com';

const LOOPBACK_HTTP_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const APP_ID_RE = /^\d{1,20}$/;
const PAT_LIKE_RE = /^(?:gh[pousr]_|github_pat_)/i;
const PKCS8_BLOCK_RE =
  /-----BEGIN PRIVATE KEY-----([\s\S]+?)-----END PRIVATE KEY-----/;
const PKCS1_BLOCK_RE =
  /-----BEGIN RSA PRIVATE KEY-----([\s\S]+?)-----END RSA PRIVATE KEY-----/;
const TOKEN_REFRESH_MARGIN_MS = 120_000;
const DEFAULT_TOKEN_TIMEOUT_MS = 10_000;
const USER_AGENT = 'fatiaoagent-feedback-worker/1.0';

export function validateGitHubApiBaseUrl(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error('GitHub API base URL must be a non-empty string.');
  }
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error('GitHub API base URL is invalid.');
  }
  if (url.username !== '' || url.password !== '' || url.hash !== '' || url.search !== '') {
    throw new Error('GitHub API base URL must not include credentials, query, or fragment.');
  }
  if (url.protocol === 'https:') {
    // HTTPS is pinned to the exact public GitHub API origin with no custom
    // base path, so a misconfigured env var cannot forward App JWTs or
    // installation tokens to an arbitrary HTTPS host.
    if (url.origin !== DEFAULT_GITHUB_API_BASE_URL) {
      throw new Error('HTTPS GitHub API base URL must be exactly https://api.github.com.');
    }
    if (url.pathname !== '' && url.pathname !== '/') {
      throw new Error('HTTPS GitHub API base URL must not include a custom path.');
    }
    return url.origin;
  } else if (url.protocol === 'http:') {
    if (!LOOPBACK_HTTP_HOSTS.has(url.hostname.toLowerCase())) {
      throw new Error('HTTP GitHub API base URL is only allowed for loopback hosts.');
    }
  } else {
    throw new Error('GitHub API base URL must use https, or http for loopback only.');
  }
  const pathname = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${pathname}`;
}

function normalizePemText(raw) {
  // Wrangler secrets are often supplied as a single line with literal `\n`
  // escapes (e.g. `wrangler secret put < key.pem` after shell escaping). Fold
  // them before parsing; real newlines are left untouched.
  return raw.replace(/\\n/g, '\n').trim();
}

function decodeBase64Bytes(base64) {
  const clean = base64.replace(/\s+/g, '');
  if (clean.length === 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
    throw new Error('Invalid PEM base64 payload.');
  }
  let binary;
  try {
    binary = atob(clean);
  } catch {
    throw new Error('Invalid PEM base64 payload.');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function parsePemBlock(pem) {
  const pkcs8 = PKCS8_BLOCK_RE.exec(pem);
  if (pkcs8) {
    return { kind: 'pkcs8', der: decodeBase64Bytes(pkcs8[1]) };
  }
  const pkcs1 = PKCS1_BLOCK_RE.exec(pem);
  if (pkcs1) {
    return { kind: 'pkcs1', der: decodeBase64Bytes(pkcs1[1]) };
  }
  throw new Error('Private key PEM block is missing or unsupported.');
}

export function parseGitHubAppConfig(env) {
  if (env === null || typeof env !== 'object') {
    return { configured: false };
  }
  // Deliberately ignore env.GITHUB_ISSUES_TOKEN / any PAT or consumer token.
  // Only GitHub App credentials are accepted.
  const rawAppId = env.GITHUB_APP_ID;
  const rawInstallationId = env.GITHUB_APP_INSTALLATION_ID;
  const rawPrivateKey = env.GITHUB_APP_PRIVATE_KEY;
  if (
    typeof rawAppId !== 'string' ||
    typeof rawInstallationId !== 'string' ||
    typeof rawPrivateKey !== 'string'
  ) {
    return { configured: false };
  }
  const appId = rawAppId.trim();
  const installationId = rawInstallationId.trim();
  const privateKeyPem = normalizePemText(rawPrivateKey);
  if (
    !APP_ID_RE.test(appId) ||
    !APP_ID_RE.test(installationId) ||
    privateKeyPem === '' ||
    PAT_LIKE_RE.test(privateKeyPem)
  ) {
    return { configured: false };
  }
  try {
    parsePemBlock(privateKeyPem);
  } catch {
    return { configured: false };
  }
  return { configured: true, appId, installationId, privateKeyPem };
}

function encodeDerLength(length) {
  if (!Number.isInteger(length) || length < 0) {
    throw new Error('Invalid DER length.');
  }
  if (length < 128) return [length];
  if (length <= 0xff) return [0x81, length];
  if (length <= 0xffff) return [0x82, (length >>> 8) & 0xff, length & 0xff];
  if (length <= 0xffffff) {
    return [0x83, (length >>> 16) & 0xff, (length >>> 8) & 0xff, length & 0xff];
  }
  throw new Error('DER length is too large.');
}

function derTagLength(tag, length) {
  return [tag, ...encodeDerLength(length)];
}

function wrapPkcs1InPkcs8(pkcs1Der) {
  const version = new Uint8Array([0x02, 0x01, 0x00]);
  // AlgorithmIdentifier: SEQUENCE { OID 1.2.840.113549.1.1.1, NULL }
  const algorithm = new Uint8Array([
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
  ]);
  const octetHeader = derTagLength(0x04, pkcs1Der.length);
  const innerLength = version.length + algorithm.length + octetHeader.length + pkcs1Der.length;
  const sequenceHeader = derTagLength(0x30, innerLength);
  const out = new Uint8Array(sequenceHeader.length + innerLength);
  let offset = 0;
  out.set(sequenceHeader, offset);
  offset += sequenceHeader.length;
  out.set(version, offset);
  offset += version.length;
  out.set(algorithm, offset);
  offset += algorithm.length;
  out.set(octetHeader, offset);
  offset += octetHeader.length;
  out.set(pkcs1Der, offset);
  return out;
}

export function pemToPkcs8Der(pem) {
  if (typeof pem !== 'string' || pem.trim() === '') {
    throw new Error('Private key PEM is required.');
  }
  const parsed = parsePemBlock(normalizePemText(pem));
  return parsed.kind === 'pkcs8' ? parsed.der : wrapPkcs1InPkcs8(parsed.der);
}

function bytesToBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function stringToBase64Url(value) {
  return bytesToBase64Url(new TextEncoder().encode(value));
}

async function importSigningKey(privateKeyPem) {
  const pkcs8 = pemToPkcs8Der(privateKeyPem);
  return crypto.subtle.importKey(
    'pkcs8',
    pkcs8,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
}

async function signJwtWithKey(cryptoKey, appId, nowSec) {
  const header = stringToBase64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = stringToBase64Url(
    JSON.stringify({
      iat: nowSec - 60,
      exp: nowSec + 540,
      iss: String(appId),
    })
  );
  const signingInput = `${header}.${payload}`;
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    new TextEncoder().encode(signingInput)
  );
  return `${signingInput}.${bytesToBase64Url(new Uint8Array(signature))}`;
}

export async function signGitHubAppJwt({ appId, privateKeyPem, nowSec }) {
  if (typeof appId !== 'string' || appId.trim() === '') {
    throw new Error('GitHub App id is required.');
  }
  const resolvedNowSec = Number.isFinite(nowSec) ? Math.floor(nowSec) : Math.floor(Date.now() / 1000);
  const key = await importSigningKey(privateKeyPem);
  return signJwtWithKey(key, appId.trim(), resolvedNowSec);
}

async function sha256HexString(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

async function discardBody(response) {
  try {
    if (response && response.body && typeof response.body.cancel === 'function') {
      await response.body.cancel();
    } else if (response && typeof response.text === 'function') {
      await response.text();
    }
  } catch {
    // Never surface upstream body content.
  }
}

export function createGitHubAppTokenProvider({ fetchImpl, nowMs } = {}) {
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch;
  const currentMs = typeof nowMs === 'function' ? nowMs : () => Date.now();

  /** @type {Map<string, Promise<CryptoKey>>} */
  const keyCache = new Map();
  /** @type {Map<string, { token: string, expiresAtMs: number }>} */
  const tokenCache = new Map();
  /** @type {Map<string, Promise<{ token: string, expiresAtMs: number }>>} */
  const inFlightTokenRequests = new Map();

  async function getSigningKey(privateKeyPem) {
    const digest = await sha256HexString(privateKeyPem);
    let existing = keyCache.get(digest);
    if (existing) return existing;
    existing = importSigningKey(privateKeyPem).catch((err) => {
      keyCache.delete(digest);
      throw err;
    });
    keyCache.set(digest, existing);
    return existing;
  }

  async function exchangeInstallationToken({
    appId,
    installationId,
    privateKeyPem,
    githubApiBaseUrl,
    timeoutMs,
  }) {
    const baseUrl = validateGitHubApiBaseUrl(githubApiBaseUrl || DEFAULT_GITHUB_API_BASE_URL);
    const key = await getSigningKey(privateKeyPem);
    const nowSec = Math.floor(currentMs() / 1000);
    const jwt = await signJwtWithKey(key, appId, nowSec);

    const controller = new AbortController();
    const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TOKEN_TIMEOUT_MS;
    const timer = setTimeout(() => controller.abort(), effectiveTimeout);
    if (timer && typeof timer.unref === 'function') timer.unref();

    let response;
    try {
      response = await doFetch(
        `${baseUrl}/app/installations/${installationId}/access_tokens`,
        {
          method: 'POST',
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${jwt}`,
            'X-GitHub-Api-Version': '2022-11-28',
            'Content-Type': 'application/json',
            'User-Agent': USER_AGENT,
          },
          body: JSON.stringify({
            repositories: [FIXED_REPO_NAME],
            permissions: { issues: 'write' },
          }),
          signal: controller.signal,
        }
      );
    } catch {
      throw new Error('Failed to obtain GitHub App installation token.');
    } finally {
      clearTimeout(timer);
    }

    if (response.status !== 201 && response.status !== 200) {
      await discardBody(response);
      throw new Error('Failed to obtain GitHub App installation token.');
    }

    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error('Failed to obtain GitHub App installation token.');
    }
    if (
      data === null ||
      typeof data !== 'object' ||
      Array.isArray(data) ||
      typeof data.token !== 'string' ||
      data.token.trim() === ''
    ) {
      throw new Error('Failed to obtain GitHub App installation token.');
    }

    const token = data.token.trim();
    let expiresAtMs;
    if (typeof data.expires_at === 'string' && Number.isFinite(Date.parse(data.expires_at))) {
      expiresAtMs = Date.parse(data.expires_at);
    } else {
      // Conservative fallback when GitHub omits expires_at; refresh margin still applies.
      expiresAtMs = currentMs() + 30 * 60 * 1000;
    }
    return { token, expiresAtMs };
  }

  async function getInstallationToken({
    appId,
    installationId,
    privateKeyPem,
    githubApiBaseUrl = DEFAULT_GITHUB_API_BASE_URL,
    timeoutMs,
  } = {}) {
    if (
      typeof appId !== 'string' ||
      typeof installationId !== 'string' ||
      typeof privateKeyPem !== 'string' ||
      !APP_ID_RE.test(appId.trim()) ||
      !APP_ID_RE.test(installationId.trim())
    ) {
      throw new Error('Invalid GitHub App configuration.');
    }
    const baseUrl = validateGitHubApiBaseUrl(githubApiBaseUrl);
    const cacheKey = `${appId.trim()}\0${installationId.trim()}\0${baseUrl}`;

    const cached = tokenCache.get(cacheKey);
    if (cached && cached.expiresAtMs - currentMs() >= TOKEN_REFRESH_MARGIN_MS) {
      return cached.token;
    }

    let inFlight = inFlightTokenRequests.get(cacheKey);
    if (!inFlight) {
      inFlight = exchangeInstallationToken({
        appId: appId.trim(),
        installationId: installationId.trim(),
        privateKeyPem,
        githubApiBaseUrl: baseUrl,
        timeoutMs,
      })
        .then((entry) => {
          tokenCache.set(cacheKey, entry);
          return entry;
        })
        .finally(() => {
          inFlightTokenRequests.delete(cacheKey);
        });
      inFlightTokenRequests.set(cacheKey, inFlight);
    }
    const entry = await inFlight;
    return entry.token;
  }

  return {
    getInstallationToken,
    getToken: getInstallationToken,
  };
}
