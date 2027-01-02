/**
 * Server-side sensitive-information detector for anonymous bug reports.
 *
 * Pure JS ESM with bounded, ReDoS-conscious patterns. It returns only sorted
 * category slugs (never the matched text), so a rejected submission can tell
 * the user what kind of secret was found without echoing it back.
 */

const CATEGORIES = ['credential', 'email', 'local_path', 'private_key'];

const PRIVATE_KEY_RE = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/;

const CREDENTIAL_PATTERNS = [
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bsk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{20,}\b/,
  /\bfatiaoai_[A-Za-z0-9._-]{12,}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|private[_-]?key)\s*[:=]\s*["']?[^\s"'`]{8,}/i,
  /(?:^|\n)\s*(?:authorization|cookie|set-cookie)\s*:\s*\S+/i,
  /\b(?:https?|postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?):\/\/[^/\s:@]+:[^/\s@]{4,}@[^\s/]+/i,
];

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;

const GENERIC_HOME_USERS = new Set(['example', 'user', 'username']);

function hasSensitiveLocalPath(text) {
  // A home path is sensitive at any path terminator: slash/backslash, whitespace,
  // closing/sentence punctuation, or end-of-string, so `("/Users/alice")` and
  // `/home/bob,` are caught just like `/Users/alice/project`.
  const terminator = '(?=$|[/\\\\\\s"\'`)\\],;:.])';
  const unixPath = new RegExp(`(?:/Users/|/home/)([A-Za-z0-9._-]{2,})${terminator}`, 'g');
  let match;
  while ((match = unixPath.exec(text)) !== null) {
    if (!GENERIC_HOME_USERS.has(match[1].toLowerCase())) {
      return true;
    }
  }
  const windowsPath = new RegExp(
    `[A-Za-z]:\\\\Users\\\\([A-Za-z0-9._-]{2,})${terminator}`,
    'g'
  );
  while ((match = windowsPath.exec(text)) !== null) {
    if (!GENERIC_HOME_USERS.has(match[1].toLowerCase())) {
      return true;
    }
  }
  return false;
}

export function scanSensitiveContent({ title, steps, expected, actual } = {}) {
  const fields = [title, steps, expected, actual].filter((value) => typeof value === 'string');
  const found = new Set();

  for (const text of fields) {
    if (PRIVATE_KEY_RE.test(text)) found.add('private_key');
    if (CREDENTIAL_PATTERNS.some((pattern) => pattern.test(text))) found.add('credential');
    if (EMAIL_RE.test(text)) found.add('email');
    if (hasSensitiveLocalPath(text)) found.add('local_path');
  }

  const categories = CATEGORIES.filter((category) => found.has(category));
  if (categories.length === 0) {
    return { ok: true, categories: [] };
  }
  return { ok: false, categories };
}
