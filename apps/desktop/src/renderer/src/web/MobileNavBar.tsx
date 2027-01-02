import {
  ArrowLeftOutlined,
  MenuOutlined,
  PlusOutlined,
  AppstoreOutlined,
} from '@ant-design/icons'

export interface MobileNavBarProps {
  title: string
  subtitle?: string
  drawerOpen: boolean
  onToggleDrawer: () => void
  showBack?: boolean
  onBack?: () => void
  showNewChat?: boolean
  onNewChat?: () => void
  hasOutput?: boolean
  outputOpen?: boolean
  onToggleOutput?: () => void
  locale?: string
}

export function MobileNavBar({
  title,
  subtitle,
  drawerOpen,
  onToggleDrawer,
  showBack,
  onBack,
  showNewChat,
  onNewChat,
  hasOutput,
  outputOpen,
  onToggleOutput,
  locale,
}: MobileNavBarProps): JSX.Element {
  const lang =
    locale ??
    (typeof navigator !== 'undefined' ? navigator.language : 'en') ??
    'en'
  const zh = lang.toLowerCase().startsWith('zh')
  const trimmedSubtitle = typeof subtitle === 'string' ? subtitle.trim() : ''
  return (
    <header className="ft-mobile-topbar">
      <button
        type="button"
        className="ft-mobile-topbar-btn"
        aria-label={zh ? '打开导航' : 'Open navigation'}
        aria-expanded={drawerOpen}
        aria-controls="ft-mobile-nav-drawer"
        data-ft-mobile-menu="1"
        onClick={onToggleDrawer}
      >
        <MenuOutlined />
      </button>
      {showBack && onBack ? (
        <button
          type="button"
          className="ft-mobile-topbar-btn"
          aria-label={zh ? '返回对话' : 'Back to chat'}
          data-ft-mobile-back="1"
          onClick={onBack}
        >
          <ArrowLeftOutlined />
        </button>
      ) : null}
      <div
        className="ft-mobile-topbar-title"
        title={trimmedSubtitle ? `${title} · ${trimmedSubtitle}` : title}
        data-ft-mobile-title="1"
      >
        <span className="ft-mobile-topbar-title-text">{title}</span>
        {trimmedSubtitle ? (
          <span className="ft-mobile-topbar-subtitle">{trimmedSubtitle}</span>
        ) : null}
      </div>
      <div className="ft-mobile-topbar-actions">
        {showNewChat && onNewChat ? (
          <button
            type="button"
            className="ft-mobile-topbar-btn"
            aria-label={zh ? '新建对话' : 'New chat'}
            data-ft-mobile-new-chat="1"
            onClick={onNewChat}
          >
            <PlusOutlined />
          </button>
        ) : null}
        {onToggleOutput ? (
          <button
            type="button"
            className={`ft-mobile-topbar-btn${hasOutput || outputOpen ? ' is-active' : ''}`}
            aria-label={
              outputOpen
                ? zh
                  ? '收起预览'
                  : 'Hide preview'
                : zh
                  ? '打开预览'
                  : 'Show preview'
            }
            aria-pressed={outputOpen === true}
            data-ft-mobile-output="1"
            onClick={onToggleOutput}
          >
            <AppstoreOutlined />
          </button>
        ) : null}
      </div>
    </header>
  )
}

export default MobileNavBar
