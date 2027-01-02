import { isValidElement, memo, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Components } from 'react-markdown'
import { normalizeLocale, t } from '../i18n/i18n'
import { copyTextToClipboard } from '../layout/bugReport'

const REMARK_PLUGINS = [remarkGfm]
const LANGUAGE_RE = /language-([a-zA-Z0-9_+#.-]+)/

function safeHref(href: string | undefined): string | null {
  if (!href) return null
  const trimmed = href.trim()
  const lowered = trimmed.toLowerCase()
  if (lowered.startsWith('https:') || lowered.startsWith('http:')) {
    return trimmed
  }
  // ponytail: mailto/ftp later if needed
  return null
}

function extractNodeText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(extractNodeText).join('')
  if (isValidElement(node)) {
    const props = node.props as { children?: ReactNode }
    return extractNodeText(props.children)
  }
  if (typeof node === 'object' && Symbol.iterator in node) {
    return Array.from(node as Iterable<ReactNode>).map(extractNodeText).join('')
  }
  return ''
}

function findLanguage(node: ReactNode): string {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findLanguage(child)
      if (found) return found
    }
    return ''
  }
  if (!isValidElement(node)) return ''
  const props = node.props as { className?: string; children?: ReactNode }
  if (typeof props.className === 'string') {
    const match = props.className.match(LANGUAGE_RE)
    if (match) return match[1]
  }
  return findLanguage(props.children)
}

/**
 * Inspect the `<pre>` child (`<code>` element) to get the raw code text and the
 * parsed fence language. Exported so the selfcheck can drive it without a DOM.
 */
export function extractCodeBlockInfo(children: ReactNode): { code: string; language: string } {
  const raw = extractNodeText(children)
  const code = raw.replace(/\r?\n$/, '')
  return { code, language: findLanguage(children) }
}

function currentMarkdownLocale(): string {
  const raw =
    typeof document !== 'undefined'
      ? document.documentElement.lang || (typeof navigator !== 'undefined' ? navigator.language : '')
      : typeof navigator !== 'undefined'
        ? navigator.language
        : 'en'
  return normalizeLocale(raw || 'en')
}

type CodeBlockProps = React.HTMLAttributes<HTMLPreElement> & {
  node?: unknown
}

function CodeBlock({ children, node: _node, ...props }: CodeBlockProps): JSX.Element {
  const { code, language } = extractCodeBlockInfo(children)
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const locale = currentMarkdownLocale()

  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current)
    },
    [],
  )

  const handleCopy = async (): Promise<void> => {
    if (!code) return
    const ok = await copyTextToClipboard(code)
    if (!ok) return
    setCopied(true)
    if (timerRef.current !== null) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      setCopied(false)
    }, 1800)
  }

  return (
    <div className="ft-md-codeblock" data-ft-codeblock="1">
      <div className="ft-md-codeblock-header">
        <span className="ft-md-codeblock-lang">{language || 'code'}</span>
        <button
          type="button"
          className="ft-md-codeblock-copy"
          data-ft-codeblock-copy="1"
          onClick={() => void handleCopy()}
          aria-label={copied ? t(locale, 'chat.copied') : t(locale, 'chat.copy')}
        >
          {copied ? t(locale, 'chat.copied') : t(locale, 'chat.copy')}
        </button>
      </div>
      <pre {...props}>{children}</pre>
    </div>
  )
}

const components: Components = {
  a({ href, children, ...props }) {
    const safe = safeHref(href)
    if (safe === null) {
      return <span>{children}</span>
    }
    return (
      <a href={safe} target="_blank" rel="noreferrer noopener" {...props}>
        {children}
      </a>
    )
  },
  pre({ children, node: _node, ...props }) {
    return <CodeBlock {...props}>{children}</CodeBlock>
  },
  table({ children, node: _node, ...props }) {
    return (
      <div className="ft-md-table-wrap" data-ft-table-wrap="1">
        <table {...props}>{children}</table>
      </div>
    )
  },
  img({ alt, src, node: _node, ...props }) {
    return <img {...props} alt={alt ?? ''} src={src} className="ft-md-img" loading="lazy" />
  },
}

function MarkdownInner({ children }: { children: string }): JSX.Element {
  const text = children ?? ''
  return (
    <div className="ft-md">
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  )
}

export const Markdown = memo(MarkdownInner)
