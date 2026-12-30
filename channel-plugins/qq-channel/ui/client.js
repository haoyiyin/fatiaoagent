// qq-channel/ui/client.js — renderer half for the standalone QQ channel plugin.
//
// No import / require / JSX: the host evaluates this string with React + antd
// as closure symbols and `ctx = { slots, t, chrome, config, assets, fatiao,
// settings, host, net }`. Every backend call goes through `ctx.host.call`.
//
// Seats:
//   plugin.config  id === 'qq-channel'  → QQ account manager + pairing UI
//
// Props:
//   props.botId  when opened from a Bot's Plugins tab: manage accounts for that
//                host bot directly (no dropdown).
//   omitted      when opened from global Plugins: fetch `listBots` and show a
//                Bot picker (defaults to `default` or the first host bot).
return (ctx) => {
  const h = React.createElement
  const { slots, host } = ctx || {}

  // Defensive antd lookups: the author-time dry-run proxies antd members to
  // inert host tags / null-answering functions, so nested members must not be
  // assumed at evaluation time.
  const Typography = antd.Typography || {}
  const Text = Typography.Text || 'span'
  const Paragraph = Typography.Paragraph || 'span'
  const Title = Typography.Title || 'h5'
  const Button = antd.Button || 'button'
  const Input = antd.Input || 'input'
  const Secret = (antd.Input && antd.Input.Password) || Input
  const TextArea = (antd.Input && antd.Input.TextArea) || Input
  const Select = antd.Select || 'select'
  const Switch = antd.Switch || 'input'
  const Tag = antd.Tag || 'span'
  const Alert = antd.Alert || 'div'
  const Card = antd.Card || 'div'
  const Space = antd.Space || 'div'
  const Spin = antd.Spin || 'span'
  const Popconfirm = antd.Popconfirm || 'span'

  // ── i18n ──────────────────────────────────────────────────────────────────

  const FALLBACK_ZH = {
    'title': 'QQ 渠道',
    'botPicker': '选择 Bot',
    'currentBot': '当前 Bot：{name}',
    'globalEnabled': '渠道总开关',
    'refresh': '刷新',
    'addAccount': '添加 QQ 账号',
    'accountsTitle': 'QQ 账号',
    'noAccounts': '当前 Bot 还没有绑定 QQ 账号。',
    'noBots': '没有可用的 Bot',
    'loading': '加载中…',
    'actionFailed': '操作失败',
    'saved': '已保存',
    'defaultAccountLabel': 'QQ Bot',
    'unbound': '未绑定',
    'enable': '启用',
    'reconnect': '重连',
    'delete': '删除',
    'deleteConfirm': '删除该 QQ 账号及其凭据？',
    'configure': '配置',
    'collapse': '收起',
    'scanToBind': '扫码绑定',
    'cancel': '取消',
    'common.ok': '确定',
    'scanHint': '用手机 QQ 扫码完成绑定',
    'scanExpires': '二维码剩余 {seconds} 秒',
    'scanExpired': '二维码已过期',
    'scanError': '扫码绑定失败：{error}',
    'scanPending': '等待扫码',
    'scanCompleted': '绑定完成',
    'scanCancelled': '已取消',
    'scanStatus': '状态：{status}',
    'manualCredentials': '手动填写凭据',
    'appId': 'AppID',
    'appSecret': 'AppSecret',
    'appSecretSaved': '已保存，留空即不修改',
    'saveAndConnect': '保存并连接',
    'openPlatform': '打开 QQ 开放平台',
    'dmPolicy': '私聊策略',
    'dmPolicy.allowlist': '白名单',
    'dmPolicy.open': '所有人',
    'allowedUserIds': '允许的用户 ID（每行一个）',
    'savePolicy': '保存策略',
    'deniedTitle': '有发送者被白名单拦截',
    'deniedDesc': '发送者 {id} 不在白名单中。',
    'allowSender': '允许此发送者',
    'lastError': '最近错误',
    'queue': '待发送 {count} 条',
    'setupHint': '请扫码绑定或填写 AppID 与 AppSecret。',
    'botPluginDisabled': '该 Bot 已停用 QQ 渠道插件。',
    'botMissing': '找不到 Bot。',
    'state.connected': '已连接',
    'state.connecting': '连接中',
    'state.waiting_qr': '等待扫码',
    'state.error': '异常',
    'state.paused': '已暂停',
    'state.setup_required': '需要配置',
  }
  const FALLBACK_EN = {
    'title': 'QQ Channel',
    'botPicker': 'Bot',
    'currentBot': 'Current bot: {name}',
    'globalEnabled': 'Channel enabled',
    'refresh': 'Refresh',
    'addAccount': 'Add QQ account',
    'accountsTitle': 'QQ accounts',
    'noAccounts': 'No QQ accounts are bound to this bot yet.',
    'noBots': 'No bots available',
    'loading': 'Loading…',
    'actionFailed': 'Action failed',
    'saved': 'Saved',
    'defaultAccountLabel': 'QQ Bot',
    'unbound': 'Unbound',
    'enable': 'Enabled',
    'reconnect': 'Reconnect',
    'delete': 'Delete',
    'deleteConfirm': 'Delete this QQ account and its credentials?',
    'configure': 'Configure',
    'collapse': 'Collapse',
    'scanToBind': 'Scan to bind',
    'cancel': 'Cancel',
    'common.ok': 'OK',
    'scanHint': 'Scan with mobile QQ to finish binding',
    'scanExpires': 'QR expires in {seconds}s',
    'scanExpired': 'QR code expired',
    'scanError': 'Pairing failed: {error}',
    'scanPending': 'Waiting for scan',
    'scanCompleted': 'Binding complete',
    'scanCancelled': 'Cancelled',
    'scanStatus': 'Status: {status}',
    'manualCredentials': 'Manual credentials',
    'appId': 'AppID',
    'appSecret': 'AppSecret',
    'appSecretSaved': 'Saved — leave empty to keep it',
    'saveAndConnect': 'Save and connect',
    'openPlatform': 'Open QQ Open Platform',
    'dmPolicy': 'DM policy',
    'dmPolicy.allowlist': 'Allowlist',
    'dmPolicy.open': 'Open',
    'allowedUserIds': 'Allowed user IDs (one per line)',
    'savePolicy': 'Save policy',
    'deniedTitle': 'A sender was blocked by the allowlist',
    'deniedDesc': 'Sender {id} is not on the allowlist.',
    'allowSender': 'Allow this sender',
    'lastError': 'Last error',
    'queue': 'Pending: {count}',
    'setupHint': 'Scan to bind or enter AppID and AppSecret.',
    'botPluginDisabled': 'QQ channel is disabled for this bot.',
    'botMissing': 'Bot not found.',
    'state.connected': 'Connected',
    'state.connecting': 'Connecting',
    'state.waiting_qr': 'Waiting for QR scan',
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
    const full = 'plugin.qq-channel.' + key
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
  const nonMasked = (v) => {
    const s = typeof v === 'string' ? v.trim() : ''
    return s !== '' && !/^[*•·]+$/.test(s)
  }
  const accountConfigured = (acc) => {
    if (!acc) return false
    return Boolean(acc.hasSecret || nonEmpty(acc.appIdHint) || nonMasked(acc.appId))
  }

  const STATUS_COLOR = {
    connected: 'success',
    waiting_qr: 'processing',
    connecting: 'processing',
    error: 'error',
    paused: 'default',
    setup_required: 'warning',
  }

  function classifyStatus(account, pairActive) {
    if (!account) return 'setup_required'
    const state = lower(account.state || account.status)
    if (account.connected === true || state === 'connected' || state === 'online') return 'connected'
    if (pairActive || state === 'waiting_qr' || state === 'waiting-qr') return 'waiting_qr'
    if (state === 'connecting' || state === 'retrying' || state === 'starting') return 'connecting'
    if (
      state === 'error' ||
      state === 'expired' ||
      (accountConfigured(account) && nonEmpty(account.lastError) && state !== 'idle' && state !== 'disabled')
    ) {
      return 'error'
    }
    if (
      account.enabled === false ||
      state === 'disabled' ||
      state === 'stopped' ||
      account.hostBotEnabled === false
    ) {
      return 'paused'
    }
    if (!accountConfigured(account)) return 'setup_required'
    if (state === 'incomplete' || state === 'setup_required') return 'setup_required'
    return account.enabled === false ? 'paused' : 'connecting'
  }

  // Compact QR matrix → SVG path with a 4-module white quiet zone. NEVER a
  // data: URL and NEVER innerHTML: the SVG is built from React elements.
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
    if (s === 'completed' || s === 'success') return tx('scanCompleted')
    if (s === 'expired') return tx('scanExpired')
    if (s === 'cancelled' || s === 'canceled') return tx('scanCancelled')
    if (s === 'error') return tx('scanError', { error: '' })
    if (s === 'pending') return tx('scanPending')
    return tx('scanStatus', { status: status || '-' })
  }

  // ── account card ──────────────────────────────────────────────────────────

  function AccountCard(props) {
    const account = props.account || {}
    const accountId = String(account.id || '')
    const pairHere = Boolean(props.pair && props.pair.active && props.pair.accountId === accountId)
    const uiStatus = classifyStatus(account, pairHere)
    const configured = accountConfigured(account)
    const open = Boolean(props.expanded) || !configured

    const [appId, setAppId] = React.useState('')
    const [appSecret, setAppSecret] = React.useState('')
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
      if (!pairHere) return undefined
      const timer = setInterval(() => setNow(Date.now()), 1000)
      return () => clearInterval(timer)
    }, [pairHere])

    const setNotice = (type, text) => {
      setNote({ type, text })
      if (props.onNotice) props.onNotice({ type, text })
    }

    const saveCredentials = async () => {
      setBusy('save')
      setNote(null)
      try {
        const patch = { enabled: true }
        if (appId.trim()) patch.appId = appId.trim()
        if (appSecret.trim()) patch.appSecret = appSecret.trim()
        const res = await call('botsUpdate', { accountId: accountId, patch: patch })
        if (isErr(res)) {
          setNotice('error', errText(res, tx('actionFailed')))
          return
        }
        // Never keep the secret in renderer state after a successful save.
        setAppId('')
        setAppSecret('')
        setNotice('success', tx('saved'))
        if (props.onChanged) props.onChanged()
      } finally {
        setBusy('')
      }
    }

    const savePolicy = async () => {
      setBusy('policy')
      setNote(null)
      try {
        const res = await call('botsUpdate', {
          accountId: accountId,
          patch: { dmPolicy: dmPolicy, allowedUserIds: allowedText },
        })
        if (isErr(res)) {
          setNotice('error', errText(res, tx('actionFailed')))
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
        const res = await call('botsSetEnabled', { accountId: accountId, enabled: Boolean(checked) })
        if (isErr(res)) {
          setNotice('error', errText(res, tx('actionFailed')))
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
        const res = await call('botsReconnect', { accountId: accountId })
        if (isErr(res)) {
          setNotice('error', errText(res, tx('actionFailed')))
          return
        }
        if (props.onChanged) props.onChanged()
      } finally {
        setBusy('')
      }
    }

    const allowSender = async () => {
      setBusy('allow')
      try {
        const res = await call('botsAllowPeer', { accountId: accountId })
        if (isErr(res)) {
          setNotice('error', errText(res, tx('actionFailed')))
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
        if (props.pairHere && props.onCancelPair) await props.onCancelPair()
        const res = await call('botsRemove', { accountId: accountId })
        if (isErr(res)) {
          setNotice('error', errText(res, tx('actionFailed')))
          return
        }
        if (props.onChanged) props.onChanged()
      } finally {
        setBusy('')
      }
    }

    const openPlatform = async () => {
      const res = await call('openPlatform', {})
      if (isErr(res)) setNotice('error', errText(res, tx('actionFailed')))
    }

    const denied = account.denied && typeof account.denied === 'object' ? account.denied : null
    const deniedId =
      (typeof account.deniedPreview === 'string' && account.deniedPreview) ||
      (denied && typeof denied.id === 'string' ? denied.id : '')
    const pair = props.pair && props.pair.accountId === accountId ? props.pair : null
    const remainingMs = pair && pair.active && pair.expiresInMs
      ? Math.max(0, pair.expiresInMs - (now - (pair.startedAt || Date.now())))
      : 0
    const remainingSec = Math.ceil(remainingMs / 1000)

    const headerChildren = [
      h(
        'span',
        { key: 'label', style: { fontWeight: 600 } },
        account.label || accountId || tx('title'),
      ),
      account.appIdHint
        ? h(Text, { key: 'hint', type: 'secondary', style: { marginLeft: 8, fontSize: 12 } }, account.appIdHint)
        : null,
      h(
        Tag,
        { key: 'state', color: STATUS_COLOR[uiStatus], style: { marginLeft: 8 } },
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
          title: tx('deleteConfirm'),
          okText: tx('common.ok'),
          cancelText: tx('cancel'),
          onConfirm: () => void removeAccount(),
        },
        h(
          Button,
          { size: 'small', danger: true, loading: busy === 'delete' },
          tx('delete'),
        ),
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

    if (account.hostBotEnabled === false) {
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
            { size: 'small', loading: busy === 'allow', onClick: () => void allowSender() },
            tx('allowSender'),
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
    if (!configured) {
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
      const pairActions = h(
        Space,
        { key: 'pair-actions', size: 'small', style: { marginTop: 8 } },
        h(
          Button,
          {
            size: 'small',
            type: 'primary',
            loading: busy === 'pair' || pairHere,
            onClick: () => props.onStartPair && props.onStartPair(accountId),
          },
          tx('scanToBind'),
        ),
        pairHere
          ? h(
              Button,
              { size: 'small', onClick: () => props.onCancelPair && props.onCancelPair() },
              tx('cancel'),
            )
          : null,
        h(
          Button,
          { size: 'small', onClick: () => void openPlatform() },
          tx('openPlatform'),
        ),
      )

      const pairPanel = pair
        ? h(
            'div',
            { key: 'pair-panel', style: { marginTop: 10 } },
            pair.qr ? h(QrView, { qr: pair.qr, label: tx('scanHint') }) : null,
            pair.qr
              ? h(Text, { type: 'secondary', style: { display: 'block', marginTop: 6 } }, tx('scanHint'))
              : null,
            h(
              Text,
              { type: 'secondary', style: { display: 'block', marginTop: 4 } },
              phaseText(pair.status),
            ),
            pair.active && pair.expiresInMs
              ? h(
                  Text,
                  { type: 'secondary', style: { display: 'block', marginTop: 2 } },
                  tx('scanExpires', { seconds: remainingSec }),
                )
              : null,
            lower(pair.status) === 'expired'
              ? h(Text, { type: 'secondary', style: { display: 'block', marginTop: 2 } }, tx('scanExpired'))
              : null,
            pair.error
              ? h(Alert, {
                  type: 'error',
                  showIcon: true,
                  style: { marginTop: 6 },
                  message: tx('scanError', { error: String(pair.error) }),
                })
              : null,
          )
        : null

      const manualFields = [
        h(
          'label',
          { key: 'appid-label', style: { display: 'block', marginTop: 8 } },
          h(Text, { type: 'secondary', style: { display: 'block', fontSize: 12 } }, tx('appId')),
          h(Input, {
            value: appId,
            placeholder: account.appIdHint || tx('appId'),
            autoComplete: 'off',
            onChange: (e) => setAppId(e && e.target ? e.target.value : ''),
          }),
        ),
        h(
          'label',
          { key: 'secret-label', style: { display: 'block', marginTop: 8 } },
          h(Text, { type: 'secondary', style: { display: 'block', fontSize: 12 } }, tx('appSecret')),
          h(Secret, {
            value: appSecret,
            placeholder: account.hasSecret ? tx('appSecretSaved') : tx('appSecret'),
            autoComplete: 'new-password',
            onChange: (e) => setAppSecret(e && e.target ? e.target.value : ''),
          }),
        ),
        h(
          'div',
          { key: 'save-row', style: { marginTop: 8 } },
          h(
            Button,
            { size: 'small', loading: busy === 'save', onClick: () => void saveCredentials() },
            tx('saveAndConnect'),
          ),
        ),
      ]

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
          'label',
          { key: 'allowed-label', style: { display: 'block', marginTop: 8 } },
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
          pairActions,
          pairPanel,
          h(
            'details',
            { style: { marginTop: 10 } },
            h('summary', null, tx('manualCredentials')),
            manualFields,
          ),
          policyFields,
        ),
      )
    }

    return h(
      Card,
      { size: 'small', style: { marginBottom: 12 } },
      sections,
    )
  }

  // ── main plugin.config seat component ─────────────────────────────────────

  function QqConfigPanel(propsArg) {
    const props = propsArg && typeof propsArg === 'object' ? propsArg : {}
    const fixedBotId = typeof props.botId === 'string' && props.botId.trim() ? props.botId.trim() : ''
    const [hostBots, setHostBots] = React.useState([])
    const [selectedBotId, setSelectedBotId] = React.useState(fixedBotId || 'default')
    const [status, setStatus] = React.useState(null)
    const [loading, setLoading] = React.useState(true)
    const [busy, setBusy] = React.useState('')
    const [notice, setNotice] = React.useState(null)
    const [expandedId, setExpandedId] = React.useState('')
    const [pair, setPair] = React.useState({
      active: false,
      accountId: '',
      hostBotId: '',
      status: 'idle',
      qr: null,
      expiresInMs: 0,
      startedAt: 0,
      error: '',
    })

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

    const loadStatus = async (botId) => {
      const target = botId || effectiveBotId
      const res = await call('getStatus', { botId: target })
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
        const botsRes = await call('listBots', {})
        if (!alive) return
        let list = []
        if (!isErr(botsRes)) {
          list = normalizeBots(botsRes)
          setHostBots(list)
        }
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
      const target = fixedBotId || selectedBotId || 'default'
      setLoading(true)
      call('getStatus', { botId: target }).then((res) => {
        if (!alive) return
        if (!isErr(res)) setStatus(res || null)
        setLoading(false)
      })
      const timer = setInterval(() => {
        call('getStatus', { botId: target }).then((res) => {
          if (alive && !isErr(res)) setStatus(res || null)
        })
      }, 5000)
      return () => {
        alive = false
        clearInterval(timer)
      }
    }, [fixedBotId, selectedBotId])

    // Poll the scan-to-bind status machine while a QR is active.
    React.useEffect(() => {
      if (!pair.active) return undefined
      let alive = true
      let inFlight = false
      const target = fixedBotId || selectedBotId || 'default'
      const tick = async () => {
        if (inFlight) return
        inFlight = true
        try {
          const res = await call('pairStatus', {})
          if (!alive || isErr(res) || !res) return
          const st = String(res.status || '')
          const terminal = st === 'completed' || st === 'expired' || st === 'error' || st === 'idle'
          setPair((prev) => ({
            ...prev,
            status: st || prev.status,
            qr: res.qr && isQrMatrix(res.qr) ? res.qr : terminal ? null : prev.qr,
            expiresInMs: Number(res.expiresInMs) > 0 ? Number(res.expiresInMs) : prev.expiresInMs,
            error: res.error ? String(res.error) : prev.error,
            active: terminal ? false : prev.active,
          }))
          if (terminal) {
            if (st === 'completed') {
              setNotice({ type: 'success', text: tx('scanCompleted') })
              await loadStatus(target)
            } else if (st === 'error' && res.error) {
              setNotice({ type: 'error', text: tx('scanError', { error: String(res.error) }) })
            }
          }
        } finally {
          inFlight = false
        }
      }
      const timer = setInterval(() => void tick(), 800)
      void tick()
      return () => {
        alive = false
        clearInterval(timer)
      }
    }, [pair.active, pair.accountId, fixedBotId, selectedBotId])

    const startPair = async (accountId) => {
      setBusy('pair')
      setNotice(null)
      try {
        const res = await call('pairStart', { botId: effectiveBotId, accountId: accountId })
        if (isErr(res)) {
          setNotice({ type: 'error', text: errText(res, tx('actionFailed')) })
          return
        }
        setPair({
          active: true,
          accountId: accountId || '',
          hostBotId: effectiveBotId,
          status: 'pending',
          qr: res && isQrMatrix(res.qr) ? res.qr : null,
          expiresInMs: Number(res && res.expiresInMs) > 0 ? Number(res.expiresInMs) : 0,
          startedAt: Date.now(),
          error: '',
        })
      } finally {
        setBusy('')
      }
    }

    const cancelPair = async () => {
      setPair((prev) => ({ ...prev, active: false, qr: null, status: 'cancelled' }))
      const res = await call('pairCancel', {})
      if (isErr(res)) setNotice({ type: 'error', text: errText(res, tx('actionFailed')) })
    }

    const addAccount = async () => {
      setBusy('add')
      setNotice(null)
      try {
        const res = await call('botsAdd', {
          botId: effectiveBotId,
          account: { label: tx('defaultAccountLabel'), enabled: false },
        })
        if (isErr(res)) {
          setNotice({ type: 'error', text: errText(res, tx('actionFailed')) })
          return
        }
        const newId = res && res.bot && res.bot.id ? String(res.bot.id) : ''
        if (newId) setExpandedId(newId)
        await loadStatus(effectiveBotId)
        // Refresh host bot bindings view if the backend returned an updated list.
        if (res && Array.isArray(res.bots) && status && Array.isArray(status.bots)) {
          /* status is reloaded above */
        }
      } finally {
        setBusy('')
      }
    }

    const refreshAll = async () => {
      await loadHostBots()
      await loadStatus(effectiveBotId)
    }

    const toggleGlobal = async (checked) => {
      setBusy('global')
      try {
        const res = await call('globalSet', { enabled: Boolean(checked) })
        if (isErr(res)) {
          setNotice({ type: 'error', text: errText(res, tx('actionFailed')) })
          return
        }
        await loadStatus(effectiveBotId)
      } finally {
        setBusy('')
      }
    }

    const selectedBot = hostBots.find((b) => b && b.id === effectiveBotId) || null
    const enabled = Boolean(status && status.enabled !== false && (status.config ? status.config.enabled !== false : true))
    const allAccounts = status && Array.isArray(status.bots) ? status.bots : []
    const accounts = allAccounts.filter((a) => !a.hostBotId || a.hostBotId === effectiveBotId)

    const botPicker = fixedBotId
      ? h(
          Text,
          { type: 'secondary', style: { display: 'block', marginBottom: 12 } },
          tx('currentBot', {
            name: selectedBot ? (selectedBot.name || selectedBot.id) : fixedBotId,
          }),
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
            options: hostBots.length > 0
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
      h(
        Button,
        { size: 'small', onClick: () => void refreshAll(), loading: loading },
        tx('refresh'),
      ),
      h(
        Button,
        { size: 'small', type: 'primary', loading: busy === 'add', onClick: () => void addAccount() },
        tx('addAccount'),
      ),
    )

    const botMissing = fixedBotId && hostBots.length > 0 && !selectedBot
      ? h(Alert, {
          type: 'warning',
          showIcon: true,
          style: { marginBottom: 12 },
          message: tx('botMissing'),
        })
      : null

    const accountList = accounts.length === 0
      ? h(Text, { type: 'secondary' }, tx('noAccounts'))
      : accounts.map((account) =>
          h(AccountCard, {
            key: String(account.id || account.appIdHint || Math.random()),
            account: account,
            tx: tx,
            call: call,
            selectedBotId: effectiveBotId,
            expanded: expandedId === String(account.id || ''),
            onToggleExpand: (id) => setExpandedId((prev) => (prev === id ? '' : id)),
            pair: pair,
            pairHere: Boolean(pair.active && pair.accountId === String(account.id || '')),
            onStartPair: (id) => void startPair(id),
            onCancelPair: () => void cancelPair(),
            onChanged: () => void loadStatus(effectiveBotId),
            onNotice: (n) => setNotice(n),
          }),
        )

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

  function isQrMatrix(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    return Number.isInteger(value.size) && Array.isArray(value.rows)
  }

  const dispose = slots.register(
    { name: 'plugin.config', id: 'qq-channel', order: 40, registrant: 'qq-channel' },
    QqConfigPanel,
  )
  return () => {
    if (typeof dispose === 'function') dispose()
  }
}
