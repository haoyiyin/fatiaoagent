import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Button, Modal, Segmented } from 'antd'
import { CloseOutlined, SearchOutlined, UndoOutlined } from '@ant-design/icons'
import { t } from '../i18n/i18n'
import { useSettings } from '../state/SettingsContext'
import { setShortcutRecordingActive } from '../shortcuts/useGlobalShortcuts'
import {
  SHORTCUT_CATEGORIES,
  SHORTCUT_DEFINITIONS,
  SHORTCUT_DEFINITION_MAP,
  comboFromKeyboardEvent,
  findShortcutConflict,
  formatShortcutParts,
  formatShortcutText,
  hasAnyCustomShortcut,
  isMacPlatform,
  isShortcutCustomized,
  resolveShortcutCombo,
  validateShortcutCombo,
  type SendKeyMode,
  type ShortcutActionId,
  type ShortcutCategory,
} from '../shortcuts/shortcutModel'

type ShortcutErrorReason = 'needsModifier' | 'reserved' | 'invalid'

interface ShortcutRecordError {
  reason: ShortcutErrorReason
  combo: string
}

interface PendingConflict {
  targetId: ShortcutActionId
  combo: string
  conflictId: ShortcutActionId
}

const CATEGORY_LABEL_KEYS: Readonly<Record<ShortcutCategory, string>> = {
  chat: 'settings.shortcuts.cat.chat',
  navigation: 'settings.shortcuts.cat.navigation',
  bots: 'settings.shortcuts.cat.bots',
}

export default function ShortcutsSettingsSection(): JSX.Element {
  const {
    settings,
    setSendKeyMode,
    setShortcut,
    replaceShortcut,
    resetShortcut,
    resetAllShortcuts,
  } = useSettings()
  const locale = settings.locale
  const platform = typeof window !== 'undefined' ? window.api?.platform : undefined
  const modLabel = isMacPlatform(platform) ? '⌘' : 'Ctrl'

  const [query, setQuery] = useState('')
  const [recordingId, setRecordingId] = useState<ShortcutActionId | null>(null)
  const [recordError, setRecordError] = useState<ShortcutRecordError | null>(null)
  const [pendingConflict, setPendingConflict] = useState<PendingConflict | null>(null)
  const [resetAllOpen, setResetAllOpen] = useState(false)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const errorAlertRef = useRef<HTMLSpanElement | null>(null)

  const stopRecording = (): void => {
    setRecordingId(null)
    setShortcutRecordingActive(false)
  }

  const cancelRecording = (): void => {
    setRecordError(null)
    stopRecording()
  }

  useEffect(() => () => setShortcutRecordingActive(false), [])

  useEffect(() => {
    if (!recordError) return
    const alert = errorAlertRef.current
    if (alert && typeof alert.scrollIntoView === 'function') {
      alert.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
  }, [recordError])

  const resolvedById = useMemo(() => {
    const map = {} as Record<ShortcutActionId, string>
    for (const def of SHORTCUT_DEFINITIONS) {
      map[def.id] = resolveShortcutCombo(def.id, settings.shortcuts)
    }
    return map
  }, [settings.shortcuts])

  const customizedCount = SHORTCUT_DEFINITIONS.filter((def) =>
    isShortcutCustomized(def.id, settings.shortcuts),
  ).length
  const canResetAll =
    hasAnyCustomShortcut(settings.shortcuts) || (settings.sendKeyMode ?? 'enter') !== 'enter'

  const normalizedQuery = query.trim().toLowerCase()
  const groups = SHORTCUT_CATEGORIES.map((category) => {
    const defs = SHORTCUT_DEFINITIONS.filter((def) => def.category === category).filter((def) => {
      if (!normalizedQuery) return true
      const label = t(locale, def.labelKey, def.labelParams).toLowerCase()
      const resolved = resolvedById[def.id]
      const formatted = formatShortcutText(resolved, platform).toLowerCase()
      return (
        label.includes(normalizedQuery) ||
        def.id.toLowerCase().includes(normalizedQuery) ||
        formatted.includes(normalizedQuery) ||
        resolved.toLowerCase().includes(normalizedQuery)
      )
    })
    return { category, defs }
  }).filter((group) => group.defs.length > 0)

  const totalRows = groups.reduce((sum, group) => sum + group.defs.length, 0)

  const errorText = recordError
    ? recordError.reason === 'needsModifier'
      ? t(locale, 'settings.shortcuts.err.needsModifier', { mod: modLabel })
      : recordError.reason === 'reserved'
        ? t(locale, 'settings.shortcuts.err.reserved', {
            keys: formatShortcutText(recordError.combo, platform),
          })
        : t(locale, 'settings.shortcuts.err.invalid')
    : null

  const handleKeyButtonKeyDown = (
    e: ReactKeyboardEvent<HTMLButtonElement>,
    id: ShortcutActionId,
    resolvedCombo: string,
  ): void => {
    if (recordingId !== id) return
    e.preventDefault()
    e.stopPropagation()
    const native = e.nativeEvent
    if (native?.isComposing || e.keyCode === 229) return
    if (e.key === 'Escape' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      cancelRecording()
      return
    }
    if (
      (e.key === 'Backspace' || e.key === 'Delete') &&
      !e.shiftKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey
    ) {
      setShortcut(id, '')
      setRecordError(null)
      stopRecording()
      return
    }
    const combo = comboFromKeyboardEvent(
      {
        key: e.key,
        code: e.code,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
        isComposing: native?.isComposing,
        keyCode: e.keyCode,
      },
      platform,
    )
    if (!combo) return
    const validation = validateShortcutCombo(combo, platform)
    if (!validation.ok) {
      setRecordError({ reason: validation.reason, combo })
      return
    }
    if (validation.combo === resolvedCombo) {
      setRecordError(null)
      stopRecording()
      return
    }
    const conflictId = findShortcutConflict(validation.combo, id, settings.shortcuts)
    if (conflictId) {
      stopRecording()
      setRecordError(null)
      setPendingConflict({ targetId: id, combo: validation.combo, conflictId })
      return
    }
    setShortcut(id, validation.combo)
    setRecordError(null)
    stopRecording()
  }

  const conflictDef = pendingConflict ? SHORTCUT_DEFINITION_MAP[pendingConflict.conflictId] : null

  return (
    <div className="ft-shortcuts-section">
      <div className="ft-shortcuts-header">
        <div className="ft-shortcuts-header-copy">
          <h2 className="ft-shortcuts-title">{t(locale, 'settings.shortcuts.title')}</h2>
          <p className="ft-shortcuts-subtitle">{t(locale, 'settings.shortcuts.subtitle')}</p>
        </div>
        <div className="ft-shortcuts-header-actions">
          {customizedCount > 0 && (
            <span className="ft-shortcuts-badge" data-ft-shortcuts-customized="1">
              {t(locale, 'settings.shortcuts.customizedCount', { count: customizedCount })}
            </span>
          )}
          <Button
            size="small"
            data-ft-shortcuts-reset-all="1"
            disabled={!canResetAll}
            onClick={() => setResetAllOpen(true)}
          >
            {t(locale, 'settings.shortcuts.resetAll')}
          </Button>
        </div>
      </div>

      <div className="ft-shortcuts-send-card" data-ft-shortcuts-send-mode="1">
        <span className="ft-shortcuts-send-label">
          {t(locale, 'settings.shortcuts.sendModeTitle')}
        </span>
        <Segmented
          value={settings.sendKeyMode ?? 'enter'}
          onChange={(value) => setSendKeyMode(value as SendKeyMode)}
          options={[
            { value: 'enter', label: t(locale, 'settings.shortcuts.sendModeEnter') },
            {
              value: 'mod-enter',
              label: t(locale, 'settings.shortcuts.sendModeModEnter', { mod: modLabel }),
            },
          ]}
        />
      </div>

      <div className="ft-shortcuts-search-row">
        <div className="ft-shortcuts-search">
          <input
            ref={searchInputRef}
            type="text"
            className="ft-shortcuts-search-input"
            data-ft-shortcuts-search="1"
            value={query}
            placeholder={t(locale, 'settings.shortcuts.searchPlaceholder')}
            aria-label={t(locale, 'settings.shortcuts.searchPlaceholder')}
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button
            type="button"
            className="ft-shortcuts-search-btn"
            data-ft-shortcuts-search-btn={query ? 'clear' : 'search'}
            aria-label={
              query
                ? t(locale, 'common.close')
                : t(locale, 'settings.shortcuts.searchPlaceholder')
            }
            title={
              query
                ? t(locale, 'common.close')
                : t(locale, 'settings.shortcuts.searchPlaceholder')
            }
            onMouseDown={(e) => {
              if (query) e.preventDefault()
            }}
            onClick={() => {
              if (query) {
                setQuery('')
                searchInputRef.current?.focus()
                return
              }
              searchInputRef.current?.focus()
            }}
          >
            {query ? <CloseOutlined /> : <SearchOutlined />}
          </button>
        </div>
      </div>

      {totalRows === 0 ? (
        <div className="ft-shortcuts-empty" data-ft-shortcut-empty="1">
          {t(locale, 'settings.shortcuts.noMatch')}
        </div>
      ) : (
        <div className="ft-shortcuts-groups">
          {groups.map(({ category, defs }) => (
            <section className="ft-shortcuts-group" key={category}>
              <h3 className="ft-shortcuts-category">{t(locale, CATEGORY_LABEL_KEYS[category])}</h3>
              <div className="ft-shortcuts-group-rows">
                {defs.map((def) => {
                  const resolvedCombo = resolvedById[def.id]
                  const customized = isShortcutCustomized(def.id, settings.shortcuts)
                  const isRecording = recordingId === def.id
                  const label = t(locale, def.labelKey, def.labelParams)
                  return (
                    <div
                      className="ft-shortcut-row"
                      key={def.id}
                      data-ft-shortcut-row={def.id}
                      data-ft-shortcut-customized={customized ? '1' : '0'}
                    >
                      <div className="ft-shortcut-label-col">
                        <span className="ft-shortcut-label">{label}</span>
                        {isRecording && errorText && (
                          <span
                            ref={errorAlertRef}
                            className="ft-shortcuts-error"
                            data-ft-shortcut-error="1"
                            role="alert"
                          >
                            {errorText}
                          </span>
                        )}
                      </div>
                      <div className="ft-shortcut-controls">
                        <button
                          type="button"
                          className={
                            'ft-shortcut-keybtn' +
                            (isRecording ? ' is-recording' : '') +
                            (customized ? ' is-customized' : '')
                          }
                          data-ft-shortcut-key={def.id}
                          data-ft-shortcut-recording={isRecording ? '1' : undefined}
                          aria-pressed={isRecording}
                          onClick={(e) => {
                            if (isRecording) {
                              cancelRecording()
                              return
                            }
                            setRecordError(null)
                            setRecordingId(def.id)
                            setShortcutRecordingActive(true)
                            e.currentTarget.focus()
                          }}
                          onKeyDown={(e) => handleKeyButtonKeyDown(e, def.id, resolvedCombo)}
                          onBlur={() => {
                            if (isRecording) cancelRecording()
                          }}
                        >
                          {isRecording ? (
                            <span className="ft-shortcut-recording-label">
                              {t(locale, 'settings.shortcuts.recording')}
                            </span>
                          ) : resolvedCombo ? (
                            <span className="ft-shortcut-keys" dir="ltr">
                              {formatShortcutParts(resolvedCombo, platform).map((part, index) => (
                                <kbd className="ft-shortcut-kbd" key={`${def.id}-${index}-${part}`}>
                                  {part}
                                </kbd>
                              ))}
                            </span>
                          ) : (
                            <span className="ft-shortcut-unbound">
                              {t(locale, 'settings.shortcuts.unbound')}
                            </span>
                          )}
                        </button>
                        {resolvedCombo !== '' && !isRecording && (
                          <button
                            type="button"
                            className="ft-shortcut-icon-btn"
                            data-ft-shortcut-clear={def.id}
                            title={t(locale, 'settings.shortcuts.clearOne')}
                            aria-label={t(locale, 'settings.shortcuts.clearOne')}
                            onClick={() => {
                              setShortcut(def.id, '')
                              setRecordError(null)
                            }}
                          >
                            <CloseOutlined />
                          </button>
                        )}
                        {customized && !isRecording && (
                          <button
                            type="button"
                            className="ft-shortcut-icon-btn"
                            data-ft-shortcut-reset={def.id}
                            title={t(locale, 'settings.shortcuts.resetOne')}
                            aria-label={t(locale, 'settings.shortcuts.resetOne')}
                            onClick={() => {
                              setRecordError(null)
                              const conflictId = def.defaultCombo
                                ? findShortcutConflict(def.defaultCombo, def.id, settings.shortcuts)
                                : null
                              if (conflictId && def.defaultCombo) {
                                setPendingConflict({
                                  targetId: def.id,
                                  combo: def.defaultCombo,
                                  conflictId,
                                })
                              } else {
                                resetShortcut(def.id)
                              }
                            }}
                          >
                            <UndoOutlined />
                          </button>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            </section>
          ))}
        </div>
      )}

      <Modal
        open={Boolean(pendingConflict)}
        destroyOnHidden
        centered
        title={t(locale, 'settings.shortcuts.conflictTitle')}
        okText={t(locale, 'settings.shortcuts.conflictReplace')}
        cancelText={t(locale, 'common.cancel')}
        onOk={() => {
          if (!pendingConflict) return
          replaceShortcut(pendingConflict.targetId, pendingConflict.combo, pendingConflict.conflictId)
          setPendingConflict(null)
        }}
        onCancel={() => setPendingConflict(null)}
      >
        <div className="ft-shortcuts-conflict" data-ft-shortcut-conflict-modal="1">
          {pendingConflict && conflictDef
            ? t(locale, 'settings.shortcuts.conflictDesc', {
                keys: formatShortcutText(pendingConflict.combo, platform),
                action: t(locale, conflictDef.labelKey, conflictDef.labelParams),
              })
            : null}
        </div>
      </Modal>

      <Modal
        open={resetAllOpen}
        destroyOnHidden
        centered
        title={t(locale, 'settings.shortcuts.resetAll')}
        okText={t(locale, 'settings.shortcuts.resetAll')}
        okButtonProps={{ danger: true }}
        cancelText={t(locale, 'common.cancel')}
        onOk={() => {
          resetAllShortcuts()
          setRecordError(null)
          stopRecording()
          setResetAllOpen(false)
        }}
        onCancel={() => setResetAllOpen(false)}
      >
        <div className="ft-shortcuts-reset-confirm" data-ft-shortcuts-reset-modal="1">
          {t(locale, 'settings.shortcuts.resetAllConfirm')}
        </div>
      </Modal>
    </div>
  )
}
