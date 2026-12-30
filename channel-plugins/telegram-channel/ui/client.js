// telegram-channel/ui/client.js — renderer half for the standalone Telegram
// channel plugin.
//
// No import / require / JSX: the host evaluates this string with React + antd
// as closure symbols and `ctx = { slots, t, chrome, config, assets, fatiao,
// settings, host, net }`. Every backend call goes through `ctx.host.call`.
//
// Seats:
//   plugin.config  id === 'telegram-channel'  → Telegram account manager
//
// Props:
//   props.botId  when opened from a Bot's Plugins tab: manage accounts bound to
//                that host bot directly (no dropdown).
//   omitted      when opened from global Plugins: fetch `listBots` and show a
//                host Bot picker (defaults to `default` or the first host bot).
return (ctx) => {
  const h = React.createElement
  const { slots, host } = ctx || {}

  // Defensive antd lookups: the author-time dry-run proxies antd members to
  // inert host tags / null-answering functions, so nested members must not be
  // assumed at evaluation time.
  const Typography = (antd && antd.Typography) || {}
  const Text = Typography.Text || 'span'
  const Paragraph = Typography.Paragraph || 'span'
  const Title = Typography.Title || 'h5'
  const Button = (antd && antd.Button) || 'button'
  const Input = (antd && antd.Input) || 'input'
  const Secret = (antd && antd.Input && antd.Input.Password) || Input
  const TextArea = (antd && antd.Input && antd.Input.TextArea) || Input
  const Select = (antd && antd.Select) || 'select'
  const Switch = (antd && antd.Switch) || 'input'
  const Tag = (antd && antd.Tag) || 'span'
  const Alert = (antd && antd.Alert) || 'div'
  const Card = (antd && antd.Card) || 'div'
  const Space = (antd && antd.Space) || 'div'
  const Spin = (antd && antd.Spin) || 'span'
  const Popconfirm = (antd && antd.Popconfirm) || 'span'

  // ── i18n ──────────────────────────────────────────────────────────────────

  const FALLBACK_ZH = {
    'title': 'Telegram 渠道',
    'subtitle': '通过 @BotFather 的 Bot Token 连接 Telegram，支持多个机器人账号。',
    'botPicker': '选择 Bot',
    'currentBot': '当前 Bot：{name}',
    'channelEnabled': '渠道开关',
    'refresh': '刷新',
    'addAccount': '添加 Telegram 机器人',
    'accountsTitle': 'Telegram 机器人账号',
    'noAccounts': '当前 Bot 还没有绑定 Telegram 机器人。',
    'noBots': '没有可用的 Bot',
    'loading': '加载中…',
    'actionFailed': '操作失败',
    'saved': '已保存',
    'defaultAccountLabel': 'Telegram 机器人',
    'enable': '启用',
    'reconnect': '重连',
    'delete': '删除',
    'deleteConfirm': '删除这个 Telegram 机器人账号及其令牌？',
    'configure': '配置',
    'collapse': '收起',
    'cancel': '取消',
    'common.ok': '确定',
    'openBotFather': '打开 @BotFather',
    'openBotFatherFailed': '无法打开浏览器，请手动访问 https://t.me/BotFather',
    'tokenLabel': 'Bot Token',
    'tokenPlaceholder': '从 @BotFather 复制，例如 123456789:AA…',
    'tokenSavedPlaceholder': '已保存，留空即不修改',
    'labelLabel': '显示名称',
    'labelPlaceholder': '例如：客服机器人',
    'saveAndConnect': '保存并连接',
    'verifyToken': '验证令牌',
    'verifiedAs': '已验证：@{username}',
    'verifiedOk': '令牌有效',
    'dmPolicy': '私聊策略',
    'dmPolicy.allowlist': '白名单',
    'dmPolicy.open': '所有人',
    'allowedUserIds': '允许的用户 ID（每行一个，支持 @用户名）',
    'allowedUserIdsPlaceholder': '例如：123456789 或 @alice',
    'savePolicy': '保存策略',
    'deniedTitle': '有发送者被白名单拦截',
    'deniedDesc': '发送者 {id} 不在白名单中。',
    'allowSender': '允许此发送者',
    'lastError': '最近错误',
    'queue': '待发送 {count} 条',
    'setupHint': '请填写 Bot Token（从 @BotFather 获取）并保存连接。',
    'apiSettings': '通道与 API 设置',
    'baseUrlLabel': 'Telegram Bot API 地址（可选代理）',
    'baseUrlPlaceholder': '默认 https://api.telegram.org',
    'saveBaseUrl': '保存 API 地址',
    'drainOutbox': '立即重试待发送',
    'drained': '已处理待发送队列',
    'botPluginDisabled': '该 Bot 已停用 Telegram 渠道插件。',
    'botMissing': '找不到 Bot。',
    'state.connected': '已连接',
    'state.connecting': '连接中',
    'state.error': '异常',
    'state.paused': '已暂停',
    'state.setup_required': '需要配置',
  }
  const FALLBACK_EN = {
    'title': 'Telegram Channel',
    'subtitle': 'Connect to Telegram with a Bot Token from @BotFather. Multiple bots per Fatiao bot are supported.',
    'botPicker': 'Bot',
    'currentBot': 'Current bot: {name}',
    'channelEnabled': 'Channel enabled',
    'refresh': 'Refresh',
    'addAccount': 'Add Telegram bot',
    'accountsTitle': 'Telegram bot accounts',
    'noAccounts': 'No Telegram bots are bound to this bot yet.',
    'noBots': 'No bots available',
    'loading': 'Loading…',
    'actionFailed': 'Action failed',
    'saved': 'Saved',
    'defaultAccountLabel': 'Telegram Bot',
    'enable': 'Enabled',
    'reconnect': 'Reconnect',
    'delete': 'Delete',
    'deleteConfirm': 'Delete this Telegram bot account and its token?',
    'configure': 'Configure',
    'collapse': 'Collapse',
    'cancel': 'Cancel',
    'common.ok': 'OK',
    'openBotFather': 'Open @BotFather',
    'openBotFatherFailed': 'Could not open the browser — visit https://t.me/BotFather manually',
    'tokenLabel': 'Bot Token',
    'tokenPlaceholder': 'Copy from @BotFather, e.g. 123456789:AA…',
    'tokenSavedPlaceholder': 'Saved — leave empty to keep it',
    'labelLabel': 'Display name',
    'labelPlaceholder': 'e.g. Support Bot',
    'saveAndConnect': 'Save and connect',
    'verifyToken': 'Verify token',
    'verifiedAs': 'Verified: @{username}',
    'verifiedOk': 'Token is valid',
    'dmPolicy': 'DM policy',
    'dmPolicy.allowlist': 'Allowlist',
    'dmPolicy.open': 'Open',
    'allowedUserIds': 'Allowed user IDs (one per line, @username supported)',
    'allowedUserIdsPlaceholder': 'e.g. 123456789 or @alice',
    'savePolicy': 'Save policy',
    'deniedTitle': 'A sender was blocked by the allowlist',
    'deniedDesc': 'Sender {id} is not on the allowlist.',
    'allowSender': 'Allow this sender',
    'lastError': 'Last error',
    'queue': 'Pending: {count}',
    'setupHint': 'Enter the Bot Token from @BotFather and save to connect.',
    'apiSettings': 'Channel and API settings',
    'baseUrlLabel': 'Telegram Bot API base URL (optional proxy)',
    'baseUrlPlaceholder': 'Default https://api.telegram.org',
    'saveBaseUrl': 'Save API URL',
    'drainOutbox': 'Flush pending',
    'drained': 'Pending queue processed',
    'botPluginDisabled': 'Telegram channel is disabled for this bot.',
    'botMissing': 'Bot not found.',
    'state.connected': 'Connected',
    'state.connecting': 'Connecting',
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
    const full = 'plugin.telegram-channel.' + key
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
  const errText = (res, fallback) => (res && res.__error ? String(res.__error) : fallback || tx('actionFailed'))

  const normalizeHostBots = (raw) => {
    if (Array.isArray(raw)) return raw.filter((b) => b && typeof b === 'object')
    if (raw && Array.isArray(raw.bots)) return raw.bots.filter((b) => b && typeof b === 'object')
    return []
  }

  const lower = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '')
  const nonEmpty = (v) => typeof v === 'string' && v.trim() !== ''

  const STATUS_COLOR = {
    connected: 'success',
    connecting: 'processing',
    error: 'error',
    paused: 'default',
    setup_required: 'warning',
  }

  function classifyStatus(account) {
    if (!account) return 'setup_required'
    const state = lower(account.state || account.status)
    if (account.connected === true || state === 'connected') return 'connected'
    if (state === 'connecting' || state === 'starting' || state === 'reconnecting') return 'connecting'
    if (
      state === 'error' ||
      state === 'expired' ||
      (Boolean(account.hasToken) && nonEmpty(account.lastError) && state !== 'disabled' && state !== 'channel-off')
    ) {
      return 'error'
    }
    if (
      account.enabled === false ||
      state === 'disabled' ||
      state === 'stopped' ||
      state === 'channel-off' ||
      account.hostBotEnabled === false
    ) {
      return 'paused'
    }
    if (!account.hasToken && !nonEmpty(account.tokenHint)) return 'setup_required'
    return 'connecting'
  }

  const normalizeUsername = (v) => String(v || '').trim().replace(/^@/, '')

  // ── account card ──────────────────────────────────────────────────────────

  function AccountCard(props) {
    const account = props.account || {}
    const accountId = String(account.id || '')
    const uiStatus = classifyStatus(account)
    const hasToken = Boolean(account.hasToken || nonEmpty(account.tokenHint))
    const username = normalizeUsername(account.username)
    const open = Boolean(props.expanded) || !hasToken

    const [token, setToken] = React.useState('')
    const [label, setLabel] = React.useState(String(account.label || ''))
    const [dmPolicy, setDmPolicy] = React.useState(account.dmPolicy === 'open' ? 'open' : 'allowlist')
    const [allowedText, setAllowedText] = React.useState(
      Array.isArray(account.allowedUserIds) ? account.allowedUserIds.join('\n') : '',
    )
    const [busy, setBusy] = React.useState('')
    const [note, setNote] = React.useState(null)

    React.useEffect(() => {
      if (typeof account.label === 'string') setLabel(account.label)
    }, [accountId, account.label])
    React.useEffect(() => {
      if (account.dmPolicy === 'open' || account.dmPolicy === 'allowlist') setDmPolicy(account.dmPolicy)
      if (Array.isArray(account.allowedUserIds)) setAllowedText(account.allowedUserIds.join('\n'))
    }, [accountId, account.dmPolicy, account.allowedUserIds])

    const setNotice = (type, text) => {
      setNote({ type, text })
      if (props.onNotice) props.onNotice({ type, text })
    }

    const saveCredentials = async () => {
      setBusy('save')
      setNote(null)
      try {
        const patch = { enabled: true }
        if (token.trim()) patch.token = token.trim()
        if (label.trim()) patch.label = label.trim()
        const res = await call('botsUpdate', { accountId: accountId, patch: patch })
        if (isErr(res)) {
          setNotice('error', errText(res, tx('actionFailed')))
          return
        }
        // Never keep a typed token in renderer state after a successful save.
        setToken('')
        setNotice('success', tx('saved'))
        if (props.onChanged) props.onChanged()
      } finally {
        setBusy('')
      }
    }

    const verifyToken = async () => {
      setBusy('verify')
      setNote(null)
      try {
        const args = { accountId: accountId }
        if (token.trim()) args.token = token.trim()
        const res = await call('botsVerify', args)
        if (isErr(res)) {
          setNotice('error', errText(res, tx('actionFailed')))
          return
        }
        // A verified token is persisted by the backend, so drop the input value.
        setToken('')
        const uname = normalizeUsername(res && res.username)
        setNotice('success', uname ? tx('verifiedAs', { username: uname }) : tx('verifiedOk'))
        if (props.onChanged) props.onChanged()
      } finally {
        setBusy('')
      }
    }

    const savePolicy = async () => {
      setBusy('policy')
      setNote(null)
      try {
        const patch = { dmPolicy: dmPolicy, allowedUserIds: allowedText }
        if (label.trim()) patch.label = label.trim()
        const res = await call('botsUpdate', { accountId: accountId, patch: patch })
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

    const denied = account.denied && typeof account.denied === 'object' ? account.denied : null
    const deniedId =
      (typeof account.deniedPreview === 'string' && account.deniedPreview) ||
      (denied && typeof denied.id === 'string' ? denied.id : '')

    const headerChildren = [
      h(
        'span',
        { key: 'label', style: { fontWeight: 600 } },
        account.label || accountId || tx('title'),
      ),
      username
        ? h(
            Tag,
            { key: 'username', color: 'blue', style: { marginLeft: 8 } },
            '@' + username,
          )
        : null,
      h(
        Tag,
        { key: 'state', color: STATUS_COLOR[uiStatus], style: { marginLeft: 8 } },
        tx('state.' + uiStatus),
      ),
      hasToken && account.tokenHint
        ? h(
            Text,
            { key: 'hint', type: 'secondary', style: { marginLeft: 8, fontSize: 12 } },
            String(account.tokenHint),
          )
        : null,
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
    if (!hasToken) {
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
      const credentialFields = [
        h(
          'label',
          { key: 'label-field', style: { display: 'block', marginTop: 8 } },
          h(Text, { type: 'secondary', style: { display: 'block', fontSize: 12 } }, tx('labelLabel')),
          h(Input, {
            value: label,
            placeholder: tx('labelPlaceholder'),
            autoComplete: 'off',
            onChange: (e) => setLabel(e && e.target ? e.target.value : ''),
          }),
        ),
        h(
          'label',
          { key: 'token-label', style: { display: 'block', marginTop: 8 } },
          h(Text, { type: 'secondary', style: { display: 'block', fontSize: 12 } }, tx('tokenLabel')),
          h(Secret, {
            value: token,
            placeholder: hasToken ? tx('tokenSavedPlaceholder') : account.tokenHint || tx('tokenPlaceholder'),
            autoComplete: 'new-password',
            onChange: (e) => setToken(e && e.target ? e.target.value : ''),
          }),
        ),
        h(
          'div',
          { key: 'save-row', style: { marginTop: 8, display: 'flex', gap: 8, flexWrap: 'wrap' } },
          h(
            Button,
            { size: 'small', type: 'primary', loading: busy === 'save', onClick: () => void saveCredentials() },
            tx('saveAndConnect'),
          ),
          h(
            Button,
            { size: 'small', loading: busy === 'verify', onClick: () => void verifyToken() },
            tx('verifyToken'),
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
            placeholder: tx('allowedUserIdsPlaceholder'),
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
          credentialFields,
          policyFields,
        ),
      )
    }

    return h(Card, { size: 'small', style: { marginBottom: 12 } }, sections)
  }

  // ── main plugin.config seat component ─────────────────────────────────────

  function TelegramConfigPanel(propsArg) {
    const props = propsArg && typeof propsArg === 'object' ? propsArg : {}
    const fixedBotId = typeof props.botId === 'string' && props.botId.trim() ? props.botId.trim() : ''
    const [hostBots, setHostBots] = React.useState([])
    const [selectedBotId, setSelectedBotId] = React.useState(fixedBotId || 'default')
    const [status, setStatus] = React.useState(null)
    const [loading, setLoading] = React.useState(true)
    const [busy, setBusy] = React.useState('')
    const [notice, setNotice] = React.useState(null)
    const [expandedId, setExpandedId] = React.useState('')
    const [baseUrl, setBaseUrl] = React.useState('')
    const [baseUrlDirty, setBaseUrlDirty] = React.useState(false)

    const effectiveBotId = fixedBotId || selectedBotId || 'default'

    React.useEffect(() => {
      if (fixedBotId) setSelectedBotId(fixedBotId)
    }, [fixedBotId])

    const loadHostBots = async () => {
      const res = await call('listBots', {})
      if (isErr(res)) return []
      const list = normalizeHostBots(res)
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
      if (res && !baseUrlDirty) {
        const cfg = res.config && typeof res.config === 'object' ? res.config : {}
        if (typeof cfg.baseUrl === 'string') setBaseUrl(cfg.baseUrl)
      }
      return res || null
    }

    React.useEffect(() => {
      let alive = true
      const boot = async () => {
        const botsRes = await call('listBots', {})
        if (!alive) return
        let list = []
        if (!isErr(botsRes)) {
          list = normalizeHostBots(botsRes)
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
        if (!isErr(res)) {
          setStatus(res || null)
          const cfg = res && res.config && typeof res.config === 'object' ? res.config : {}
          if (typeof cfg.baseUrl === 'string') setBaseUrl(cfg.baseUrl)
        }
        setLoading(false)
      })
      const timer = setInterval(() => {
        call('getStatus', { botId: target }).then((res) => {
          if (alive && !isErr(res)) setStatus(res || null)
        })
      }, 5000)
      if (timer && typeof timer.unref === 'function') timer.unref()
      return () => {
        alive = false
        clearInterval(timer)
      }
    }, [fixedBotId, selectedBotId])

    const addAccount = async () => {
      setBusy('add')
      setNotice(null)
      try {
        const res = await call('botsAdd', {
          hostBotId: effectiveBotId,
          account: { label: tx('defaultAccountLabel'), enabled: false },
        })
        if (isErr(res)) {
          setNotice({ type: 'error', text: errText(res, tx('actionFailed')) })
          return
        }
        const newId =
          res && res.accountId
            ? String(res.accountId)
            : res && res.added && res.added.id
              ? String(res.added.id)
              : ''
        if (newId) setExpandedId(newId)
        await loadStatus(effectiveBotId)
      } finally {
        setBusy('')
      }
    }

    const refreshAll = async () => {
      await loadHostBots()
      await loadStatus(effectiveBotId)
    }

    const openBotFather = async () => {
      const res = await call('openBotFather', {})
      if (isErr(res)) setNotice({ type: 'warning', text: tx('openBotFatherFailed') })
    }

    const drainOutbox = async () => {
      setBusy('drain')
      try {
        const res = await call('drainOutbox', {})
        if (isErr(res)) {
          setNotice({ type: 'error', text: errText(res, tx('actionFailed')) })
          return
        }
        setNotice({ type: 'success', text: tx('drained') })
        await loadStatus(effectiveBotId)
      } finally {
        setBusy('')
      }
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

    const saveBaseUrl = async () => {
      setBusy('baseUrl')
      try {
        const res = await call('globalSet', { baseUrl: baseUrl.trim() })
        if (isErr(res)) {
          setNotice({ type: 'error', text: errText(res, tx('actionFailed')) })
          return
        }
        setBaseUrlDirty(false)
        setNotice({ type: 'success', text: tx('saved') })
        await loadStatus(effectiveBotId)
      } finally {
        setBusy('')
      }
    }

    const selectedBot = hostBots.find((b) => b && b.id === effectiveBotId) || null
    const statusCfg = status && status.config && typeof status.config === 'object' ? status.config : {}
    const enabled = Boolean(status && status.enabled !== false && statusCfg.enabled !== false)
    const allAccounts = status && Array.isArray(status.bots) ? status.bots : []
    const accounts = allAccounts.filter((a) => !a.hostBotId || a.hostBotId === effectiveBotId)

    const botPicker = fixedBotId
      ? h(
          Text,
          { type: 'secondary', style: { display: 'block', marginBottom: 12 } },
          tx('currentBot', {
            name: selectedBot ? selectedBot.name || selectedBot.id : fixedBotId,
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
      { style: { marginBottom: 12 }, wrap: true },
      h(
        Button,
        { size: 'small', type: 'primary', loading: busy === 'add', onClick: () => void addAccount() },
        tx('addAccount'),
      ),
      h(
        Button,
        { size: 'small', loading: loading, onClick: () => void refreshAll() },
        tx('refresh'),
      ),
      h(
        Button,
        { size: 'small', onClick: () => void openBotFather() },
        tx('openBotFather'),
      ),
      h(
        Button,
        { size: 'small', loading: busy === 'drain', onClick: () => void drainOutbox() },
        tx('drainOutbox'),
      ),
      h(
        Button,
        {
          size: 'small',
          loading: busy === 'global',
          onClick: () => void toggleGlobal(!enabled),
        },
        tx('channelEnabled') + ': ' + (enabled ? 'ON' : 'OFF'),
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

    const apiSettings = h(
      Card,
      { size: 'small', style: { marginBottom: 12 } },
      h(
        Text,
        { strong: true, style: { display: 'block', marginBottom: 8 } },
        tx('apiSettings'),
      ),
      h(
        'label',
        { style: { display: 'block' } },
        h(Text, { type: 'secondary', style: { display: 'block', fontSize: 12 } }, tx('baseUrlLabel')),
        h(Input, {
          value: baseUrl,
          placeholder: tx('baseUrlPlaceholder'),
          autoComplete: 'off',
          onChange: (e) => {
            setBaseUrl(e && e.target ? e.target.value : '')
            setBaseUrlDirty(true)
          },
        }),
      ),
      h(
        'div',
        { style: { marginTop: 8 } },
        h(
          Button,
          { size: 'small', loading: busy === 'baseUrl', onClick: () => void saveBaseUrl() },
          tx('saveBaseUrl'),
        ),
      ),
    )

    const accountList =
      accounts.length === 0
        ? h(Text, { type: 'secondary' }, tx('noAccounts'))
        : accounts.map((account) =>
            h(AccountCard, {
              key: String(account.id || account.tokenHint || ''),
              account: account,
              tx: tx,
              call: call,
              selectedBotId: effectiveBotId,
              expanded: expandedId === String(account.id || ''),
              onToggleExpand: (id) => setExpandedId((prev) => (prev === id ? '' : id)),
              onChanged: () => void loadStatus(effectiveBotId),
              onNotice: (n) => setNotice(n),
            }),
          )

    return h(
      'div',
      { style: { padding: 8 } },
      h(Title, { level: 5, style: { marginTop: 0, marginBottom: 4 } }, tx('title')),
      h(
        Paragraph,
        { type: 'secondary', style: { marginTop: 0, marginBottom: 12 } },
        tx('subtitle'),
      ),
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
      apiSettings,
      loading && !status ? h(Spin, { size: 'small' }) : null,
      h(Title, { level: 5, style: { marginTop: 12, marginBottom: 8, fontSize: 14 } }, tx('accountsTitle')),
      accountList,
    )
  }

  const dispose = slots.register(
    { name: 'plugin.config', id: 'telegram-channel', order: 40, registrant: 'telegram-channel' },
    TelegramConfigPanel,
  )
  return () => {
    if (typeof dispose === 'function') dispose()
  }
}
