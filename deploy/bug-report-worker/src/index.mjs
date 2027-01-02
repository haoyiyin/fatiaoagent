/**
 * Cloudflare Workers entrypoint for the anonymous Fatiao Agent bug-report service.
 *
 * Pure Web Standards ESM. Accepts anonymous, login-free, email-free bug reports,
 * validates and scans them for sensitive content server-side, enforces native
 * Cloudflare `ratelimits` bindings plus isolate sliding-window safeguards, does
 * zero-database deduplication (isolate locks/caches + Cache API), and creates
 * GitHub Issues through a GitHub App installation token in the fixed repository
 * `haoyiyin/fatiaoagent`.
 */

import {
  FIXED_REPO,
  DEFAULT_GITHUB_API_BASE_URL,
  validateGitHubApiBaseUrl,
  parseGitHubAppConfig,
  createGitHubAppTokenProvider,
} from './githubApp.mjs';
import { scanSensitiveContent } from './sensitiveCheck.mjs';

export { FIXED_REPO };

export const SUBMIT_PATH = '/api/public/fatiaoagent/bug-reports';
export const HEALTH_PATH = '/healthz';

export const BUG_REPORT_LIMITS = Object.freeze({
  MAX_BODY_BYTES: 16384,
  TITLE_MIN: 5,
  TITLE_MAX: 120,
  STEPS_MIN: 10,
  STEPS_MAX: 2000,
  EXPECTED_MIN: 5,
  EXPECTED_MAX: 1000,
  ACTUAL_MIN: 5,
  ACTUAL_MAX: 1000,
  SUBMISSION_ID_RE: /^[a-zA-Z0-9_-]{16,64}$/,
  LOCALE_RE: /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?$/,
});

const ALLOWED_KEYS = new Set([
  'title',
  'steps',
  'expected',
  'actual',
  'confirmPublic',
  'clientSubmissionId',
  'locale',
  'website',
]);
const TITLE_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\r\n]/;
const BODY_CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/;
const USER_AGENT = 'fatiaoagent-feedback-worker/1.0';

const SUBMISSION_CACHE_TTL_MS = 3_600_000;
const CONTENT_HASH_TTL_MS = 600_000;
const MAX_CACHE_ENTRIES = 2000;
const DEFAULT_ISOLATE_IP_MAX_REQUESTS = 5;
const DEFAULT_ISOLATE_IP_WINDOW_MS = 60_000;
const DEFAULT_ISOLATE_GLOBAL_MAX_REQUESTS = 30;
const DEFAULT_ISOLATE_GLOBAL_WINDOW_MS = 60_000;
const ISSUE_TIMEOUT_MS = 10_000;

const MESSAGES = Object.freeze({
  NOT_CONFIGURED: 'Bug report service is not configured.',
  UNEXPECTED_FIELD: 'Unexpected field in request.',
  INVALID_SUBMISSION: 'Invalid submission.',
  CONFIRM_REQUIRED: 'Explicit public disclosure confirmation is required.',
  BODY_TOO_LARGE: 'Request body is too large.',
  INVALID_CONTENT_TYPE: 'Content-Type must be application/json.',
  INVALID_JSON: 'Invalid JSON request body.',
  SENSITIVE_CONTENT:
    'Sensitive information detected. Please remove keys, tokens, emails, or personal file paths before submitting.',
  DUPLICATE: 'A matching bug report was recently submitted.',
  RATE_LIMITED: 'Too many bug reports. Please try again later.',
  UPSTREAM_BUSY: 'Issue tracker is temporarily busy. Please try again later.',
  UPSTREAM_ERROR: 'Failed to submit bug report upstream. Please try again later.',
});

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function invalidResult(message, code = 'E_BUG_REPORT_INVALID_INPUT') {
  return { ok: false, status: 400, code, message };
}

function validateLongField(raw, label, min, max) {
  if (typeof raw !== 'string') {
    return { ok: false, message: `${label} is required.` };
  }
  const normalized = raw.replace(/\r\n/g, '\n');
  if (BODY_CONTROL_RE.test(normalized)) {
    return { ok: false, message: `${label} contains invalid characters.` };
  }
  const trimmed = normalized.trim();
  if (trimmed.length < min || trimmed.length > max) {
    return { ok: false, message: `${label} must be between ${min} and ${max} characters.` };
  }
  return { ok: true, value: trimmed };
}

export function validateBugReportPayload(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return invalidResult('Request body must be a JSON object.');
  }
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) {
    return invalidResult('Request body must be a plain JSON object.');
  }
  for (const key of Object.keys(input)) {
    if (!ALLOWED_KEYS.has(key)) {
      return invalidResult(MESSAGES.UNEXPECTED_FIELD);
    }
  }
  if (Object.prototype.hasOwnProperty.call(input, 'website') && input.website !== '') {
    return invalidResult(MESSAGES.INVALID_SUBMISSION);
  }
  if (input.confirmPublic !== true) {
    return invalidResult(MESSAGES.CONFIRM_REQUIRED, 'E_BUG_REPORT_CONFIRM_REQUIRED');
  }

  if (typeof input.title !== 'string') {
    return invalidResult('Title is required.');
  }
  if (TITLE_CONTROL_RE.test(input.title)) {
    return invalidResult('Title contains invalid characters.');
  }
  const title = input.title.trim();
  if (title.length < BUG_REPORT_LIMITS.TITLE_MIN || title.length > BUG_REPORT_LIMITS.TITLE_MAX) {
    return invalidResult(
      `Title must be between ${BUG_REPORT_LIMITS.TITLE_MIN} and ${BUG_REPORT_LIMITS.TITLE_MAX} characters.`
    );
  }

  const stepsCheck = validateLongField(
    input.steps,
    'Steps',
    BUG_REPORT_LIMITS.STEPS_MIN,
    BUG_REPORT_LIMITS.STEPS_MAX
  );
  if (!stepsCheck.ok) return invalidResult(stepsCheck.message);

  const expectedCheck = validateLongField(
    input.expected,
    'Expected result',
    BUG_REPORT_LIMITS.EXPECTED_MIN,
    BUG_REPORT_LIMITS.EXPECTED_MAX
  );
  if (!expectedCheck.ok) return invalidResult(expectedCheck.message);

  const actualCheck = validateLongField(
    input.actual,
    'Actual result',
    BUG_REPORT_LIMITS.ACTUAL_MIN,
    BUG_REPORT_LIMITS.ACTUAL_MAX
  );
  if (!actualCheck.ok) return invalidResult(actualCheck.message);

  if (
    typeof input.clientSubmissionId !== 'string' ||
    !BUG_REPORT_LIMITS.SUBMISSION_ID_RE.test(input.clientSubmissionId)
  ) {
    return invalidResult('Invalid clientSubmissionId.');
  }

  let locale = null;
  if (input.locale !== undefined) {
    if (typeof input.locale !== 'string' || !BUG_REPORT_LIMITS.LOCALE_RE.test(input.locale)) {
      return invalidResult('Invalid locale.');
    }
    locale = input.locale;
  }

  return {
    ok: true,
    value: {
      title,
      steps: stepsCheck.value,
      expected: expectedCheck.value,
      actual: actualCheck.value,
      clientSubmissionId: input.clientSubmissionId,
      locale,
    },
  };
}

export function formatGitHubIssueBody(report) {
  return [
    '### Steps to Reproduce',
    report.steps,
    '',
    '### Expected Result',
    report.expected,
    '',
    '### Actual Result',
    report.actual,
    '',
    '---',
    '_Submitted anonymously via Fatiao Agent in-app bug report form._',
  ].join('\n');
}

function isValidIpv4(value) {
  const parts = value.split('.');
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return false;
    if (Number(part) > 255) return false;
  }
  return true;
}

function isValidIpv6(value) {
  if (!value.includes(':') || value.includes('%')) return false;
  if (!/^[0-9a-fA-F:.]+$/.test(value)) return false;
  try {
    // WHATWG URL parses/validates IPv6 literals in both Node and workerd.
    new URL(`http://[${value}]/`);
    return true;
  } catch {
    return false;
  }
}

function isValidIp(value) {
  return isValidIpv4(value) || isValidIpv6(value);
}

function normalizeIp(value) {
  return value.includes(':') ? value.toLowerCase() : value;
}

export function extractClientIp(request, env) {
  const headers = request && request.headers;
  const cfIpRaw = headers && typeof headers.get === 'function' ? headers.get('cf-connecting-ip') : null;
  if (typeof cfIpRaw === 'string' && cfIpRaw.trim() !== '') {
    const cfIp = cfIpRaw.trim();
    return isValidIp(cfIp) ? normalizeIp(cfIp) : 'local-dev';
  }

  if (env && env.ALLOW_DEV_IP_HEADER === '1' && headers && typeof headers.get === 'function') {
    const forwarded = headers.get('x-forwarded-for');
    if (typeof forwarded === 'string' && forwarded.trim() !== '') {
      // Walk right-to-left: only the rightmost entry is appended by the single
      // trusted local proxy; the left side is caller-controlled.
      const parts = forwarded.split(',');
      for (let i = parts.length - 1; i >= 0; i -= 1) {
        let candidate = parts[i].trim();
        if (candidate.startsWith('"') && candidate.endsWith('"')) {
          candidate = candidate.slice(1, -1).trim();
        }
        if (candidate.startsWith('[') && candidate.endsWith(']')) {
          candidate = candidate.slice(1, -1);
        }
        if (candidate && isValidIp(candidate)) {
          return normalizeIp(candidate);
        }
      }
    }
  }
  return 'local-dev';
}

function isJsonContentType(value) {
  if (typeof value !== 'string') return false;
  return value.split(';', 1)[0].trim().toLowerCase() === 'application/json';
}

function parsePositiveInt(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const num = Number(raw);
  return Number.isSafeInteger(num) && num > 0 ? num : fallback;
}

function sha256HexBytes(bytes) {
  return crypto.subtle.digest('SHA-256', bytes).then((digest) => {
    const view = new Uint8Array(digest);
    let hex = '';
    for (let i = 0; i < view.length; i += 1) {
      hex += view[i].toString(16).padStart(2, '0');
    }
    return hex;
  });
}

function sha256HexString(value) {
  return sha256HexBytes(encoder.encode(value));
}

function normalizeForHash(text) {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

function setCacheEntry(map, key, entry, nowMs, maxEntries) {
  map.delete(key);
  map.set(key, entry);
  if (map.size <= maxEntries) return;
  for (const [entryKey, entryValue] of map) {
    if (entryValue.expiresAt <= nowMs) map.delete(entryKey);
  }
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function pruneTimestamps(timestamps, nowMs, windowMs) {
  let drop = 0;
  const cutoff = nowMs - windowMs;
  while (drop < timestamps.length && timestamps[drop] <= cutoff) drop += 1;
  if (drop > 0) timestamps.splice(0, drop);
}

function evaluateWindow(timestamps, nowMs, windowMs, maxRequests) {
  pruneTimestamps(timestamps, nowMs, windowMs);
  if (timestamps.length >= maxRequests) {
    const retryAfterMs = timestamps[0] + windowMs - nowMs;
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil(retryAfterMs / 1000)) };
  }
  return { allowed: true };
}

async function readLimitedBody(request, maxBytes) {
  const declaredLength = request.headers.get('content-length');
  if (declaredLength !== null) {
    const parsed = Number(declaredLength);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      return { tooLarge: true };
    }
  }
  if (!request.body) {
    return { tooLarge: false, text: '' };
  }
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Ignore cancel failure; request is rejected either way.
        }
        return { tooLarge: true };
      }
      chunks.push(value);
    }
  } catch {
    return { error: true };
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { tooLarge: false, text: decoder.decode(merged) };
}

function jsonResponse(payload, status, extraHeaders = {}) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  };
  return new Response(JSON.stringify(payload), { status, headers });
}

function rateLimitedResponse(retryAfterSec) {
  const sec = Math.max(1, Math.ceil(Number(retryAfterSec) || 1));
  return jsonResponse(
    {
      ok: false,
      code: 'E_BUG_REPORT_RATE_LIMITED',
      message: MESSAGES.RATE_LIMITED,
      retryAfterSec: sec,
    },
    429,
    { 'Retry-After': String(sec) }
  );
}

function outcomeErrorResponse(outcome) {
  const payload = {
    ok: false,
    code: outcome.code,
    message: outcome.message,
  };
  const headers = {};
  if (typeof outcome.retryAfterSec === 'number') {
    const sec = Math.max(1, Math.ceil(outcome.retryAfterSec));
    payload.retryAfterSec = sec;
    headers['Retry-After'] = String(sec);
  }
  return jsonResponse(payload, outcome.status, headers);
}

function upstreamErrorOutcome() {
  return {
    ok: false,
    status: 502,
    code: 'E_BUG_REPORT_UPSTREAM_ERROR',
    message: MESSAGES.UPSTREAM_ERROR,
  };
}

function isRateLimitZeroResponse(status, headers) {
  if (status === 429 || status === 503) return true;
  if (status === 403) {
    const remaining = headers.get('x-ratelimit-remaining');
    return remaining !== null && remaining.trim() === '0';
  }
  return false;
}

function computeRetryAfterSec(headers) {
  const retryAfter = headers.get('retry-after');
  if (retryAfter) {
    const sec = Number(retryAfter.trim());
    if (Number.isFinite(sec) && sec > 0) return Math.max(1, Math.ceil(sec));
    const parsedDate = Date.parse(retryAfter);
    if (!Number.isNaN(parsedDate)) {
      const delta = Math.ceil((parsedDate - Date.now()) / 1000);
      if (delta > 0) return delta;
    }
  }
  const reset = headers.get('x-ratelimit-reset');
  if (reset) {
    const resetSec = Number(reset.trim());
    if (Number.isFinite(resetSec)) {
      const delta = Math.ceil(resetSec - Math.floor(Date.now() / 1000));
      if (delta > 0) return delta;
    }
  }
  return null;
}

async function discardResponseBody(response) {
  try {
    if (response.body && typeof response.body.cancel === 'function') {
      await response.body.cancel();
    } else {
      await response.text();
    }
  } catch {
    // Upstream body intentionally discarded, never surfaced to clients.
  }
}

function isValidIssueReceipt(data) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return false;
  if (!Number.isInteger(data.number) || data.number <= 0) return false;
  if (typeof data.html_url !== 'string') return false;
  return data.html_url === `https://github.com/${FIXED_REPO}/issues/${data.number}`;
}

function parseCachedReceipt(data) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return null;
  if (!Number.isInteger(data.issueNumber) || data.issueNumber <= 0) return null;
  const expectedUrl = `https://github.com/${FIXED_REPO}/issues/${data.issueNumber}`;
  if (data.issueUrl !== expectedUrl) return null;
  return { issueNumber: data.issueNumber, issueUrl: data.issueUrl };
}

async function cacheGetResponse(cacheApi, url) {
  if (!cacheApi || typeof cacheApi.match !== 'function') return null;
  try {
    const response = await cacheApi.match(url);
    if (!response || response.ok === false) return null;
    return response;
  } catch {
    return null;
  }
}

async function cacheGetJson(cacheApi, url) {
  const response = await cacheGetResponse(cacheApi, url);
  if (!response) return null;
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function buildCacheResponse(payload, cacheControl) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': cacheControl,
    },
  });
}

export function createBugReportWorkerHandler(deps = {}) {
  const options = deps && typeof deps === 'object' ? deps : {};
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const hasExplicitCache = Object.prototype.hasOwnProperty.call(options, 'cache');
  // Resolve `caches.default` lazily inside request handling: workerd and Node
  // test harnesses may expose the global only after the module/handler loads.
  // An explicit `deps.cache` (including `null`) still wins for tests.
  const resolveCacheApi = () => {
    if (hasExplicitCache) return options.cache;
    const caches = globalThis.caches;
    if (caches && typeof caches === 'object' && caches.default) {
      return caches.default;
    }
    return null;
  };

  const tokenProvider = createGitHubAppTokenProvider({ fetchImpl, nowMs: now });

  const submissionCache = new Map();
  const inFlightSubmissions = new Map();
  const contentHashes = new Map();
  const inFlightContentHashes = new Set();
  const ipBuckets = new Map();
  const globalTimestamps = [];
  let lastIpMapPruneAt = 0;

  const pruneIpBucketsIfNeeded = (nowMs, ipWindowMs) => {
    if (ipBuckets.size < 1000 && nowMs - lastIpMapPruneAt < 60_000) return;
    lastIpMapPruneAt = nowMs;
    for (const [ip, timestamps] of ipBuckets) {
      pruneTimestamps(timestamps, nowMs, ipWindowMs);
      if (timestamps.length === 0) ipBuckets.delete(ip);
    }
    while (ipBuckets.size > 5000) {
      const oldest = ipBuckets.keys().next().value;
      if (oldest === undefined) break;
      ipBuckets.delete(oldest);
    }
  };

  async function callGitHubIssue({
    githubApiBaseUrl,
    installationToken,
    title,
    body,
    timeoutMs,
  }) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    try {
      let response;
      try {
        response = await fetchImpl(`${githubApiBaseUrl}/repos/${FIXED_REPO}/issues`, {
          method: 'POST',
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${installationToken}`,
            'X-GitHub-Api-Version': '2022-11-28',
            'Content-Type': 'application/json',
            'User-Agent': USER_AGENT,
          },
          body: JSON.stringify({ title, body, labels: ['bug'] }),
          signal: controller.signal,
        });
      } catch {
        return upstreamErrorOutcome();
      }

      const status = response.status;
      if (isRateLimitZeroResponse(status, response.headers)) {
        await discardResponseBody(response);
        const retryAfterSec = computeRetryAfterSec(response.headers);
        return {
          ok: false,
          status: 503,
          code: 'E_BUG_REPORT_UNAVAILABLE',
          message: MESSAGES.UPSTREAM_BUSY,
          ...(typeof retryAfterSec === 'number' ? { retryAfterSec } : {}),
        };
      }
      if (status !== 201 && status !== 200) {
        await discardResponseBody(response);
        return upstreamErrorOutcome();
      }

      let data;
      try {
        data = await response.json();
      } catch {
        return upstreamErrorOutcome();
      }
      if (!isValidIssueReceipt(data)) {
        return upstreamErrorOutcome();
      }
      return { ok: true, issueNumber: data.number, issueUrl: data.html_url };
    } catch {
      return upstreamErrorOutcome();
    } finally {
      clearTimeout(timer);
    }
  }

  return async function bugReportWorkerFetch(request, env = {}, ctx = undefined) {
    const cacheApi = resolveCacheApi();
    let pathname;
    try {
      pathname = new URL(request.url || '/', 'https://worker.local').pathname;
    } catch {
      return jsonResponse(
        { ok: false, code: 'E_BUG_REPORT_INVALID_INPUT', message: 'Invalid request URL.' },
        400
      );
    }
    const method = (request.method || 'GET').toUpperCase();

    if (pathname === HEALTH_PATH) {
      if (method !== 'GET') {
        return jsonResponse(
          { ok: false, code: 'E_BUG_REPORT_INVALID_INPUT', message: 'Method not allowed.' },
          405,
          { Allow: 'GET' }
        );
      }
      const config = parseGitHubAppConfig(env);
      let apiBaseUrlValid = true;
      try {
        validateGitHubApiBaseUrl(
          env && env.GITHUB_API_BASE_URL !== undefined
            ? env.GITHUB_API_BASE_URL
            : DEFAULT_GITHUB_API_BASE_URL
        );
      } catch {
        apiBaseUrlValid = false;
      }
      const hasIpLimiter = Boolean(env && env.BUG_REPORT_IP_LIMITER && env.BUG_REPORT_IP_LIMITER.limit);
      const hasGlobalLimiter = Boolean(
        env && env.BUG_REPORT_GLOBAL_LIMITER && env.BUG_REPORT_GLOBAL_LIMITER.limit
      );
      return jsonResponse(
        {
          ok: true,
          configured: config.configured && apiBaseUrlValid,
          authMode: 'github_app',
          repo: FIXED_REPO,
          rateLimitBinding: { ip: hasIpLimiter, global: hasGlobalLimiter },
        },
        200
      );
    }

    if (pathname !== SUBMIT_PATH) {
      return jsonResponse(
        { ok: false, code: 'E_BUG_REPORT_INVALID_INPUT', message: 'Not found.' },
        404
      );
    }

    if (method !== 'POST') {
      return jsonResponse(
        { ok: false, code: 'E_BUG_REPORT_INVALID_INPUT', message: 'Method not allowed.' },
        405,
        { Allow: 'POST' }
      );
    }

    if (!isJsonContentType(request.headers.get('content-type'))) {
      return jsonResponse(
        {
          ok: false,
          code: 'E_BUG_REPORT_INVALID_INPUT',
          message: MESSAGES.INVALID_CONTENT_TYPE,
        },
        415
      );
    }

    const appConfig = parseGitHubAppConfig(env);
    let githubApiBaseUrl;
    try {
      githubApiBaseUrl = validateGitHubApiBaseUrl(
        env && env.GITHUB_API_BASE_URL !== undefined
          ? env.GITHUB_API_BASE_URL
          : DEFAULT_GITHUB_API_BASE_URL
      );
    } catch {
      githubApiBaseUrl = null;
    }
    if (!appConfig.configured || !githubApiBaseUrl) {
      return jsonResponse(
        { ok: false, code: 'E_BUG_REPORT_UNAVAILABLE', message: MESSAGES.NOT_CONFIGURED },
        503
      );
    }

    const bodyResult = await readLimitedBody(request, BUG_REPORT_LIMITS.MAX_BODY_BYTES);
    if (bodyResult.tooLarge) {
      return jsonResponse(
        {
          ok: false,
          code: 'E_BUG_REPORT_INVALID_INPUT',
          message: MESSAGES.BODY_TOO_LARGE,
        },
        413
      );
    }
    if (bodyResult.error) {
      return jsonResponse(
        {
          ok: false,
          code: 'E_BUG_REPORT_INVALID_INPUT',
          message: 'Failed to read request body.',
        },
        400
      );
    }

    let parsed;
    try {
      parsed = JSON.parse(bodyResult.text);
    } catch {
      return jsonResponse(
        {
          ok: false,
          code: 'E_BUG_REPORT_INVALID_INPUT',
          message: MESSAGES.INVALID_JSON,
        },
        400
      );
    }

    const validation = validateBugReportPayload(parsed);
    if (!validation.ok) {
      return jsonResponse(
        { ok: false, code: validation.code, message: validation.message },
        validation.status
      );
    }
    const report = validation.value;
    const nowMs = now();

    // Per-IP quota is consumed only after schema validation, and before the
    // sensitive-content check, so trivial floods are stopped at the edge while
    // a legitimate user still has retries to scrub and resubmit.
    const clientIp = extractClientIp(request, env);
    const ipRetryAfterSec = parsePositiveInt(
      env && env.IP_RATE_LIMIT_PERIOD_SEC,
      60
    );
    if (env && env.BUG_REPORT_IP_LIMITER && typeof env.BUG_REPORT_IP_LIMITER.limit === 'function') {
      let result;
      try {
        result = await env.BUG_REPORT_IP_LIMITER.limit({ key: `ip:${clientIp}` });
      } catch {
        return jsonResponse(
          { ok: false, code: 'E_BUG_REPORT_UNAVAILABLE', message: MESSAGES.NOT_CONFIGURED },
          503
        );
      }
      if (!result || !result.success) {
        return rateLimitedResponse(ipRetryAfterSec);
      }
    }

    const isolateIpMax = parsePositiveInt(
      env && env.ISOLATE_IP_MAX_REQUESTS,
      DEFAULT_ISOLATE_IP_MAX_REQUESTS
    );
    const isolateIpWindowMs = parsePositiveInt(
      env && env.ISOLATE_IP_WINDOW_MS,
      DEFAULT_ISOLATE_IP_WINDOW_MS
    );
    pruneIpBucketsIfNeeded(nowMs, isolateIpWindowMs);
    let ipTimestamps = ipBuckets.get(clientIp);
    if (!ipTimestamps) {
      ipTimestamps = [];
      ipBuckets.set(clientIp, ipTimestamps);
    }
    const ipWindowEval = evaluateWindow(
      ipTimestamps,
      nowMs,
      isolateIpWindowMs,
      isolateIpMax
    );
    if (!ipWindowEval.allowed) {
      return rateLimitedResponse(ipWindowEval.retryAfterSec);
    }
    ipTimestamps.push(nowMs);

    const scan = scanSensitiveContent(report);
    if (!scan.ok) {
      return jsonResponse(
        {
          ok: false,
          code: 'E_BUG_REPORT_SENSITIVE_CONTENT',
          message: MESSAGES.SENSITIVE_CONTENT,
          categories: scan.categories,
        },
        422
      );
    }

    const submissionKeyHash = await sha256HexString(report.clientSubmissionId);
    const contentHash = await sha256HexString(
      [
        normalizeForHash(report.title),
        normalizeForHash(report.steps),
        normalizeForHash(report.expected),
        normalizeForHash(report.actual),
      ].join('\0')
    );

    const cachedSubmission = submissionCache.get(report.clientSubmissionId);
    if (cachedSubmission) {
      if (cachedSubmission.expiresAt > nowMs) {
        return jsonResponse(
          {
            ok: true,
            issueNumber: cachedSubmission.issueNumber,
            issueUrl: cachedSubmission.issueUrl,
            deduplicated: true,
          },
          200
        );
      }
      submissionCache.delete(report.clientSubmissionId);
    }

    const existingFlight = inFlightSubmissions.get(report.clientSubmissionId);
    if (existingFlight) {
      const outcome = await existingFlight;
      if (outcome.ok) {
        return jsonResponse(
          {
            ok: true,
            issueNumber: outcome.issueNumber,
            issueUrl: outcome.issueUrl,
            deduplicated: true,
          },
          200
        );
      }
      return outcomeErrorResponse(outcome);
    }

    const cacheSubmissionUrl = `https://bug-report-dedupe.internal/sub/${submissionKeyHash}`;
    const cachedSubmissionRemote = await cacheGetJson(cacheApi, cacheSubmissionUrl);
    const remoteReceipt = parseCachedReceipt(cachedSubmissionRemote);
    if (remoteReceipt) {
      setCacheEntry(
        submissionCache,
        report.clientSubmissionId,
        {
          issueNumber: remoteReceipt.issueNumber,
          issueUrl: remoteReceipt.issueUrl,
          expiresAt: nowMs + SUBMISSION_CACHE_TTL_MS,
        },
        nowMs,
        MAX_CACHE_ENTRIES
      );
      return jsonResponse(
        {
          ok: true,
          issueNumber: remoteReceipt.issueNumber,
          issueUrl: remoteReceipt.issueUrl,
          deduplicated: true,
        },
        200
      );
    }

    const priorContent = contentHashes.get(contentHash);
    if (priorContent) {
      if (priorContent.expiresAt <= nowMs) {
        contentHashes.delete(contentHash);
      } else {
        return jsonResponse(
          { ok: false, code: 'E_BUG_REPORT_DUPLICATE', message: MESSAGES.DUPLICATE },
          409
        );
      }
    }
    if (inFlightContentHashes.has(contentHash)) {
      return jsonResponse(
        { ok: false, code: 'E_BUG_REPORT_DUPLICATE', message: MESSAGES.DUPLICATE },
        409
      );
    }
    const cacheContentUrl = `https://bug-report-dedupe.internal/content/${contentHash}`;
    const cachedContentResponse = await cacheGetResponse(cacheApi, cacheContentUrl);
    if (cachedContentResponse) {
      let cachedContentMarker = null;
      try {
        cachedContentMarker = await cachedContentResponse.json();
      } catch {
        cachedContentMarker = null;
      }
      setCacheEntry(
        contentHashes,
        contentHash,
        {
          clientSubmissionId:
            cachedContentMarker &&
            typeof cachedContentMarker === 'object' &&
            typeof cachedContentMarker.clientSubmissionId === 'string'
              ? cachedContentMarker.clientSubmissionId
              : '',
          expiresAt: nowMs + CONTENT_HASH_TTL_MS,
        },
        nowMs,
        MAX_CACHE_ENTRIES
      );
      return jsonResponse(
        { ok: false, code: 'E_BUG_REPORT_DUPLICATE', message: MESSAGES.DUPLICATE },
        409
      );
    }

    const globalRetryAfterSec = parsePositiveInt(
      env && env.GLOBAL_RATE_LIMIT_PERIOD_SEC,
      60
    );
    if (
      env &&
      env.BUG_REPORT_GLOBAL_LIMITER &&
      typeof env.BUG_REPORT_GLOBAL_LIMITER.limit === 'function'
    ) {
      let result;
      try {
        result = await env.BUG_REPORT_GLOBAL_LIMITER.limit({ key: 'global:bug-reports' });
      } catch {
        return jsonResponse(
          { ok: false, code: 'E_BUG_REPORT_UNAVAILABLE', message: MESSAGES.NOT_CONFIGURED },
          503
        );
      }
      if (!result || !result.success) {
        return rateLimitedResponse(globalRetryAfterSec);
      }
    }
    const isolateGlobalMax = parsePositiveInt(
      env && env.ISOLATE_GLOBAL_MAX_REQUESTS,
      DEFAULT_ISOLATE_GLOBAL_MAX_REQUESTS
    );
    const isolateGlobalWindowMs = parsePositiveInt(
      env && env.ISOLATE_GLOBAL_WINDOW_MS,
      DEFAULT_ISOLATE_GLOBAL_WINDOW_MS
    );
    const globalEval = evaluateWindow(
      globalTimestamps,
      nowMs,
      isolateGlobalWindowMs,
      isolateGlobalMax
    );
    if (!globalEval.allowed) {
      return rateLimitedResponse(globalEval.retryAfterSec);
    }
    globalTimestamps.push(nowMs);

    // Re-check isolate dedupe state after the async Cache API / native global
    // limiter awaits. Without this second synchronous pass, two concurrent
    // requests with the same content (or same submission id) could both pass
    // the earlier checks while the other is suspended and both create Issues.
    const cachedSubmissionAfterLimit = submissionCache.get(report.clientSubmissionId);
    if (cachedSubmissionAfterLimit) {
      if (cachedSubmissionAfterLimit.expiresAt > nowMs) {
        return jsonResponse(
          {
            ok: true,
            issueNumber: cachedSubmissionAfterLimit.issueNumber,
            issueUrl: cachedSubmissionAfterLimit.issueUrl,
            deduplicated: true,
          },
          200
        );
      }
      submissionCache.delete(report.clientSubmissionId);
    }
    const existingFlightAfterLimit = inFlightSubmissions.get(report.clientSubmissionId);
    if (existingFlightAfterLimit) {
      const outcome = await existingFlightAfterLimit;
      if (outcome.ok) {
        return jsonResponse(
          {
            ok: true,
            issueNumber: outcome.issueNumber,
            issueUrl: outcome.issueUrl,
            deduplicated: true,
          },
          200
        );
      }
      return outcomeErrorResponse(outcome);
    }
    const priorContentAfterLimit = contentHashes.get(contentHash);
    if (priorContentAfterLimit) {
      if (priorContentAfterLimit.expiresAt <= nowMs) {
        contentHashes.delete(contentHash);
      } else {
        return jsonResponse(
          { ok: false, code: 'E_BUG_REPORT_DUPLICATE', message: MESSAGES.DUPLICATE },
          409
        );
      }
    }
    if (inFlightContentHashes.has(contentHash)) {
      return jsonResponse(
        { ok: false, code: 'E_BUG_REPORT_DUPLICATE', message: MESSAGES.DUPLICATE },
        409
      );
    }

    const issueTitle = report.title;
    const issueBody = formatGitHubIssueBody(report);

    // Claim both in-flight locks synchronously before awaiting any async work.
    inFlightContentHashes.add(contentHash);
    const submissionPromise = (async () => {
      try {
        let installationToken;
        try {
          installationToken = await tokenProvider.getInstallationToken({
            appId: appConfig.appId,
            installationId: appConfig.installationId,
            privateKeyPem: appConfig.privateKeyPem,
            githubApiBaseUrl,
          });
        } catch {
          return upstreamErrorOutcome();
        }

        const result = await callGitHubIssue({
          githubApiBaseUrl,
          installationToken,
          title: issueTitle,
          body: issueBody,
          timeoutMs: ISSUE_TIMEOUT_MS,
        });

        if (result.ok) {
          const completedAt = now();
          setCacheEntry(
            submissionCache,
            report.clientSubmissionId,
            {
              issueNumber: result.issueNumber,
              issueUrl: result.issueUrl,
              expiresAt: completedAt + SUBMISSION_CACHE_TTL_MS,
            },
            completedAt,
            MAX_CACHE_ENTRIES
          );
          setCacheEntry(
            contentHashes,
            contentHash,
            {
              clientSubmissionId: report.clientSubmissionId,
              expiresAt: completedAt + CONTENT_HASH_TTL_MS,
            },
            completedAt,
            MAX_CACHE_ENTRIES
          );

          if (cacheApi && typeof cacheApi.put === 'function') {
            const writeSub = cacheApi
              .put(
                cacheSubmissionUrl,
                buildCacheResponse(
                  {
                    v: 1,
                    kind: 'submission',
                    issueNumber: result.issueNumber,
                    issueUrl: result.issueUrl,
                  },
                  'public, max-age=3600'
                )
              )
              .catch(() => {});
            const writeContent = cacheApi
              .put(
                cacheContentUrl,
                buildCacheResponse(
                  {
                    v: 1,
                    kind: 'content',
                    clientSubmissionId: report.clientSubmissionId,
                  },
                  'public, max-age=600'
                )
              )
              .catch(() => {});
            const writes = Promise.all([writeSub, writeContent]).catch(() => {});
            if (ctx && typeof ctx.waitUntil === 'function') {
              try {
                ctx.waitUntil(writes);
              } catch {
                // If waitUntil fails, fall back to awaiting below.
                await writes;
              }
            } else {
              await writes;
            }
          }
          return {
            ok: true,
            issueNumber: result.issueNumber,
            issueUrl: result.issueUrl,
          };
        }
        return result;
      } catch {
        return upstreamErrorOutcome();
      } finally {
        inFlightSubmissions.delete(report.clientSubmissionId);
        inFlightContentHashes.delete(contentHash);
      }
    })();
    inFlightSubmissions.set(report.clientSubmissionId, submissionPromise);

    const outcome = await submissionPromise;
    if (outcome.ok) {
      return jsonResponse(
        {
          ok: true,
          issueNumber: outcome.issueNumber,
          issueUrl: outcome.issueUrl,
          deduplicated: false,
        },
        201
      );
    }
    return outcomeErrorResponse(outcome);
  };
}

const defaultHandler = createBugReportWorkerHandler();

export default {
  async fetch(request, env, ctx) {
    return defaultHandler(request, env, ctx);
  },
};
