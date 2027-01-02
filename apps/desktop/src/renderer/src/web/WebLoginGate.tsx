import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import {
  checkWebAuthStatus,
  connectWebEvents,
  disconnectWebEvents,
  isWebRuntime,
  onWebConnectionChange,
  webLogin,
} from './webIpcClient'
import { useVisualViewportSync } from './useVisualViewport'

export interface WebLoginGateProps {
  children: ReactNode
}

function prefersZh(): boolean {
  if (typeof navigator === 'undefined') return false
  const lang = (navigator.language || 'en').toLowerCase()
  return lang.startsWith('zh')
}

function loginErrorMessage(status: number, zh: boolean): string {
  if (status === 429) {
    return zh
      ? '尝试次数过多，请稍后再试。'
      : 'Too many attempts. Please wait and try again.'
  }
  if (status === 401 || status === 403) {
    return zh ? '令牌无效，请检查后重试。' : 'Invalid token. Check it and try again.'
  }
  return zh ? '登录失败，请稍后重试。' : 'Sign-in failed. Please try again.'
}

export default function WebLoginGate({
  children,
}: WebLoginGateProps): JSX.Element {
  // Electron desktop pays a single boolean read and renders children directly.
  if (!isWebRuntime()) return <>{children}</>
  return <WebLoginGateInner>{children}</WebLoginGateInner>
}

function WebLoginGateInner({ children }: WebLoginGateProps): JSX.Element {
  useVisualViewportSync(true)
  const zh = prefersZh()
  const [checking, setChecking] = useState(true)
  const [authenticated, setAuthenticated] = useState(false)
  const [token, setToken] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Mount probe: consume a one-shot `?token=...` deep link (then scrub it from
  // the address bar so it never lands in history/bookmarks), otherwise ask the
  // server whether the HttpOnly cookie session is already valid.
  useEffect(() => {
    let alive = true
    const boot = async (): Promise<void> => {
      let urlToken = ''
      try {
        const url = new URL(window.location.href)
        const raw = url.searchParams.get('token')
        if (raw) {
          urlToken = raw
          url.searchParams.delete('token')
          window.history.replaceState(
            null,
            '',
            `${url.pathname}${url.search}${url.hash}`,
          )
        }
      } catch {
        /* malformed URL: fall through to cookie check */
      }
      if (urlToken) {
        const res = await webLogin(urlToken)
        if (!alive) return
        setChecking(false)
        if (res.ok) {
          connectWebEvents()
          setAuthenticated(true)
        } else {
          setError(loginErrorMessage(res.status, zh))
        }
        return
      }
      const ok = await checkWebAuthStatus()
      if (!alive) return
      if (ok) {
        connectWebEvents()
        setAuthenticated(true)
      } else {
        setAuthenticated(false)
      }
      setChecking(false)
    }
    void boot()
    return () => {
      alive = false
    }
    // zh is a stable locale probe for the lifetime of the page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // A mid-session 401 from any RPC flips the transport to `unauthorized`; drop
  // back to the login card without a reload.
  useEffect(() => {
    return onWebConnectionChange((state) => {
      if (state !== 'unauthorized') return
      disconnectWebEvents()
      setAuthenticated(false)
      setChecking(false)
      setError(null)
    })
  }, [])

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (submitting) return
    const value = token.trim()
    if (!value) {
      setError(zh ? '请输入访问令牌。' : 'Enter the access token.')
      return
    }
    setSubmitting(true)
    setError(null)
    const res = await webLogin(value)
    setSubmitting(false)
    if (res.ok) {
      setToken('')
      connectWebEvents()
      setAuthenticated(true)
      return
    }
    setError(loginErrorMessage(res.status, zh))
  }

  if (authenticated) return <>{children}</>

  return (
    <div className="ft-web-login-page">
      <div className="ft-web-login-card">
        <div className="ft-web-login-title">
          {zh ? 'Fatiao Agent 登录' : 'Fatiao Agent Sign In'}
        </div>
        <div className="ft-web-login-subtitle">
          {zh
            ? '请输入服务端访问令牌以继续。'
            : 'Enter your server access token to continue.'}
        </div>
        {checking ? (
          <div className="ft-web-login-checking" role="status">
            {zh ? '正在检查登录状态…' : 'Checking session...'}
          </div>
        ) : (
          <form className="ft-web-login-form" onSubmit={(e) => void handleSubmit(e)}>
            <label className="ft-web-login-label" htmlFor="ft-web-login-token">
              {zh ? '访问令牌' : 'Access token'}
            </label>
            <input
              id="ft-web-login-token"
              className="ft-web-login-input"
              type="password"
              autoComplete="current-password"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              value={token}
              onChange={(e) => {
                setToken(e.target.value)
                if (error) setError(null)
              }}
              placeholder={zh ? '粘贴访问令牌' : 'Paste access token'}
              aria-invalid={error ? true : undefined}
            />
            {error ? (
              <div className="ft-web-login-error" role="alert">
                {error}
              </div>
            ) : null}
            <button
              type="submit"
              className="ft-web-login-submit"
              disabled={submitting}
            >
              {submitting
                ? zh
                  ? '验证中…'
                  : 'Signing in...'
                : zh
                  ? '登录'
                  : 'Sign in'}
            </button>
          </form>
        )}
      </div>
    </div>
  )
}
