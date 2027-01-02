import http from 'node:http';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';

export const FIXED_REPO = 'haoyiyin/fatiaoagent';
export const DEFAULT_GITHUB_API_BASE_URL = 'https://api.github.com';
export const HEALTH_PATH = '/healthz';
export const SUBMIT_PATH = '/api/public/fatiaoagent/bug-reports';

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

const REPO_RE = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/;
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
const LOOPBACK_HTTP_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const TITLE_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\r\n]/;
const BODY_CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/;

const MESSAGES = Object.freeze({
  NOT_CONFIGURED: 'Bug report service is not configured.',
  UNEXPECTED_FIELD: 'Unexpected field in request.',
  INVALID_SUBMISSION: 'Invalid submission.',
  CONFIRM_REQUIRED: 'Explicit public disclosure confirmation is required.',
  BODY_TOO_LARGE: 'Request body is too large.',
  INVALID_CONTENT_TYPE: 'Content-Type must be application/json.',
  INVALID_JSON: 'Invalid JSON request body.',
  DUPLICATE: 'A matching bug report was recently submitted.',
  RATE_LIMITED: 'Too many bug reports. Please try again later.',
  UPSTREAM_BUSY: 'Issue tracker is temporarily busy. Please try again later.',
  UPSTREAM_ERROR: 'Failed to submit bug report upstream. Please try again later.',
});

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
    // Any HTTPS origin is acceptable for a GitHub-compatible API endpoint.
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
  if (
    title.length < BUG_REPORT_LIMITS.TITLE_MIN ||
    title.length > BUG_REPORT_LIMITS.TITLE_MAX
  ) {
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

function isJsonContentType(value) {
  if (typeof value !== 'string') return false;
  const mediaType = value.split(';', 1)[0].trim().toLowerCase();
  return mediaType === 'application/json';
}

function getClientIp(req, trustProxy) {
  if (trustProxy) {
    const header = req.headers['x-forwarded-for'];
    const raw = Array.isArray(header) ? header.join(',') : header;
    if (typeof raw === 'string') {
      // Right-to-left: the RIGHTMOST entry was appended by the single trusted
      // local reverse proxy, so it is the only hop an anonymous caller cannot
      // forge. Walking left-to-right would let a caller rotate a spoofed
      // leftmost value and land in a fresh per-IP rate-limit bucket on every
      // request, defeating the limiter entirely.
      const parts = raw.split(',');
      for (let i = parts.length - 1; i >= 0; i -= 1) {
        let candidate = parts[i].trim().replace(/^"|"$/g, '');
        if (candidate.startsWith('[') && candidate.endsWith(']')) {
          candidate = candidate.slice(1, -1);
        }
        if (candidate && isIP(candidate) !== 0) {
          return candidate;
        }
      }
    }
  }
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function readLimitedBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
    };
    const onData = (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        cleanup();
        req.on('error', () => {});
        req.resume();
        resolve({ tooLarge: true });
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ tooLarge: false, buffer: Buffer.concat(chunks) });
    };
    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  };
  res.writeHead(status, headers);
  res.end(body);
}

function sendRateLimited(res, retryAfterSec) {
  const sec = Math.max(1, Math.ceil(Number(retryAfterSec) || 1));
  sendJson(
    res,
    429,
    {
      ok: false,
      code: 'E_BUG_REPORT_RATE_LIMITED',
      message: MESSAGES.RATE_LIMITED,
      retryAfterSec: sec,
    },
    { 'Retry-After': String(sec) }
  );
}

function sendOutcomeError(res, outcome) {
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
  sendJson(res, outcome.status, payload, headers);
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

function computeContentHash(report) {
  const normalize = (text) => text.toLowerCase().replace(/\s+/g, ' ');
  const payload = [
    normalize(report.title),
    normalize(report.steps),
    normalize(report.expected),
    normalize(report.actual),
  ].join('\0');
  return createHash('sha256').update(payload, 'utf8').digest('hex');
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

function upstreamErrorResult() {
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

function computeRetryAfterSec(headers, status) {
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
  return status === 429 ? 60 : 60;
}

async function discardResponseBody(response) {
  try {
    if (response.body && typeof response.body.cancel === 'function') {
      await response.body.cancel();
    } else {
      await response.text();
    }
  } catch {
    // Upstream body is intentionally discarded; never surface it to clients.
  }
}

function isValidIssueReceipt(data, repo) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return false;
  if (!Number.isInteger(data.number) || data.number <= 0) return false;
  if (typeof data.html_url !== 'string') return false;
  // Exact equality: a prefix match would accept a mismatched issue number, a
  // trailing path segment, or a `?query` / `#fragment` suffix (for example
  // `.../issues/9?evil=1`), handing the renderer a receipt that is not the
  // issue the relay actually created.
  return data.html_url === `https://github.com/${repo}/issues/${data.number}`;
}

async function callGitHub({ repo, githubApiBaseUrl, githubToken, title, body, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    let response;
    try {
      response = await fetch(`${githubApiBaseUrl}/repos/${repo}/issues`, {
        method: 'POST',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${githubToken}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json',
          'User-Agent': 'fatiaoagent-bug-report-relay/1.0',
        },
        body: JSON.stringify({ title, body, labels: ['bug'] }),
        signal: controller.signal,
      });
    } catch {
      return upstreamErrorResult();
    }

    const status = response.status;
    if (isRateLimitZeroResponse(status, response.headers)) {
      await discardResponseBody(response);
      const retryAfterSec = computeRetryAfterSec(response.headers, status);
      return {
        ok: false,
        status: 503,
        code: 'E_BUG_REPORT_UNAVAILABLE',
        message: MESSAGES.UPSTREAM_BUSY,
        retryAfterSec,
      };
    }
    if (status !== 201 && status !== 200) {
      await discardResponseBody(response);
      return upstreamErrorResult();
    }

    let data;
    try {
      data = await response.json();
    } catch {
      return upstreamErrorResult();
    }
    if (!isValidIssueReceipt(data, repo)) {
      return upstreamErrorResult();
    }
    return { ok: true, issueNumber: data.number, issueUrl: data.html_url };
  } catch {
    return upstreamErrorResult();
  } finally {
    clearTimeout(timer);
  }
}

function requirePositiveNumber(value, fallback, name) {
  const resolved = value === undefined ? fallback : value;
  if (typeof resolved !== 'number' || !Number.isFinite(resolved) || resolved <= 0) {
    throw new Error(`Invalid ${name} configuration.`);
  }
  return resolved;
}

function requirePositiveInteger(value, fallback, name) {
  const resolved = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(resolved) || resolved <= 0) {
    throw new Error(`Invalid ${name} configuration.`);
  }
  return resolved;
}

export function createBugReportRelayHandler(config = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  const githubToken = typeof cfg.githubToken === 'string' ? cfg.githubToken.trim() : '';
  const repo = cfg.repo === undefined ? FIXED_REPO : cfg.repo;
  if (typeof repo !== 'string' || !REPO_RE.test(repo)) {
    throw new Error('Invalid repository configuration.');
  }
  const githubApiBaseUrl = validateGitHubApiBaseUrl(
    cfg.githubApiBaseUrl === undefined ? DEFAULT_GITHUB_API_BASE_URL : cfg.githubApiBaseUrl
  );
  const trustProxy = cfg.trustProxy === true;
  const now = typeof cfg.now === 'function' ? cfg.now : () => Date.now();

  const ipWindowMs = requirePositiveNumber(cfg.ipWindowMs, 600_000, 'ipWindowMs');
  const ipMaxRequests = requirePositiveInteger(cfg.ipMaxRequests, 5, 'ipMaxRequests');
  const ipDailyWindowMs = requirePositiveNumber(cfg.ipDailyWindowMs, 86_400_000, 'ipDailyWindowMs');
  const ipDailyMaxRequests = requirePositiveInteger(
    cfg.ipDailyMaxRequests,
    15,
    'ipDailyMaxRequests'
  );
  const globalWindowMs = requirePositiveNumber(cfg.globalWindowMs, 3_600_000, 'globalWindowMs');
  const globalMaxRequests = requirePositiveInteger(
    cfg.globalMaxRequests,
    60,
    'globalMaxRequests'
  );
  const submissionCacheTtlMs = requirePositiveNumber(
    cfg.submissionCacheTtlMs,
    3_600_000,
    'submissionCacheTtlMs'
  );
  const contentHashTtlMs = requirePositiveNumber(
    cfg.contentHashTtlMs,
    600_000,
    'contentHashTtlMs'
  );
  const upstreamTimeoutMs = requirePositiveNumber(
    cfg.upstreamTimeoutMs,
    12_000,
    'upstreamTimeoutMs'
  );
  const maxCacheEntries = requirePositiveInteger(cfg.maxCacheEntries, 2000, 'maxCacheEntries');

  const submissionCache = new Map();
  const inFlightSubmissions = new Map();
  const contentHashes = new Map();
  // Content hashes with a GitHub call currently in progress. Without this, two
  // concurrent submissions with different submission ids (e.g. two tabs, or a
  // double-tap that generated two ids) both pass the `contentHash` check before
  // either settles, and the user files the same issue twice.
  const inFlightContentHashes = new Set();
  const ipBuckets = new Map();
  const globalTimestamps = [];
  let lastIpMapPruneAt = 0;

  const pruneIpBucketsIfNeeded = (nowMs) => {
    if (ipBuckets.size < 1000 && nowMs - lastIpMapPruneAt < 60_000) return;
    lastIpMapPruneAt = nowMs;
    for (const [ip, record] of ipBuckets) {
      pruneTimestamps(record.burst, nowMs, ipWindowMs);
      pruneTimestamps(record.daily, nowMs, ipDailyWindowMs);
      if (record.burst.length === 0 && record.daily.length === 0) {
        ipBuckets.delete(ip);
      }
    }
    while (ipBuckets.size > 5000) {
      const oldest = ipBuckets.keys().next().value;
      if (oldest === undefined) break;
      ipBuckets.delete(oldest);
    }
  };

  return async function bugReportRelayHandler(req, res) {
    let pathname;
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      sendJson(res, 400, {
        ok: false,
        code: 'E_BUG_REPORT_INVALID_INPUT',
        message: 'Invalid request URL.',
      });
      return;
    }
    const method = (req.method || '').toUpperCase();

    if (pathname === HEALTH_PATH) {
      if (method !== 'GET') {
        sendJson(
          res,
          405,
          {
            ok: false,
            code: 'E_BUG_REPORT_INVALID_INPUT',
            message: 'Method not allowed.',
          },
          { Allow: 'GET' }
        );
        return;
      }
      sendJson(res, 200, { ok: true, configured: githubToken.length > 0 });
      return;
    }

    if (pathname !== SUBMIT_PATH) {
      sendJson(res, 404, {
        ok: false,
        code: 'E_BUG_REPORT_INVALID_INPUT',
        message: 'Not found.',
      });
      return;
    }

    if (method !== 'POST') {
      sendJson(
        res,
        405,
        {
          ok: false,
          code: 'E_BUG_REPORT_INVALID_INPUT',
          message: 'Method not allowed.',
        },
        { Allow: 'POST' }
      );
      return;
    }

    if (!isJsonContentType(req.headers['content-type'])) {
      req.resume();
      sendJson(res, 415, {
        ok: false,
        code: 'E_BUG_REPORT_INVALID_INPUT',
        message: MESSAGES.INVALID_CONTENT_TYPE,
      });
      return;
    }

    if (!githubToken) {
      req.resume();
      sendJson(res, 503, {
        ok: false,
        code: 'E_BUG_REPORT_UNAVAILABLE',
        message: MESSAGES.NOT_CONFIGURED,
      });
      return;
    }

    const declaredLength = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > BUG_REPORT_LIMITS.MAX_BODY_BYTES) {
      req.resume();
      sendJson(res, 413, {
        ok: false,
        code: 'E_BUG_REPORT_INVALID_INPUT',
        message: MESSAGES.BODY_TOO_LARGE,
      });
      return;
    }

    let bodyBuffer;
    try {
      const readResult = await readLimitedBody(req, BUG_REPORT_LIMITS.MAX_BODY_BYTES);
      if (readResult.tooLarge) {
        sendJson(res, 413, {
          ok: false,
          code: 'E_BUG_REPORT_INVALID_INPUT',
          message: MESSAGES.BODY_TOO_LARGE,
        });
        return;
      }
      bodyBuffer = readResult.buffer;
    } catch {
      sendJson(res, 400, {
        ok: false,
        code: 'E_BUG_REPORT_INVALID_INPUT',
        message: 'Failed to read request body.',
      });
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(bodyBuffer.toString('utf8'));
    } catch {
      sendJson(res, 400, {
        ok: false,
        code: 'E_BUG_REPORT_INVALID_INPUT',
        message: MESSAGES.INVALID_JSON,
      });
      return;
    }

    const validation = validateBugReportPayload(parsed);
    if (!validation.ok) {
      sendJson(res, validation.status, {
        ok: false,
        code: validation.code,
        message: validation.message,
      });
      return;
    }
    const report = validation.value;
    const nowMs = now();
    const clientIp = getClientIp(req, trustProxy);

    pruneIpBucketsIfNeeded(nowMs);
    let ipRecord = ipBuckets.get(clientIp);
    if (!ipRecord) {
      ipRecord = { burst: [], daily: [] };
      ipBuckets.set(clientIp, ipRecord);
    }

    const burstEval = evaluateWindow(ipRecord.burst, nowMs, ipWindowMs, ipMaxRequests);
    if (!burstEval.allowed) {
      sendRateLimited(res, burstEval.retryAfterSec);
      return;
    }
    ipRecord.burst.push(nowMs);

    const cached = submissionCache.get(report.clientSubmissionId);
    if (cached) {
      if (cached.expiresAt > nowMs) {
        sendJson(res, 200, {
          ok: true,
          issueNumber: cached.issueNumber,
          issueUrl: cached.issueUrl,
          deduplicated: true,
        });
        return;
      }
      submissionCache.delete(report.clientSubmissionId);
    }

    const existingFlight = inFlightSubmissions.get(report.clientSubmissionId);
    if (existingFlight) {
      const outcome = await existingFlight;
      if (outcome.ok) {
        sendJson(res, 200, {
          ok: true,
          issueNumber: outcome.issueNumber,
          issueUrl: outcome.issueUrl,
          deduplicated: true,
        });
      } else {
        sendOutcomeError(res, outcome);
      }
      return;
    }

    const contentHash = computeContentHash(report);
    const priorContent = contentHashes.get(contentHash);
    if (priorContent) {
      if (priorContent.expiresAt <= nowMs) {
        contentHashes.delete(contentHash);
      } else if (priorContent.clientSubmissionId !== report.clientSubmissionId) {
        sendJson(res, 409, {
          ok: false,
          code: 'E_BUG_REPORT_DUPLICATE',
          message: MESSAGES.DUPLICATE,
        });
        return;
      }
    }
    // Same content already in flight under a different submission id: answer
    // 409 immediately instead of racing a second GitHub create. The message is
    // the generic duplicate text — the in-flight receipt (if any) is never leaked.
    if (inFlightContentHashes.has(contentHash)) {
      sendJson(res, 409, {
        ok: false,
        code: 'E_BUG_REPORT_DUPLICATE',
        message: MESSAGES.DUPLICATE,
      });
      return;
    }

    const dailyEval = evaluateWindow(ipRecord.daily, nowMs, ipDailyWindowMs, ipDailyMaxRequests);
    if (!dailyEval.allowed) {
      sendRateLimited(res, dailyEval.retryAfterSec);
      return;
    }
    const globalEval = evaluateWindow(globalTimestamps, nowMs, globalWindowMs, globalMaxRequests);
    if (!globalEval.allowed) {
      sendRateLimited(res, globalEval.retryAfterSec);
      return;
    }
    ipRecord.daily.push(nowMs);
    globalTimestamps.push(nowMs);

    const issueTitle = report.title;
    const issueBody = formatGitHubIssueBody(report);
    // Claim the content hash while the upstream call is in flight. Claimed
    // synchronously (before the promise object exists) so no concurrent request
    // can slip past the check above.
    inFlightContentHashes.add(contentHash);
    const submissionPromise = (async () => {
      try {
        const result = await callGitHub({
          repo,
          githubApiBaseUrl,
          githubToken,
          title: issueTitle,
          body: issueBody,
          timeoutMs: upstreamTimeoutMs,
        });
        if (result.ok) {
          const completedAt = now();
          setCacheEntry(
            submissionCache,
            report.clientSubmissionId,
            {
              issueNumber: result.issueNumber,
              issueUrl: result.issueUrl,
              expiresAt: completedAt + submissionCacheTtlMs,
            },
            completedAt,
            maxCacheEntries
          );
          setCacheEntry(
            contentHashes,
            contentHash,
            {
              clientSubmissionId: report.clientSubmissionId,
              expiresAt: completedAt + contentHashTtlMs,
            },
            completedAt,
            maxCacheEntries
          );
          return {
            ok: true,
            issueNumber: result.issueNumber,
            issueUrl: result.issueUrl,
          };
        }
        return result;
      } catch {
        return upstreamErrorResult();
      } finally {
        inFlightSubmissions.delete(report.clientSubmissionId);
        inFlightContentHashes.delete(contentHash);
      }
    })();
    inFlightSubmissions.set(report.clientSubmissionId, submissionPromise);

    const outcome = await submissionPromise;
    if (outcome.ok) {
      sendJson(res, 201, {
        ok: true,
        issueNumber: outcome.issueNumber,
        issueUrl: outcome.issueUrl,
        deduplicated: false,
      });
    } else {
      sendOutcomeError(res, outcome);
    }
  };
}

export async function startBugReportRelayServer(config = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  const handler = createBugReportRelayHandler(cfg);
  const host = typeof cfg.host === 'string' && cfg.host.trim() ? cfg.host.trim() : '127.0.0.1';
  const port = cfg.port === undefined ? 4190 : cfg.port;
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error('Invalid port configuration.');
  }

  const server = http.createServer((req, res) => {
    handler(req, res).catch(() => {
      if (!res.headersSent && !res.writableEnded) {
        sendJson(res, 500, {
          ok: false,
          code: 'E_BUG_REPORT_UPSTREAM_ERROR',
          message: 'Internal server error.',
        });
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });
  });

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  const address = server.address();
  const actualPort = address && typeof address === 'object' ? address.port : port;
  const urlHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const url = `http://${urlHost}:${actualPort}`;

  const close = () =>
    new Promise((resolve, reject) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close((err) => (err ? reject(err) : resolve()));
      if (typeof server.closeIdleConnections === 'function') {
        server.closeIdleConnections();
      }
    });

  return { server, port: actualPort, url, close };
}
