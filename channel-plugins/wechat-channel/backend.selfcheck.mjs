#!/usr/bin/env node
// backend.selfcheck.mjs — offline gate for the standalone wechat-channel plugin.
//
// Why this gate exists: wechat-channel is distributed separately from the
// desktop bundle (Community Market) and talks to a host plugin bridge whose main
// seat has no `dataRoot`. A regression in the manifest, the renderer dry-run, the
// WeChat login-URL scheme allowlist, the read-only legacy migration, per-bot
// multi-account bindings, per-bot lifecycle teardown or timer cleanup would only
// surface after a user installs the pack, so every one of those contracts is
// exercised here with stub host services and a fake iLink transport. NOTHING in
// this file touches the network.
//
// run:
//   node channel-plugins/wechat-channel/backend.selfcheck.mjs
//   node --import tsx channel-plugins/wechat-channel/backend.selfcheck.mjs

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..');
const PACK_DIR = HERE;
const PACK_DATA_DIR = (dataRoot) => join(dataRoot, 'agent', 'plugins', 'wechat-channel', 'data');

let checks = 0;
const failures = [];

async function check(label, fn) {
  try {
    await fn();
    checks += 1;
    console.log(`ok ${checks} - ${label}`);
  } catch (err) {
    failures.push(`${label}: ${err && err.message ? err.message : String(err)}`);
    console.error(`not ok - ${label}: ${err && err.stack ? err.stack : err}`);
  }
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}
function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2));
}
function walkFiles(dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, ent.name);
    if (ent.isSymbolicLink()) out.push(abs);
    else if (ent.isDirectory()) walkFiles(abs, out);
  }
  return out;
}
function snapshotDir(dir) {
  if (!existsSync(dir)) return {};
  const out = {};
  for (const f of walkFiles(dir)) out[relative(dir, f)] = readFileSync(f).toString('base64');
  return out;
}
async function waitFor(predicate, label, timeoutMs = 4000) {
  const started = Date.now();
  while (true) {
    if (await predicate()) return;
    if (Date.now() - started > timeoutMs) throw new Error(`${label} did not settle within ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

// ── 1. strict manifest against the HOST schema ─────────────────────────────
async function loadManifestModule() {
  const url = pathToFileURL(join(REPO_ROOT, 'apps', 'desktop', 'src', 'main', 'pluginManifest.ts')).href;
  try {
    return await import(url);
  } catch {
    // Plain `node` cannot import .ts directly: install the repo's TS resolve hooks.
    const { installTsHooks } = await import(
      pathToFileURL(join(REPO_ROOT, 'apps', 'desktop', 'scripts', 'selfcheckHarness.mjs')).href
    );
    installTsHooks();
    return await import(url);
  }
}

await check('plugin.json parses under the host strict parsePluginManifest', async () => {
  const { parsePluginManifest } = await loadManifestModule();
  const raw = readJson(join(PACK_DIR, 'plugin.json'));
  const parsed = parsePluginManifest(raw);
  assert.equal(parsed.id, 'wechat-channel');
  assert.equal(parsed.api, 2);
  assert.equal(parsed.version, '1.0.1');
  assert.ok(parsed.name.length <= 80, 'name > 80 chars');
  assert.ok(parsed.nameEn.length <= 80, 'nameEn > 80 chars');
  assert.ok(parsed.description.length <= 400, 'description > 400 chars');
  assert.ok(parsed.descriptionEn.length <= 390, 'descriptionEn > 390 chars');
  assert.match(parsed.name, /微信/);
  assert.match(parsed.description, /扫码/);
  assert.deepEqual([...parsed.bricks].sort(), ['i18n', 'ui']);
  assert.deepEqual(parsed.permissions, ['net.https']);
  const allowed = new Set(['id', 'name', 'nameEn', 'description', 'descriptionEn', 'version', 'api', 'bricks', 'permissions']);
  for (const key of Object.keys(raw)) assert.ok(allowed.has(key), `unknown manifest key ${key}`);
  // No config.json / data dir / .env / symlinks ship with the pack.
  for (const forbidden of ['config.json', '.env', '.env.local', 'data']) {
    assert.equal(existsSync(join(PACK_DIR, forbidden)), false, `${forbidden} must not ship`);
  }
  const links = walkFiles(PACK_DIR);
  assert.equal(links.length, 0, `symlinks are forbidden: ${links.join(', ')}`);
});

await check('locales.json has zh/en parity, every value a non-empty string', () => {
  const locales = readJson(join(PACK_DIR, 'locales.json'));
  assert.ok(locales.zh && locales.en);
  const zhKeys = Object.keys(locales.zh).sort();
  const enKeys = Object.keys(locales.en).sort();
  assert.deepEqual(zhKeys, enKeys);
  assert.ok(zhKeys.length >= 20, 'expected a full locale table');
  for (const k of zhKeys) {
    assert.equal(typeof locales.zh[k], 'string');
    assert.equal(typeof locales.en[k], 'string');
    assert.ok(locales.zh[k].trim() && locales.en[k].trim(), `empty copy for ${k}`);
  }
});

// ── 2. UI dry-run: `new Function('React','antd', src)` ─────────────────────
const stubReact = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
  useRef: (v) => ({ current: v }),
};
const stubAntd = new Proxy(
  {
    Button: 'button',
    Input: Object.assign('input', { TextArea: 'textarea', Password: 'input' }),
    Select: Object.assign(() => null, { Option: () => null }),
    Switch: 'input',
    Tag: 'span',
    Alert: 'div',
    Card: 'div',
    Space: 'div',
    Spin: 'span',
    Popconfirm: 'span',
    Typography: { Text: 'span', Title: 'h5', Paragraph: 'p' },
  },
  { get: (target, prop) => (prop in target ? target[prop] : 'div') },
);

const registered = [];
const uiCtx = {
  slots: { register: (meta, comp) => (registered.push({ meta, comp }), () => {}) },
  t: (k) => k,
  chrome: { get: () => true },
  config: {},
  assets: { readCache: async () => ({ ok: false }), writeCache: () => {}, read: async () => ({}) },
  fatiao: { on: () => () => {}, off: () => {} },
  settings: { locale: 'zh' },
  net: { fetch: async () => ({ ok: false }) },
  host: { call: async () => ({ ok: true, value: undefined }) },
};

await check('ui/client.js is self-contained and registers plugin.config for wechat-channel', () => {
  const source = readFileSync(join(PACK_DIR, 'ui', 'client.js'), 'utf8');
  assert.ok(!/^\s*import[\s{*'"]/m.test(source), 'no import');
  assert.ok(!/\brequire\s*\(/.test(source), 'no require');
  assert.ok(!/<(?:div|span|button|input|select)[\s/>]/.test(source), 'no JSX markup');
  assert.ok(/React\.createElement/.test(source), 'uses h()/React.createElement');
  assert.ok(!/\.innerHTML\s*=/.test(source), 'no innerHTML assignment');
  assert.ok(!/dangerouslySetInnerHTML/.test(source), 'no dangerouslySetInnerHTML');
  assert.ok(!/data:image\//.test(source), 'no data:image URL (QR must be inline SVG)');
  assert.ok(/h\(\s*'svg'/.test(source) && /viewBox/.test(source), 'QR is an inline <svg>');
  const mount = new Function('React', 'antd', source)(stubReact, stubAntd);
  assert.equal(typeof mount, 'function');
  const dispose = mount(uiCtx);
  const seat = registered.find((e) => e.meta && e.meta.name === 'plugin.config' && e.meta.id === 'wechat-channel');
  assert.ok(seat, 'plugin.config seat missing');
  assert.equal(typeof seat.comp, 'function');
  // Renders in both modes without throwing.
  assert.ok(seat.comp({}));
  assert.ok(seat.comp({ botId: 'botA' }));
  assert.equal(typeof dispose, 'function');
  dispose();
});

// ── 3. bridge stub ────────────────────────────────────────────────────────
const tempRoot = mkdtempSync(join(tmpdir(), 'fatiao-wechat-channel-selfcheck-'));
let bridgeDispose = null;
let restoreTransport = null;
let timerTracker = null;
let prevEnvRoot;

try {
  const dataRoot = join(tempRoot, 'data-root');
  const packDir = PACK_DATA_DIR(dataRoot);
  const legacyDir = join(dataRoot, 'bots', 'channels', 'wechat');

  const LEGACY_TOKEN = 'WECHAT_TOKEN_SECRET_LEGACY_0123456789';

  mkdirSync(join(legacyDir, 'accounts', 'account', 'sessions'), { recursive: true });
  writeJson(join(legacyDir, 'bots.json'), {
    version: 1,
    nextNum: 2,
    bots: [
      { id: 'account', label: 'Legacy WeChat', enabled: false, accountId: 'ilink_bot_legacy', userId: 'wxid_legacy', createdAt: 111 },
    ],
  });
  writeJson(join(legacyDir, 'config.json'), { enabled: true, chunkChars: 1200, chunkDelayMs: 800, maxFileMB: 20, botAgent: '' });
  writeJson(join(legacyDir, 'session-ids.json'), { 'botA|wechat|account|wxid_peer': 'plugin_sess_bot_legacyroom' });
  writeJson(join(legacyDir, 'rooms.json'), { 'botA|wechat|account|wxid_peer': 1 });
  writeJson(join(legacyDir, 'outbox.json'), []);
  writeJson(join(legacyDir, 'accounts', 'account', 'config.json'), {
    botToken: LEGACY_TOKEN,
    accountId: 'ilink_bot_legacy',
    userId: 'wxid_legacy',
    baseUrl: 'https://ilinkai.weixin.qq.com',
    dmPolicy: 'allowlist',
    allowedUserIds: 'wxid_peer',
  });
  writeJson(join(legacyDir, 'accounts', 'account', 'state.json'), { pausedUntil: 0, lastError: '', lastErrorAt: 0 });
  writeJson(join(legacyDir, 'accounts', 'account', 'sync.json'), { getUpdatesBuf: 'cursor-legacy' });
  writeJson(join(legacyDir, 'accounts', 'account', 'delivered.json'), { ids: ['account:wxid_peer:m1'] });
  writeJson(join(legacyDir, 'accounts', 'account', 'sessions', 'plugin_sess_bot_legacyroom.json'), {
    sessionId: 'plugin_sess_bot_legacyroom',
    peerId: 'wxid_peer',
  });
  writeJson(join(dataRoot, 'bots', 'channels', 'bindings.json'), {
    version: 1,
    bindings: [
      { botId: 'botA', channel: 'wechat', accountId: 'account' },
      { botId: 'botA', channel: 'telegram', accountId: 'tg-1' },
    ],
  });
  const legacyBefore = snapshotDir(join(dataRoot, 'bots', 'channels'));

  const hostBots = new Map([
    ['default', { id: 'default', name: 'Default', pluginEnabled: true }],
    ['botA', { id: 'botA', name: 'Bot A', pluginEnabled: true }],
    ['botB', { id: 'botB', name: 'Bot B', pluginEnabled: true }],
  ]);
  const services = new Map();
  const channels = [];
  const lifecycle = [];
  const hostCalls = [];
  const requiredModules = [];
  const openedUrls = [];

  const bridge = {
    slug: 'wechat-channel',
    host: {
      async call(name, args) {
        hostCalls.push({ name, args });
        if (name === 'botsList') return [...hostBots.values()].map((b) => ({ ...b }));
        if (name === 'botGet') {
          const bot = hostBots.get(args && args.botId);
          return bot ? { ...bot } : null;
        }
        if (name === 'channelApproval') return { handled: false };
        if (name === 'ensureSessionDir') {
          return { sessionId: args && args.sessionId, absolutePath: join(tempRoot, 'sessions', String(args && args.sessionId)) };
        }
        if (name === 'agentRun') return { ok: true };
        if (name === 'agentCancel') return { ok: true };
        if (name === 'setSessionTitle') return { ok: true };
        return null;
      },
    },
    require: async (id) => {
      requiredModules.push(id);
      if (id === 'electron') {
        return {
          shell: {
            openExternal: async (url) => {
              openedUrls.push(url);
              return true;
            },
          },
        };
      }
      throw new Error(`unexpected require(${id})`);
    },
    registerService(name, fn) {
      if (services.has(name)) throw new Error(`duplicate service ${name}`);
      services.set(name, fn);
    },
    registerChannel(adapter) {
      channels.push(adapter);
    },
    onLifecycle(fn) {
      lifecycle.push(fn);
    },
  };

  // Fake iLink transport: QR generation + scan status + long poll + notify.
  const httpMod = await import(pathToFileURL(join(PACK_DIR, 'wechat', 'http.js')).href);
  let qrContent = 'https://ilinkai.weixin.qq.com/qrcode/selfcheck';
  const sentMessages = [];
  const jsonRes = (value) => ({ status: 200, headers: {}, ok: true, body: Buffer.from(JSON.stringify(value)) });
  httpMod.setTransportForTest(async (req) => {
    const url = String(req.url || '');
    if (url.includes('/ilink/bot/sendmessage')) {
      try {
        sentMessages.push(JSON.parse(String(req.body)));
      } catch {
        sentMessages.push({ raw: String(req.body) });
      }
      return jsonRes({ ret: 0 });
    }
    if (url.includes('/ilink/bot/get_bot_qrcode')) {
      return jsonRes({ ret: 0, qrcode: 'selfcheck-qrcode', qrcode_img_content: qrContent });
    }
    if (url.includes('/ilink/bot/get_qrcode_status')) return jsonRes({ ret: 0, status: 'wait' });
    if (url.includes('/ilink/bot/getupdates')) return jsonRes({ ret: 0, msgs: [], get_updates_buf: 'cursor-next' });
    return jsonRes({ ret: 0 });
  });
  restoreTransport = () => httpMod.setTransportForTest(null);

  prevEnvRoot = process.env.FATIAO_DATA_ROOT;
  delete process.env.FATIAO_DATA_ROOT;

  const backend = await import(pathToFileURL(join(PACK_DIR, 'backend.js')).href);
  bridgeDispose = backend.register(bridge);

  // ── 3a. registration surface ────────────────────────────────────────────
  await check('registers the required PORT A services with schema-safe names', () => {
    const required = [
      'setDataRoot',
      'listBots',
      'getStatus',
      'botsAdd',
      'botsRemove',
      'botsSetEnabled',
      'botsReconnect',
      'botsAllowPeer',
      'bindAccount',
      'loginStart',
      'pairCancel',
      'logout',
      'openLoginUrl',
      'drainOutbox',
      'globalSet',
    ];
    for (const name of required) assert.ok(services.has(name), `missing service ${name}`);
    for (const name of services.keys()) assert.match(name, /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/);
  });

  await check('registerChannel exposes id=wechat with promptAppendix/hooks/sendFile/sessionContext', () => {
    assert.equal(channels.length, 1, 'exactly one adapter');
    const adapter = channels[0];
    assert.equal(adapter.id, 'wechat');
    assert.equal(typeof adapter.promptAppendix, 'string');
    assert.match(adapter.promptAppendix, /微信/);
    assert.ok(adapter.hooks && typeof adapter.hooks === 'object');
    for (const hook of [
      'beforeAgentStart',
      'messageEnd',
      'toolStart',
      'toolEnd',
      'toolResult',
      'agentSettled',
      'approvalPrompt',
      'approvalResolved',
    ]) {
      assert.equal(typeof adapter.hooks[hook], 'function', `hook ${hook}`);
    }
    assert.equal(typeof adapter.sendFile, 'function');
    assert.equal(typeof adapter.sessionContext, 'function');
    assert.equal(adapter.sessionContext('plugin_sess_bot_not_a_room'), null);
  });

  // ── 3b. read-only legacy migration ──────────────────────────────────────
  await check('setDataRoot migrates the legacy WeChat store read-only and imports wechat bindings', async () => {
    const res = await services.get('setDataRoot')({ root: dataRoot });
    assert.equal(res && res.ok, true, JSON.stringify(res));
    for (const name of ['bots.json', 'config.json', 'session-ids.json', 'rooms.json', 'outbox.json', 'migrated-v1.json']) {
      assert.ok(existsSync(join(packDir, name)), `missing migrated ${name}`);
    }
    assert.ok(existsSync(join(packDir, 'accounts', 'account', 'config.json')));
    assert.ok(existsSync(join(packDir, 'accounts', 'account', 'sync.json')), 'account sync cursor migrated');
    assert.ok(existsSync(join(packDir, 'accounts', 'account', 'sessions', 'plugin_sess_bot_legacyroom.json')));
    const bindings = readJson(join(packDir, 'bindings.json'));
    assert.equal(bindings.version, 1);
    assert.deepEqual(bindings.bindings, [{ accountId: 'account', botId: 'botA' }]);
    // Legacy tree untouched — a rollback must find everything where it was.
    assert.deepEqual(snapshotDir(join(dataRoot, 'bots', 'channels')), legacyBefore);
  });

  await check('migration is idempotent (marker wins; a later pack-side edit survives)', async () => {
    writeJson(join(packDir, 'config.json'), { enabled: false, chunkChars: 900 });
    const res = await services.get('setDataRoot')({ root: dataRoot });
    assert.equal(res && res.ok, true);
    assert.deepEqual(readJson(join(packDir, 'config.json')), { enabled: false, chunkChars: 900 });
    assert.deepEqual(snapshotDir(join(dataRoot, 'bots', 'channels')), legacyBefore);
  });

  // ── 3c. login URL safety (the named security invariant) ------------------
  await check('loginStart rejects javascript:/file:/http: login URLs', async () => {
    for (const bad of [
      'javascript:alert(document.cookie)',
      'file:///etc/passwd',
      'http://ilinkai.weixin.qq.com/qrcode/plain',
      'weixin://dl/login',
    ]) {
      qrContent = bad;
      let err = null;
      try {
        await services.get('loginStart')({ botId: 'account' });
      } catch (e) {
        err = e;
      }
      assert.ok(err, `loginStart accepted ${bad}`);
      assert.equal(err.code, 'E_WECHAT_LOGIN_URL_SCHEME', `${bad} → ${err.code}`);
    }
    // Nothing was opened in the browser by a rejected QR.
    assert.equal(openedUrls.length, 0);
  });

  await check('openLoginUrl opens ONLY a validated https URL through require(electron)', async () => {
    qrContent = 'https://ilinkai.weixin.qq.com/qrcode/selfcheck';
    const started = await services.get('loginStart')({ botId: 'account' });
    assert.ok(started && started.qr && Number.isInteger(started.qr.size), 'loginStart returned a QR matrix');
    assert.ok(Array.isArray(started.qr.rows) && started.qr.rows.length === started.qr.size);
    // The snapshot handed to the renderer must never carry the token.
    assert.ok(!JSON.stringify(started).includes(LEGACY_TOKEN), 'token leaked in loginStart');

    const res = await services.get('openLoginUrl')({ botId: 'account' });
    assert.equal(res && res.ok, true, JSON.stringify(res));
    assert.deepEqual(openedUrls, ['https://ilinkai.weixin.qq.com/qrcode/selfcheck']);
    assert.ok(requiredModules.includes('electron'), 'shell.openExternal must go through bridge.require');
    await services.get('pairCancel')({ botId: 'account', keepDraft: true });
  });

  await check('source-level guards: https-only assertSafeLoginUrl in login.js and index.js', () => {
    const login = readFileSync(join(PACK_DIR, 'wechat', 'login.js'), 'utf8');
    const index = readFileSync(join(PACK_DIR, 'wechat', 'index.js'), 'utf8');
    assert.ok(/parsed\.protocol\s*!==\s*'https:'/.test(login), 'login.js must reject non-https protocols');
    assert.ok(/assertSafeLoginUrl\(/.test(login), 'login.js validates the QR content');
    assert.ok(/assertSafeLoginUrl\(snap\.url\)/.test(index), 'openLoginUrl re-validates before opening');
    assert.ok(/hostRequire\('electron'\)/.test(index), 'electron is resolved through the host require port');
    assert.ok(/shell\.openExternal\(safeUrl\)/.test(index), 'only the validated URL reaches openExternal');
    assert.ok(!/http:/.test(login.replace(/https?:/g, '')), 'login.js must not allow plain http');
  });

  // ── 3d. status never leaks a session token ──────────────────────────────
  await check('getStatus never returns the WeChat bot token or the login URL', async () => {
    await services.get('setDataRoot')({ dataRoot });
    const status = await services.get('getStatus')({});
    const raw = JSON.stringify(status);
    assert.ok(!raw.includes(LEGACY_TOKEN), 'raw bot token leaked in getStatus');
    const legacy = (status.bots || []).find((b) => b.id === 'account');
    assert.ok(legacy, 'legacy account missing from status');
    assert.equal(legacy.hasToken, true);
    assert.ok(!('botToken' in legacy), 'botToken must not be a status field');
  });

  // ── 3d2. outbound hooks: the final reply is delivered to the right peer ──
  await check('agentSettled hook sends the final reply to the session peer (no token in the body)', async () => {
    await services.get('globalSet')({ enabled: true });
    await services.get('botsSetEnabled')({ botId: 'account', enabled: true });
    // The transport session for the account (written by inbound on the first
    // message) names the peer + context token the reply must reuse.
    const sessionId = 'plugin_sess_bot_hookcheck';
    const sessionFile = join(packDir, 'accounts', 'account', 'sessions', `${sessionId}.json`);
    writeJson(sessionFile, { sessionId, peerId: 'wxid_peer', lastContextToken: 'ctx-legacy' });
    const adapter = channels[0];
    const hookCtx = { api: { sessionId, seat: 'main' }, session: { sessionId, botId: 'account' }, progress: 'off' };
    await adapter.hooks.messageEnd({
      ...hookCtx,
      event: { message: { role: 'assistant', content: [{ type: 'text', text: '自检回复' }] } },
    });
    await adapter.hooks.agentSettled(hookCtx);
    await waitFor(() => sentMessages.length > 0, 'one outbound message');
    const body = sentMessages[sentMessages.length - 1];
    assert.equal(body.msg.to_user_id, 'wxid_peer');
    assert.equal(body.msg.context_token, 'ctx-legacy');
    assert.equal(body.msg.item_text, undefined);
    assert.equal(body.msg.item_list[0].text_item.text, '自检回复');
    assert.ok(!JSON.stringify(body).includes(LEGACY_TOKEN), 'token leaked into the outbound body');
  });

  // ── 3e. one host bot owns MULTIPLE wechat accounts ──────────────────────
  let accA1 = '';
  let accA2 = '';
  let accB1 = '';
  await check('multi-account per bot: botA owns several WeChat accounts simultaneously', async () => {
    const add1 = await services.get('botsAdd')({
      hostBotId: 'botA',
      bot: { label: 'A1', enabled: false },
    });
    accA1 = String(add1.bot.id);
    await services.get('pairCancel')({ botId: accA1, keepDraft: true });
    const add2 = await services.get('botsAdd')({
      hostBotId: 'botA',
      bot: { label: 'A2', enabled: false },
    });
    accA2 = String(add2.bot.id);
    await services.get('pairCancel')({ botId: accA2, keepDraft: true });
    const addB = await services.get('botsAdd')({
      hostBotId: 'botB',
      bot: { label: 'B1', enabled: false },
    });
    accB1 = String(addB.bot.id);
    await services.get('pairCancel')({ botId: accB1, keepDraft: true });

    // Legacy id never handed out again; new ids are w2, w3, … monotonic.
    assert.equal(accA1, 'w2');
    assert.equal(accA2, 'w3');
    assert.equal(accB1, 'w4');

    let bindings = readJson(join(packDir, 'bindings.json')).bindings;
    const botAAccounts = bindings.filter((b) => b.botId === 'botA').map((b) => b.accountId);
    assert.deepEqual(botAAccounts.sort(), ['account', 'w2', 'w3']);
    assert.deepEqual(bindings.filter((b) => b.botId === 'botB').map((b) => b.accountId), ['w4']);

    // One account belongs to at most one host bot: binding moves, never duplicates.
    await services.get('bindAccount')({ accountId: accA2, botId: 'botB' });
    bindings = readJson(join(packDir, 'bindings.json')).bindings;
    assert.equal(bindings.filter((b) => b.accountId === accA2).length, 1);
    assert.equal(bindings.find((b) => b.accountId === accA2).botId, 'botB');
    await services.get('bindAccount')({ accountId: accA2, botId: 'botA' });

    // Status filtering is by BINDING: botA's view must not list botB accounts.
    const statusA = await services.get('getStatus')({ botId: 'botA' });
    const idsA = statusA.bots.map((b) => b.id).sort();
    assert.deepEqual(idsA, ['account', 'w2', 'w3']);
    const statusB = await services.get('getStatus')({ botId: 'botB' });
    assert.deepEqual(statusB.bots.map((b) => b.id), [accB1]);

    // Removing an account drops its binding and its store dir.
    const removed = await services.get('botsRemove')({ accountId: accB1 });
    assert.equal(removed.ok, true);
    bindings = readJson(join(packDir, 'bindings.json')).bindings;
    assert.ok(!bindings.some((b) => b.accountId === accB1));
    const botsDoc = readJson(join(packDir, 'bots.json'));
    assert.ok(!botsDoc.bots.some((b) => b.id === accB1));
    assert.ok(!syncExists(join(packDir, 'accounts', accB1)));
  });

  // Reinstate botB's account for the lifecycle test below.
  await check('re-adding a Bot account binds it; cancelling a fresh scan leaves no binding', async () => {
    const add = await services.get('botsAdd')({ hostBotId: 'botB', bot: { label: 'B1b', enabled: false } });
    accB1 = String(add.bot.id);
    await services.get('pairCancel')({ botId: accB1, keepDraft: true });
    let bindings = readJson(join(packDir, 'bindings.json')).bindings;
    assert.ok(bindings.some((b) => b.accountId === accB1 && b.botId === 'botB'));

    // A cancelled UNPAIRED draft is removed completely — record, dir AND binding
    // (a stale binding would leave a phantom account in the bot's channel list).
    const draft = await services.get('botsAdd')({ hostBotId: 'botA', bot: { label: 'Draft', enabled: false } });
    const draftId = String(draft.bot.id);
    assert.ok(readJson(join(packDir, 'bindings.json')).bindings.some((b) => b.accountId === draftId));
    await services.get('pairCancel')({ botId: draftId });
    bindings = readJson(join(packDir, 'bindings.json')).bindings;
    assert.ok(!bindings.some((b) => b.accountId === draftId), 'cancelled draft kept its binding');
    assert.ok(!readJson(join(packDir, 'bots.json')).bots.some((b) => b.id === draftId));
    assert.ok(!existsSync(join(packDir, 'accounts', draftId)));
  });

  // A "completed login": the pack has no service that writes a token (by design),
  // so the test seeds the per-account config exactly like login.js would.
  function signIn(accountId, token) {
    const file = join(packDir, 'accounts', accountId, 'config.json');
    const prev = existsSync(file) ? readJson(file) : {};
    writeJson(file, { ...prev, botToken: token, baseUrl: 'https://ilinkai.weixin.qq.com' });
  }
  function syncExists(p) {
    return existsSync(p);
  }

  // ── 3f. lifecycle: per-bot switch, deletion, timer cleanup ──────────────
  await check('app-ready starts pollers; bot-plugin-changed stops only that bot; bot-deleted purges its accounts; quit leaves no timers', async () => {
    signIn('account', LEGACY_TOKEN);
    signIn(accA1, 'WECHAT_TOKEN_SECRET_A1');
    signIn(accA2, 'WECHAT_TOKEN_SECRET_A2');
    signIn(accB1, 'WECHAT_TOKEN_SECRET_B1');
    await services.get('globalSet')({ enabled: true });
    for (const id of ['account', accA1, accA2, accB1]) {
      await services.get('botsSetEnabled')({ botId: id, enabled: true });
    }

    // Track every timer the pack creates from here on.
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    const activeTimers = new Set();
    globalThis.setTimeout = (fn, ms, ...args) => {
      let handle;
      handle = realSetTimeout(() => {
        activeTimers.delete(handle);
        if (typeof fn === 'function') fn(...args);
      }, ms);
      activeTimers.add(handle);
      return handle;
    };
    globalThis.clearTimeout = (handle) => {
      activeTimers.delete(handle);
      return realClearTimeout(handle);
    };
    globalThis.setInterval = (fn, ms, ...args) => {
      const handle = realSetInterval(fn, ms, ...args);
      activeTimers.add(handle);
      return handle;
    };
    globalThis.clearInterval = (handle) => {
      activeTimers.delete(handle);
      return realClearInterval(handle);
    };
    timerTracker = {
      activeTimers,
      restore() {
        globalThis.setTimeout = realSetTimeout;
        globalThis.clearTimeout = realClearTimeout;
        globalThis.setInterval = realSetInterval;
        globalThis.clearInterval = realClearInterval;
      },
    };

    for (const fn of lifecycle) await fn({ type: 'app-ready' });
    const st = await services.get('getStatus')({});
    const running = () => st.bots.filter((b) => b.running).map((b) => b.id).sort();
    await waitFor(async () => {
      const now = await services.get('getStatus')({});
      return now.bots.filter((b) => b.running).length === 4;
    }, 'four running pollers');
    assert.equal((await services.get('getStatus')({})).bots.filter((b) => b.running).length, 4);

    // Disable the pack for botA only → its three accounts stop, botB keeps polling.
    hostBots.set('botA', { ...hostBots.get('botA'), pluginEnabled: false });
    for (const fn of lifecycle) {
      await fn({ type: 'bot-plugin-changed', slug: 'wechat-channel', botId: 'botA', enabled: false });
    }
    let after = await services.get('getStatus')({});
    assert.deepEqual(after.bots.filter((b) => b.running).map((b) => b.id), [accB1]);
    assert.ok(after.bots.filter((b) => b.hostBotId === 'botA').every((b) => b.hostBotEnabled === false));

    // Re-enable → botA's accounts poll again.
    hostBots.set('botA', { ...hostBots.get('botA'), pluginEnabled: true });
    for (const fn of lifecycle) {
      await fn({ type: 'bot-plugin-changed', slug: 'wechat-channel', botId: 'botA', enabled: true });
    }
    await waitFor(async () => {
      const now = await services.get('getStatus')({});
      return now.bots.filter((b) => b.running).length === 4;
    }, 'botA pollers resume');

    // Delete botA → its accounts + bindings are purged, botB is untouched.
    for (const fn of lifecycle) await fn({ type: 'bot-deleted', botId: 'botA' });
    after = await services.get('getStatus')({});
    const remaining = after.bots.map((b) => b.id).sort();
    assert.deepEqual(remaining, [accB1]);
    const bindingsAfter = readJson(join(packDir, 'bindings.json')).bindings;
    assert.ok(!bindingsAfter.some((b) => b.botId === 'botA'));
    assert.ok(bindingsAfter.some((b) => b.accountId === accB1 && b.botId === 'botB'));
    const diskAfter = readJson(join(packDir, 'bots.json')).bots;
    assert.deepEqual(diskAfter.map((b) => b.id).sort(), [accB1]);
    assert.ok(!existsSync(join(packDir, 'accounts', accA1)), 'botA account dirs purged');
    assert.ok(existsSync(join(packDir, 'accounts', accB1)), 'botB account dir untouched');
    assert.equal(after.bots.filter((b) => b.running).length, 1);

    // Quit: everything stops and no timer is left behind.
    for (const fn of lifecycle) await fn({ type: 'before-quit' });
    after = await services.get('getStatus')({});
    assert.equal(after.bots.filter((b) => b.running).length, 0);
    await waitFor(() => activeTimers.size === 0, 'zero leaked timers', 5000);
    assert.equal(activeTimers.size, 0);
  });
} finally {
  try {
    if (timerTracker) timerTracker.restore();
  } catch {}
  try {
    if (typeof bridgeDispose === 'function') bridgeDispose();
  } catch {}
  try {
    if (typeof restoreTransport === 'function') restoreTransport();
  } catch {}
  try {
    if (prevEnvRoot === undefined) delete process.env.FATIAO_DATA_ROOT;
    else process.env.FATIAO_DATA_ROOT = prevEnvRoot;
  } catch {}
  try {
    rmSync(tempRoot, { recursive: true, force: true });
  } catch {}
}

const total = checks + failures.length;
console.log(`\nwechat-channel backend.selfcheck: ${checks} passed, ${failures.length} failed (${total} checks)`);
if (failures.length > 0) {
  for (const f of failures) console.error(`  ${f}`);
  process.exit(1);
}
