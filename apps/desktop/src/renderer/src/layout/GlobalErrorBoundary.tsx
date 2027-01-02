import { Component, type ErrorInfo, type ReactNode } from 'react'
import { Button, Result, Typography } from 'antd'
import { BugOutlined } from '@ant-design/icons'
import { getCurrentLocale, normalizeLocale, t } from '../i18n/i18n'
import { BugReportModal } from './BugReportModal'

interface Props {
  children: ReactNode
}

interface State {
  error: Error | null
  /** The in-app bug report form, opened from the fallback screen. */
  reportOpen: boolean
}

function resetCorruptedSettingsAndReload(): void {
  try {
    localStorage.removeItem('fatiao.settings.v1')
  } catch {
    // A storage failure must not block the reload escape hatch.
  }
  location.reload()
}

export default class GlobalErrorBoundary extends Component<Props, State> {
  override state: State = { error: null, reportOpen: false }

  static getDerivedStateFromError(error: Error): State {
    // A new crash closes any form that was open for the previous one.
    return { error, reportOpen: false }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[GlobalBoundary]', error, info.componentStack)
  }

  override render(): ReactNode {
    const { error, reportOpen } = this.state
    if (error) {
      const locale = normalizeLocale(getCurrentLocale())
      const title = t(locale, 'global.errorTitle')
      const reloadText = t(locale, 'global.errorReload')
      const resetText = t(locale, 'global.errorResetSettings')
      const reportBugText = t(locale, 'nav.reportBug')
      // Only the locale crosses into the form: the thrown error and its component
      // stack stay in this boundary's console output, never in a public issue.
      return (
        <>
          <Result
            status="error"
            title={title}
            subTitle={
              <Typography.Text type="secondary" ellipsis>
                {error.message || String(error)}
              </Typography.Text>
            }
            extra={[
              <Button key="reload" type="primary" onClick={() => location.reload()}>
                {reloadText}
              </Button>,
              <Button key="reset" onClick={resetCorruptedSettingsAndReload} data-ft-global-reset-settings="1">
                {resetText}
              </Button>,
              <Button
                key="report-bug"
                icon={<BugOutlined />}
                onClick={() => this.setState({ reportOpen: true })}
                data-ft-report-bug="error-boundary"
              >
                {reportBugText}
              </Button>,
            ]}
          />
          <BugReportModal
            open={reportOpen}
            locale={locale}
            onClose={() => this.setState({ reportOpen: false })}
          />
        </>
      )
    }
    return this.props.children
  }
}
