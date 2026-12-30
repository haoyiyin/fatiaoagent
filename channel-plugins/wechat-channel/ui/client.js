// wechat-channel/ui/client.js — renderer half for the standalone WeChat channel
// plugin.
//
// No import / require / JSX: the host evaluates this file with `new Function`
// and exactly two closure symbols, React and antd. The plugin context `ctx`
// is passed to the returned factory:
//   ctx = { slots, t, chrome, config, assets, fatiao, settings, host, net }
// Every backend call goes through `ctx.host.call(<service>, args)`.
//
// Seats:
//   plugin.config  id === 'wechat-channel'  → WeChat account manager
//
// Props:
//   props.botId  when opened from a Bot's Plugins tab: manage the WeChat accounts
//                bound to that host bot directly (no dropdown).
//   omitted      when opened from global Plugins: fetch `listBots` and show a Bot
//                picker; every account (including unbound ones) is listed so it
//                can be bound.
//
// Security: the QR is rendered as an inline <svg> built from the matrix the
// backend returns — never a data: URL and never innerHTML. Bot tokens / auth
// auth secrets are never part of any payload this UI receives.
return (ctx) => {
  const h = React.createElement
  const { slots, host } = ctx || {}

  // Defensive antd lookups: the author-time dry-run proxies antd members to
  // inert host tags, so nested members must not be assumed at eval time.
  const Typography = antd.Typography || {}
  const Text = Typography.Text || 'span'
  const Title = Typography.Title || 'h5'
  const Button = antd.Button || 'button'
  const TextArea = (antd.Input && antd.Input.TextArea) || antd.Input || 'textarea'
  const Select = antd.Select || 'select'
  const Switch = antd.Switch || 'input'
  const Tag = antd.Tag || 'span'
  const Alert = antd.Alert || 'div'
  const Card = antd.Card || 'div'
  const Space = antd.Space || 'div'
  const Spin = antd.Spin || 'span'
  const Popconfirm = antd.Popconfirm || 'span'

  // ── i18n (locales.json is the source; these are the offline fallbacks) ────

  const FALLBACK_ZH = {
    'title': '微信渠道',
    'botPicker': '选择 Bot',
    'currentBot': '当前 Bot：{name}',
    'globalEnabled': '渠道总开关',
    'refresh': '刷新',
    'addAccount': '添加微信账号',
    'loginAccount': '扫码登录',
    'accountsTitle': '微信账号',
    'noAccounts': '当前 Bot 还没有绑定微信账号。',
    'noBots': '没有可用的 Bot',
    'loading': '加载中…',
    'actionFailed': '操作失败',
    'saved': '已保存',
    'defaultAccountName': '微信',
    'unbound': '未绑定 Bot',
    'bindToBot': '绑定到 Bot',
    'enable': '启用',
    'reconnect': '重连',
    'logout': '退出登录',
    'logoutConfirm': '退出该微信账号登录？需要重新扫码才能继续使用。',
    'delete': '删除',
    'deleteConfirm': '删除该微信账号及其登录凭据？',
    'configure': '配置',
    'collapse': '收起',
    'scanToLogin': '扫码登录',
    'scanHint': '扫码后即可登录并绑定',
    'scanExpires': '二维码剩余 {seconds} 秒',
    'scanExpired': '二维码已过期，请重新扫码',
    'scanWaiting': '等待扫码',
    'scanScanned': '已扫码，等待确认',
    'scanConfirmed': '登录完成',
    'scanCancelled': '已取消',
    'scanFailed': '登录失败：{error}',
    'scanStatus': '状态：{status}',
    'openLoginUrl': '在浏览器打开登录链接',
    'cancel': '取消',
    'common.ok': '确定',
    'dmPolicy': '私聊策略',
    'dmPolicy.allowlist': '白名单',
    'dmPolicy.open': '所有人',
    'allowedUserIds': '允许的微信用户 ID（每行一个）',
    'savePolicy': '保存策略',
    'deniedTitle': '有发送者被白名单拦截',
    'deniedDesc': '发送者 {id} 不在白名单中。',
    'allowPeer': '允许此发送者',
    'lastError': '最近错误',
    'queue': '待发送 {count} 条',
    'setupHint': '扫码登录一个微信账号即可开始。',
    'unboundHint': '该微信账号还没有绑定 Bot，先绑定才能接收消息。',
    'botPluginDisabled': '该 Bot 已停用微信渠道插件。',
    'botMissing': '找不到 Bot。',
    'state.connected': '已连接',
    'state.connecting': '连接中',
    'state.waiting_qr': '等待扫码',
    'state.scanned': '已扫码',
    'state.error': '异常',
    'state.paused': '已暂停',
    'state.setup_required': '需要配置',
  }
  const FALLBACK_EN = {
    'title': 'WeChat Channel',
    'botPicker': 'Bot',
    'currentBot': 'Current bot: {name}',
    'globalEnabled': 'Channel enabled',
    'refresh': 'Refresh',
    'addAccount': 'Add WeChat account',
    'loginAccount': 'Sign in with QR',
    'accountsTitle': 'WeChat accounts',
    'noAccounts': 'No WeChat accounts are bound to this bot yet.',
    'noBots': 'No bots available',
    'loading': 'Loading…',
    'actionFailed': 'Action failed',
    'saved': 'Saved',
    'defaultAccountName': 'WeChat',
    'unbound': 'No bot bound',
    'bindToBot': 'Bind to bot',
    'enable': 'Enabled',
    'reconnect': 'Reconnect',
    'logout': 'Sign out',
    'logoutConfirm': 'Sign this WeChat account out? You will need to scan again.',
    'delete': 'Delete',
    'deleteConfirm': 'Delete this WeChat account and its credentials?',
    'configure': 'Configure',
    'collapse': 'Collapse',
    'scanToLogin': 'Scan to sign in',
    'scanHint': 'Scan to sign in and bind this account',
    'scanExpires': 'QR expires in {seconds}s',
    'scanExpired': 'QR code expired — scan again',
    'scanWaiting': 'Waiting for scan',
    'scanScanned': 'Scanned — confirm on your phone',
    'scanConfirmed': 'Signed in',
    'scanCancelled': 'Cancelled',
    'scanFailed': 'Sign-in failed: {error}',
    'scanStatus': 'Status: {status}',
    'openLoginUrl': 'Open login link in browser',
    'cancel': 'Cancel',
    'common.ok': 'OK',
    'dmPolicy': 'DM policy',
    'dmPolicy.allowlist': 'Allowlist',
    'dmPolicy.open': 'Everyone',
    'allowedUserIds': 'Allowed WeChat user IDs (one per line)',
    'savePolicy': 'Save policy',
    'deniedTitle': 'A blocked sender',
    'deniedDesc': 'Sender {id} is not on the allowlist.',
    'allowPeer': 'Allow this sender',
    'lastError': 'Last error',
    'queue': 'Pending: {count}',
    'setupHint': 'Scan a WeChat account to get started.',
    'unboundHint': 'This account is not bound to a bot yet; bind it to receive messages.',
    'botPluginDisabled': 'The WeChat channel is disabled for this bot.',
    'botMissing': 'Bot not found.',
    'state.connected': 'Connected',
    'state.connecting': 'Connecting',
    'state.waiting_qr': 'Waiting for QR scan',
    'state.scanned': 'Scanned',
    'state.error': 'Error',
    'state.paused': 'Paused',
    'state.setup_required': 'Setup required',
  }

  const isZh = () => {
    const raw = (ctx && ctx.settings && ctx.settings.locale) || (ctx && ctx.locale) || ''
    return /^zh/i.test(String(raw))
  }
  const fallbackFor = (key) => {
    const table = isZh() ? FALLBACK_ZH : FALLBACK_EN
    if (table[key] != null) return table[key]
    const other = isZh() ? FALLBACK_EN : FALLBACK_ZH
    return other[key] != null ? other[key] : key
  }
  const tx = (key, vars) => {
    const full = 'plugin.wechat-channel.' + key
    let text = ''
    try {
      text = ctx && typeof ctx.t === 'function' ? ctx.t(full) : ''
    } catch (err) {
      text = ''
    }
    if (!text || text === full) text = fallbackFor(key)
    if (vars) {
      for (const k in vars) {
        if (Object.prototype.hasOwnProperty.call(vars, k)) {
          text = text.split('{' + k + '}').join(String(vars[k]))
        }
      }
    }
    return text
  }

  // ── PORT A plumbing ───────────────────────────────────────────────────────

  const unwrap = (res) => {
    if (res && typeof res === 'object' && res.ok === true && 'value' in res) return res.value
    return res
  }
  const call = async (method, args) => {
    try {
      const raw = await host.call(method, args || {})
      const res = unwrap(raw)
      if (res && typeof res === 'object' && !Array.isArray(res) && res.ok === false) {
        return { __error: String(res.message || tx('actionFailed')) }
      }
      return res
    } catch (err) {
      const msg = err && err.message ? String(err.message) : String(err || '')
      return { __error: msg || tx('actionFailed') }
    }
  }
  const isErr = (res) => Boolean(res && typeof res === 'object' && !Array.isArray(res) && res.__error)
  const errText = (res, fallback) =>
    res && res.__error ? String(res.__error) : fallback || tx('actionFailed')

  const normalizeBots = (raw) => {
    if (Array.isArray(raw)) return raw.filter((b) => b && typeof b === 'object')
    if (raw && Array.isArray(raw.bots)) return raw.bots.filter((b) => b && typeof b === 'object')
    return []
  }

  const lower = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '')
  const nonEmpty = (v) => typeof v === 'string' && v.trim() !== ''

  const STATUS_COLOR = {
    connected: 'success',
    connecting: 'processing',
    waiting_qr: 'processing',
    scanned: 'processing',
    error: 'error',
    paused: 'default',
    setup_required: 'warning',
  }

  /**
   * Map the backend's raw account state onto the UI badge vocabulary:
   * connected / connecting / waiting_qr / scanned / error / paused / setup_required.
   */
  function classifyStatus(account) {
    if (!account) return 'setup_required'
    const state = lower(account.state || account.status)
    const loginStatus = lower(account.loginStatus)
    if (state === 'waiting-qr' || state === 'waiting_qr' || loginStatus === 'wait') return 'waiting_qr'
    if (state === 'scaned' || state === 'scanned' || loginStatus === 'scaned' || loginStatus === 'scaned_but_redirect') {
      return 'scanned'
    }
    if (state === 'connected' || account.connected === true) return 'connected'
    if (state === 'error' || state === 'expired') return 'error'
    if (state === 'paused' || account.enabled === false || account.hostBotEnabled === false) return 'paused'
    if (state === 'unbound' || account.bound === false) return 'setup_required'
    if (!account.hasToken) return 'setup_required'
    return 'connecting'
  }

  /**
   * Compact QR matrix → single SVG path with a 4-module white quiet zone.
   * Built from React elements only (no data: URL, no innerHTML).
   */
  function buildQrSvgPath(qr) {
    if (!qr || typeof qr !== 'object') return null
    const size = qr.size
    const rows = qr.rows
    if (!Number.isInteger(size) || size <= 0) return null
    if (!Array.isArray(rows) || rows.length !== size) return null
    let path = ''
    for (let y = 0; y < size; y++) {
      const row = rows[y]
      if (typeof row !== 'string' || row.length !== size || !/^[01]+$/.test(row)) return null
      let x = 0
      while (x < size) {
        if (row[x] !== '1') {
          x++
          continue
        }
        let end = x
        while (end < size && row[end] === '1') end++
        const width = end - x
        path += 'M' + (x + 4) + ' ' + (y + 4) + 'h' + width + 'v1h-' + width + 'z'
        x = end
      }
    }
    const total = size + 8
    return { viewBox: '0 0 ' + total + ' ' + total, path }
  }

  function QrView(props) {
    const shape = buildQrSvgPath(props && props.qr)
    if (!shape) return null
    return h(
      'div',
      { style: { padding: 8, background: '#ffffff', display: 'inline-block', borderRadius: 6 } },
      h(
        'svg',
        {
          viewBox: shape.viewBox,
          width: 220,
          height: 220,
          role: 'img',
          'aria-label': props.label || 'QR',
          shapeRendering: 'crispEdges',
          xmlns: 'http://www.w3.org/2000/svg',
          style: { display: 'block', background: '#ffffff' },
        },
        h('rect', { x: 0, y: 0, width: '100%', height: '100%', fill: '#ffffff' }),
        h('path', { d: shape.path, fill: '#000000' }),
      ),
    )
  }

  function phaseText(status) {
    const s = lower(status)
    if (s === 'scaned' || s === 'scanned' || s === 'scaned_but_redirect') return tx('scanScanned')
    if (s === 'confirmed' || s === 'completed' || s === 'success') return tx('scanConfirmed')
    if (s === 'wait') return tx('scanWaiting')
    if (s === 'expired') return tx('scanExpired')
    if (s === 'cancelled' || s === 'canceled') return tx('scanCancelled')
    if (s === 'error') return tx('scanFailed', { error: '' })
    return tx('scanStatus', { status: status || '-' })
  }

  const isQrMatrix = (value) =>
    Boolean(value) &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Number.isInteger(value.size) &&
    Array.isArray(value.rows)

  // ── account card ──────────────────────────────────────────────────────────

  function AccountCard(props) {
    const account = props.account || {}
    const accountId = String(account.id || '')
    const uiStatus = classifyStatus(account)
    const loginActive =
      lower(account.loginStatus) === 'wait' ||
      lower(account.loginStatus) === 'scaned' ||
      lower(account.loginStatus) === 'scaned_but_redirect'
    const open = Boolean(props.expanded) || !account.hasToken

    const [dmPolicy, setDmPolicy] = React.useState(
      account.dmPolicy === 'open' ? 'open' : 'allowlist',
    )
    const [allowedText, setAllowedText] = React.useState(
      Array.isArray(account.allowedUserIds) ? account.allowedUserIds.join('\n') : '',
    )
    const [busy, setBusy] = React.useState('')
    const [note, setNote] = React.useState(null)
    const [now, setNow] = React.useState(Date.now())

    React.useEffect(() => {
      if (account.dmPolicy === 'open' || account.dmPolicy === 'allowlist') setDmPolicy(account.dmPolicy)
      if (Array.isArray(account.allowedUserIds)) setAllowedText(account.allowedUserIds.join('\n'))
    }, [accountId, account.dmPolicy, account.allowedUserIds])

    React.useEffect(() => {
      if (!loginActive) return undefined
      const timer = setInterval(() => setNow(Date.now()), 1000)
      return () => clearInterval(timer)
    }, [loginActive])

    const setNotice = (type, text) => {
      const n = { type, text }
      setNote(n)
      if (props.onNotice) props.onNotice(n)
    }

    const savePolicy = async () => {
      setBusy('policy')
      setNote(null)
      try {
        const res = await call('globalSet', {
          botId: accountId,
          patch: { dmPolicy: dmPolicy, allowedUserIds: allowedText },
        })
        if (isErr(res)) {
          setNotice('error', errText(res))
          return
        }
        setNotice('success', tx('saved'))
        if (props.onChanged) props.onChanged()
      } finally {
        setBusy('')
      }
    }

    const toggleEnabled = async (checked) => {
      setBusy('toggle')
      try {
        const res = await call('botsSetEnabled', { botId: accountId, enabled: Boolean(checked) })
        if (isErr(res)) {
          setNotice('error', errText(res))
          return
        }
        if (props.onChanged) props.onChanged()
      } finally {
        setBusy('')
      }
    }

    const reconnect = async () => {
      setBusy('reconnect')
      try {
        const res = await call('botsReconnect', { botId: accountId })
        if (isErr(res)) {
          setNotice('error', errText(res))
          return
        }
        if (props.onChanged) props.onChanged()
      } finally {
        setBusy('')
      }
    }

    const signOut = async () => {
      setBusy('logout')
      try {
        const res = await call('logout', { botId: accountId })
        if (isErr(res)) {
          setNotice('error', errText(res))
          return
        }
        setNotice('success', tx('saved'))
        if (props.onChanged) props.onChanged()
      } finally {
        setBusy('')
      }
    }

    const startLogin = async () => {
      setBusy('login')
      setNote(null)
      try {
        const args = { botId: accountId }
        if (props.hostBotId) args.hostBotId = props.hostBotId
        const res = await call('loginStart', args)
        if (isErr(res)) {
          setNotice('error', errText(res))
          return
        }
        if (props.onChanged) props.onChanged()
      } finally {
        setBusy('')
      }
    }

    const cancelLogin = async () => {
      setBusy('cancel')
      try {
        // `keepDraft` keeps an existing account row; an unpaired draft is removed.
        const res = await call('pairCancel', { botId: accountId, keepDraft: true })
        if (isErr(res)) setNotice('error', errText(res))
        if (props.onChanged) props.onChanged()
      } finally {
        setBusy('')
      }
    }

    const openLoginUrl = async () => {
      const res = await call('openLoginUrl', { botId: accountId })
      if (isErr(res)) setNotice('error', errText(res))
    }

    const allowPeer = async () => {
      setBusy('allow')
      try {
        const res = await call('botsAllowPeer', { botId: accountId })
        if (isErr(res)) {
          setNotice('error', errText(res))
          return
        }
        setNotice('success', tx('saved'))
        if (props.onChanged) props.onChanged()
      } finally {
        setBusy('')
      }
    }

    const removeAccount = async () => {
      setBusy('delete')
      try {
        const res = await call('botsRemove', { accountId: accountId })
        if (isErr(res)) {
          setNotice('error', errText(res))
          return
        }
        if (props.onChanged) props.onChanged()
      } finally {
        setBusy('')
      }
    }

    const bindTo = async (botId) => {
      setBusy('bind')
      try {
        const res = await call('bindAccount', { accountId: accountId, botId: String(botId || '') })
        if (isErr(res)) {
          setNotice('error', errText(res))
          return
        }
        if (props.onChanged) props.onChanged()
      } finally {
        setBusy('')
      }
    }

    const denied = account.denied && typeof account.denied === 'object' ? account.denied : null
    const deniedId =
      (typeof account.deniedPreview === 'string' && account.deniedPreview) ||
      (denied && typeof denied.id === 'string' ? denied.id : '')

    const remaining = account.loginExpiresAt ? Math.max(0, Number(account.loginExpiresAt) - now) : 0
    const remainingSec = Math.ceil(remaining / 1000)

    const headerChildren = [
      h(
        'span',
        { key: 'label', style: { fontWeight: 600 } },
        account.label || accountId || tx('title'),
      ),
      account.accountId
        ? h(Text, { key: 'hint', type: 'secondary', style: { marginLeft: 8, fontSize: 12 } }, String(account.accountId))
        : null,
      h(
        Tag,
        { key: 'state', color: STATUS_COLOR[uiStatus] || 'default', style: { marginLeft: 8 } },
        tx('state.' + uiStatus),
      ),
      typeof account.queue === 'number' && account.queue > 0
        ? h(
            Text,
            { key: 'queue', type: 'secondary', style: { marginLeft: 8, fontSize: 12 } },
            tx('queue', { count: account.queue }),
          )
        : null,
    ]

    const actions = h(
      Space,
      { key: 'actions', size: 'small' },
      h(Switch, {
        size: 'small',
        checked: account.enabled !== false,
        disabled: busy === 'toggle',
        'aria-label': tx('enable'),
        onChange: (checked) => void toggleEnabled(checked),
      }),
      h(
        Button,
        { size: 'small', loading: busy === 'reconnect', onClick: () => void reconnect() },
        tx('reconnect'),
      ),
      h(
        Button,
        { size: 'small', onClick: () => props.onToggleExpand && props.onToggleExpand(accountId) },
        props.expanded ? tx('collapse') : tx('configure'),
      ),
      h(
        Popconfirm,
        {
          title: tx('logoutConfirm'),
          okText: tx('common.ok'),
          cancelText: tx('cancel'),
          onConfirm: () => void signOut(),
        },
        h(Button, { size: 'small', loading: busy === 'logout' }, tx('logout')),
      ),
      h(
        Popconfirm,
        {
          title: tx('deleteConfirm'),
          okText: tx('common.ok'),
          cancelText: tx('cancel'),
          onConfirm: () => void removeAccount(),
        },
        h(Button, { size: 'small', danger: true, loading: busy === 'delete' }, tx('delete')),
      ),
    )

    const sections = [
      h(
        'div',
        {
          key: 'header',
          style: {
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
          },
        },
        h('div', { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap' } }, headerChildren),
        actions,
      ),
    ]

    if (account.hostBotId) {
      sections.push(
        h(
          Text,
          { key: 'bound-to', type: 'secondary', style: { display: 'block', marginTop: 6, fontSize: 12 } },
          tx('currentBot', { name: account.hostBotName || account.hostBotId }),
        ),
      )
    }
    if (account.hostBotId && account.hostBotEnabled === false) {
      sections.push(
        h(Alert, {
          key: 'bot-disabled',
          type: 'warning',
          showIcon: true,
          style: { marginTop: 8 },
          message: tx('botPluginDisabled'),
        }),
      )
    }
    if (!account.hostBotId) {
      const botOptions = (props.hostBots || [])
        .filter((b) => b && typeof b.id === 'string')
        .map((b) => ({ value: b.id, label: (b.name || b.id) + (b.id === 'default' ? '' : ' (' + b.id + ')') }))
      sections.push(
        h(
          'div',
          { key: 'bind-row', style: { marginTop: 8, display: 'flex', alignItems: 'center', gap: 8 } },
          h(Text, { type: 'secondary', style: { fontSize: 12 } }, tx('bindToBot')),
          h(Select, {
            value: undefined,
            placeholder: tx('unbound'),
            style: { width: 240 },
            disabled: busy === 'bind' || botOptions.length === 0,
            onChange: (value) => void bindTo(value),
            options: botOptions,
          }),
        ),
        h(Alert, {
          key: 'unbound-hint',
          type: 'info',
          showIcon: true,
          style: { marginTop: 8 },
          message: tx('unboundHint'),
        }),
      )
    }
    if (account.lastError) {
      sections.push(
        h(Alert, {
          key: 'last-error',
          type: 'error',
          showIcon: true,
          style: { marginTop: 8 },
          message: tx('lastError') + ': ' + String(account.lastError),
        }),
      )
    }
    if (denied || deniedId) {
      sections.push(
        h(Alert, {
          key: 'denied',
          type: 'warning',
          showIcon: true,
          style: { marginTop: 8 },
          message: tx('deniedTitle'),
          description: deniedId ? tx('deniedDesc', { id: deniedId }) : undefined,
          action: h(
            Button,
            { size: 'small', loading: busy === 'allow', onClick: () => void allowPeer() },
            tx('allowPeer'),
          ),
        }),
      )
    }
    if (note) {
      sections.push(
        h(Alert, {
          key: 'note',
          type: note.type || 'info',
          showIcon: true,
          style: { marginTop: 8 },
          message: String(note.text || ''),
        }),
      )
    }
    if (!account.hasToken) {
      sections.push(
        h(Alert, {
          key: 'setup-hint',
          type: 'info',
          showIcon: true,
          style: { marginTop: 8 },
          message: tx('setupHint'),
        }),
      )
    }

    if (open) {
      const loginActions = h(
        Space,
        { key: 'login-actions', size: 'small', style: { marginTop: 8 } },
        h(
          Button,
          {
            size: 'small',
            type: 'primary',
            loading: busy === 'login',
            onClick: () => void startLogin(),
          },
          account.hasToken ? tx('loginAccount') : tx('scanToLogin'),
        ),
        loginActive
          ? h(
              Button,
              { size: 'small', loading: busy === 'cancel', onClick: () => void cancelLogin() },
              tx('cancel'),
            )
          : null,
        loginActive
          ? h(Button, { size: 'small', onClick: () => void openLoginUrl() }, tx('openLoginUrl'))
          : null,
      )

      const loginPanel = loginActive
        ? h(
            'div',
            { key: 'login-panel', style: { marginTop: 10 } },
            account.qr ? h(QrView, { qr: account.qr, label: tx('scanHint') }) : null,
            account.qr
              ? h(Text, { type: 'secondary', style: { display: 'block', marginTop: 6 } }, tx('scanHint'))
              : null,
            h(
              Text,
              { type: 'secondary', style: { display: 'block', marginTop: 4 } },
              phaseText(account.loginStatus),
            ),
            remaining > 0
              ? h(
                  Text,
                  { type: 'secondary', style: { display: 'block', marginTop: 2 } },
                  tx('scanExpires', { seconds: remainingSec }),
                )
              : null,
          )
        : null

      const policyFields = [
        h(
          'div',
          { key: 'policy-row', style: { marginTop: 12, display: 'flex', alignItems: 'center', gap: 8 } },
          h(Text, { type: 'secondary', style: { fontSize: 12 } }, tx('dmPolicy')),
          h(Select, {
            value: dmPolicy,
            style: { width: 160 },
            onChange: (value) => setDmPolicy(value === 'open' ? 'open' : 'allowlist'),
            options: [
              { value: 'allowlist', label: tx('dmPolicy.allowlist') },
              { value: 'open', label: tx('dmPolicy.open') },
            ],
          }),
        ),
        h(
          'div',
          { key: 'allowed-label', style: { marginTop: 8 } },
          h(Text, { type: 'secondary', style: { display: 'block', fontSize: 12 } }, tx('allowedUserIds')),
          h(TextArea, {
            value: allowedText,
            autoSize: { minRows: 2, maxRows: 6 },
            onChange: (e) => setAllowedText(e && e.target ? e.target.value : ''),
          }),
        ),
        h(
          'div',
          { key: 'policy-save-row', style: { marginTop: 8 } },
          h(
            Button,
            { size: 'small', loading: busy === 'policy', onClick: () => void savePolicy() },
            tx('savePolicy'),
          ),
        ),
      ]

      sections.push(
        h(
          'div',
          {
            key: 'setup',
            style: {
              marginTop: 10,
              paddingTop: 10,
              borderTop: '1px solid var(--ft-border, rgba(128,128,128,0.2))',
            },
          },
          loginActions,
          loginPanel,
          policyFields,
        ),
      )
    }

    return h(Card, { size: 'small', style: { marginBottom: 12 } }, sections)
  }

  // ── main plugin.config seat component ─────────────────────────────────────

  function WechatConfigPanel(propsArg) {
    const props = propsArg && typeof propsArg === 'object' ? propsArg : {}
    const fixedBotId = typeof props.botId === 'string' && props.botId.trim() ? props.botId.trim() : ''
    const [hostBots, setHostBots] = React.useState([])
    const [selectedBotId, setSelectedBotId] = React.useState(fixedBotId || 'default')
    const [status, setStatus] = React.useState(null)
    const [loading, setLoading] = React.useState(true)
    const [busy, setBusy] = React.useState('')
    const [notice, setNotice] = React.useState(null)
    const [expandedId, setExpandedId] = React.useState('')

    const effectiveBotId = fixedBotId || selectedBotId || 'default'

    React.useEffect(() => {
      if (fixedBotId) setSelectedBotId(fixedBotId)
    }, [fixedBotId])

    const loadHostBots = async () => {
      const res = await call('listBots', {})
      if (isErr(res)) return []
      const list = normalizeBots(res)
      setHostBots(list)
      return list
    }

    const loadStatus = async () => {
      // Fetch the whole channel status: filtering happens client-side so an
      // UNBOUND account stays visible (it is the one that needs binding).
      const res = await call('getStatus', {})
      if (isErr(res)) {
        setStatus(null)
        return null
      }
      setStatus(res || null)
      return res || null
    }

    React.useEffect(() => {
      let alive = true
      const boot = async () => {
        const list = await loadHostBots()
        if (!alive) return
        if (!fixedBotId) {
          const hasDefault = list.some((b) => b && b.id === 'default')
          const preferred = hasDefault ? 'default' : (list[0] && list[0].id) || 'default'
          setSelectedBotId((prev) => (prev && list.some((b) => b && b.id === prev) ? prev : preferred))
        }
      }
      void boot()
      return () => {
        alive = false
      }
    }, [fixedBotId])

    React.useEffect(() => {
      let alive = true
      setLoading(true)
      call('getStatus', {}).then((res) => {
        if (!alive) return
        if (!isErr(res)) setStatus(res || null)
        setLoading(false)
      })
      const timer = setInterval(() => {
        call('getStatus', {}).then((res) => {
          if (alive && !isErr(res)) setStatus(res || null)
        })
      }, 5000)
      return () => {
        alive = false
        clearInterval(timer)
      }
    }, [])

    const addAccount = async () => {
      setBusy('add')
      setNotice(null)
      try {
        // Adding an account always targets a Bot: the backend creates the row AND
        // starts the QR login already pinned to it (bindings land on confirmation).
        const args = { hostBotId: effectiveBotId, bot: { label: tx('defaultAccountName'), enabled: false } }
        const res = await call('botsAdd', args)
        if (isErr(res)) {
          setNotice({ type: 'error', text: errText(res) })
          return
        }
        const newId = res && res.bot && res.bot.id ? String(res.bot.id) : ''
        if (newId) setExpandedId(newId)
        await loadStatus()
      } finally {
        setBusy('')
      }
    }

    const refreshAll = async () => {
      await loadHostBots()
      await loadStatus()
    }

    const toggleGlobal = async (checked) => {
      setBusy('global')
      try {
        const res = await call('globalSet', { enabled: Boolean(checked) })
        if (isErr(res)) {
          setNotice({ type: 'error', text: errText(res) })
          return
        }
        await loadStatus()
      } finally {
        setBusy('')
      }
    }

    const selectedBot = hostBots.find((b) => b && b.id === effectiveBotId) || null
    const enabled = Boolean(status && status.enabled !== false && (status.config ? status.config.enabled !== false : true))
    const allAccounts = status && Array.isArray(status.bots) ? status.bots : []
    const accounts = fixedBotId
      ? allAccounts.filter((a) => a && a.hostBotId === fixedBotId)
      : allAccounts

    const botPicker = fixedBotId
      ? h(
          Text,
          { type: 'secondary', style: { display: 'block', marginBottom: 12 } },
          tx('currentBot', { name: selectedBot ? selectedBot.name || selectedBot.id : fixedBotId }),
        )
      : h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 } },
          h(Text, { style: { fontSize: 12 } }, tx('botPicker')),
          h(Select, {
            value: effectiveBotId,
            style: { width: 240 },
            onChange: (value) => {
              setSelectedBotId(String(value || 'default'))
              setExpandedId('')
              setNotice(null)
            },
            options:
              hostBots.length > 0
                ? hostBots
                    .filter((b) => b && typeof b.id === 'string')
                    .map((b) => ({
                      value: b.id,
                      label: (b.name || b.id) + (b.id === 'default' ? '' : ' (' + b.id + ')'),
                    }))
                : [{ value: 'default', label: tx('noBots') }],
          }),
        )

    const topActions = h(
      Space,
      { style: { marginBottom: 12 } },
      h(
        Button,
        { size: 'small', loading: busy === 'global', onClick: () => void toggleGlobal(!enabled) },
        tx('globalEnabled') + ': ' + (enabled ? 'ON' : 'OFF'),
      ),
      h(Button, { size: 'small', onClick: () => void refreshAll(), loading: loading }, tx('refresh')),
      h(
        Button,
        { size: 'small', type: 'primary', loading: busy === 'add', onClick: () => void addAccount() },
        tx('addAccount'),
      ),
    )

    const botMissing =
      fixedBotId && hostBots.length > 0 && !selectedBot
        ? h(Alert, {
            type: 'warning',
            showIcon: true,
            style: { marginBottom: 12 },
            message: tx('botMissing'),
          })
        : null

    const accountList =
      accounts.length === 0
        ? h(Text, { type: 'secondary' }, tx('noAccounts'))
        : accounts.map((account) => {
            const id = String(account.id || '')
            return h(AccountCard, {
              key: id || String(account.accountId || Math.random()),
              account: account,
              hostBotId: account.hostBotId || '',
              hostBots: hostBots,
              expanded: expandedId === id,
              onToggleExpand: (nextId) => setExpandedId((prev) => (prev === nextId ? '' : nextId)),
              onChanged: () => void loadStatus(),
              onNotice: (n) => setNotice(n),
            })
          })

    return h(
      'div',
      { style: { padding: 8 } },
      h(Title, { level: 5, style: { marginTop: 0, marginBottom: 8 } }, tx('title')),
      botPicker,
      botMissing,
      topActions,
      notice
        ? h(Alert, {
            type: notice.type || 'info',
            showIcon: true,
            style: { marginBottom: 12 },
            message: String(notice.text || ''),
          })
        : null,
      loading && !status ? h(Spin, { size: 'small' }) : null,
      h(Title, { level: 5, style: { marginTop: 12, marginBottom: 8, fontSize: 14 } }, tx('accountsTitle')),
      accountList,
    )
  }

  const dispose = slots.register(
    { name: 'plugin.config', id: 'wechat-channel', order: 41, registrant: 'wechat-channel' },
    WechatConfigPanel,
  )
  return () => {
    if (typeof dispose === 'function') dispose()
  }
}
