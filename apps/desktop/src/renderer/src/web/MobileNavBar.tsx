import {
  MenuOutlined,
  PlusOutlined,
  AppstoreOutlined,
} from '@ant-design/icons'

export interface MobileNavBarProps {
  title: string
  drawerOpen: boolean
  onToggleDrawer: () => void
  showNewChat?: boolean
  onNewChat?: () => void
  hasOutput?: boolean
  outputOpen?: boolean
  onToggleOutput?: () => void
  locale?: string
}

export function MobileNavBar({
  title,
  drawerOpen,
  onToggleDrawer,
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
  return (
    <header className="ft-mobile-topbar">
      <button
        type="button"
        className="ft-mobile-topbar-btn"
        aria-label={zh ? '打开导航' : 'Open navigation'}
        aria-expanded={drawerOpen}
        onClick={onToggleDrawer}
      >
        <MenuOutlined />
      </button>
      <div className="ft-mobile-topbar-title" title={title}>
        {title}
      </div>
      <div className="ft-mobile-topbar-actions">
        {showNewChat && onNewChat ? (
          <button
            type="button"
            className="ft-mobile-topbar-btn"
            aria-label={zh ? '新建对话' : 'New chat'}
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
