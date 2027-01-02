#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { DEFAULT_GITHUB_API_BASE_URL, startBugReportRelayServer } from './relay.mjs';

function readToken(env) {
  const direct = env.GITHUB_ISSUES_TOKEN;
  if (typeof direct === 'string' && direct.trim() !== '') {
    return direct.trim();
  }
  const tokenFile = env.GITHUB_ISSUES_TOKEN_FILE;
  if (typeof tokenFile === 'string' && tokenFile.trim() !== '') {
    try {
      return readFileSync(tokenFile.trim(), 'utf8').trim();
    } catch {
      throw new Error('Failed to read GITHUB_ISSUES_TOKEN_FILE.');
    }
  }
  return '';
}

function parseIntegerEnv(env, name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === '') return fallback;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`${name} must be a non-negative integer.`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} is out of range.`);
  }
  return value;
}

function parseBooleanFlag(value) {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

export function buildServerConfigFromEnv(env = process.env) {
  const host = typeof env.HOST === 'string' && env.HOST.trim() !== '' ? env.HOST.trim() : '127.0.0.1';
  const port = parseIntegerEnv(env, 'PORT', 4190, { min: 0, max: 65535 });
  const githubApiBaseUrl =
    typeof env.GITHUB_API_BASE_URL === 'string' && env.GITHUB_API_BASE_URL.trim() !== ''
      ? env.GITHUB_API_BASE_URL.trim()
      : DEFAULT_GITHUB_API_BASE_URL;

  return {
    host,
    port,
    githubToken: readToken(env),
    githubApiBaseUrl,
    trustProxy: parseBooleanFlag(env.TRUST_PROXY),
    ipWindowMs: parseIntegerEnv(env, 'IP_WINDOW_MS', 600_000, { min: 1 }),
    ipMaxRequests: parseIntegerEnv(env, 'IP_MAX_REQUESTS', 5, { min: 1 }),
    ipDailyWindowMs: parseIntegerEnv(env, 'IP_DAILY_WINDOW_MS', 86_400_000, { min: 1 }),
    ipDailyMaxRequests: parseIntegerEnv(env, 'IP_DAILY_MAX_REQUESTS', 15, { min: 1 }),
    globalWindowMs: parseIntegerEnv(env, 'GLOBAL_WINDOW_MS', 3_600_000, { min: 1 }),
    globalMaxRequests: parseIntegerEnv(env, 'GLOBAL_MAX_REQUESTS', 60, { min: 1 }),
    submissionCacheTtlMs: parseIntegerEnv(env, 'SUBMISSION_CACHE_TTL_MS', 3_600_000, { min: 1 }),
    contentHashTtlMs: parseIntegerEnv(env, 'CONTENT_HASH_TTL_MS', 600_000, { min: 1 }),
    upstreamTimeoutMs: parseIntegerEnv(env, 'UPSTREAM_TIMEOUT_MS', 12_000, { min: 1 }),
    maxCacheEntries: parseIntegerEnv(env, 'MAX_CACHE_ENTRIES', 2000, { min: 1 }),
  };
}

export async function main(env = process.env) {
  const config = buildServerConfigFromEnv(env);
  const instance = await startBugReportRelayServer(config);
  console.log(`[bug-report-relay] listening on ${instance.url}`);
  if (!config.githubToken) {
    console.warn(
      '[bug-report-relay] GITHUB_ISSUES_TOKEN is not configured; submissions will return 503.'
    );
  }

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[bug-report-relay] received ${signal}, shutting down.`);
    const hardTimer = setTimeout(() => {
      if (typeof instance.server.closeAllConnections === 'function') {
        instance.server.closeAllConnections();
      }
      process.exit(1);
    }, 10_000);
    if (typeof hardTimer.unref === 'function') hardTimer.unref();
    try {
      await instance.close();
      clearTimeout(hardTimer);
      process.exit(0);
    } catch {
      clearTimeout(hardTimer);
      console.error('[bug-report-relay] shutdown failed.');
      process.exit(1);
    }
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  return instance;
}

const isMain =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  main().catch((err) => {
    const message = err && typeof err.message === 'string' ? err.message : 'unknown error';
    console.error(`[bug-report-relay] failed to start: ${message}`);
    process.exit(1);
  });
}
