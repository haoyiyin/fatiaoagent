import { useCallback, useEffect, useState } from 'react'
import { Button, Segmented, Space } from 'antd'
import { GithubOutlined, UploadOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { useSession } from '../state/SessionContext'
import { t } from '../i18n/i18n'
import SkillsPanel from '../skills/SkillsPanel'
import PluginsPanel from '../plugins/PluginsPanel'
import WorkshopList from '../skills/WorkshopList'
import WorkshopUploadButton from '../skills/WorkshopUploadButton'
import { notifyPluginUiReload } from '../slots/pluginUiLoader'
import CommunityMarketList, { type MarketItemChanged } from './CommunityMarketList'
import CommunityPublishModal from './CommunityPublishModal'
import type { MarketKind } from './marketTypes'

export type MarketTab = 'skills' | 'plugins' | 'bots'
export type MarketSource = 'community' | 'workshop'

interface BotItem {
  id: string
  name: string
  soul?: string
}

/** Exactly the row shape `WorkshopUploadButton` renders in its item picker. */
interface PublishableItem {
  slug: string
  name: string
  nameEn?: string
  description?: string
  descriptionEn?: string
}

const api = (): Window['api'] => (window as unknown as Window).api

/** Tab → the kind the Community Market shelf asks main for. */
function kindForTab(tab: MarketTab): MarketKind {
  if (tab === 'skills') return 'skill'
  if (tab === 'plugins') return 'plugin'
  return 'bot'
}

/**
 * The Market page: ONE header row, TWO shelves.
 *
 * why: the Steam Workshop shelf is Steam-only — with Steam unavailable the page
 * used to be a dead end (the only thing it could show was an error). The page
 * therefore owns a SOURCE switch:
 *   - `community` (the default, always reachable) reads GitHub + the scheduled
 *     official index through `<CommunityMarketList>` and installs third-party
 *     packages behind the safety confirmation dialog;
 *   - `workshop` is the previous Steam shelf, offered ONLY when
 *     `workshopStatus()` reports Steam as available, with the publish button it
 *     has always had.
 * Both shelves share the SAME single `.ft-skills-header.ft-market-tabs` row:
 * the left cluster is the source switch plus the `Skills | Plugins | Bots`
 * switch, the right slot is either the GitHub install button (community) or the
 * per-tab upload button (workshop). #U3's rule that the upload button must never
 * fall into a second bar still holds — it is simply the workshop-only occupant of
 * that one right slot now.
 *
 * The local `skillsList({ catalog: true })` / `pluginsList({})` reads that feed
 * the upload picker are skipped unless the workshop shelf is on screen: the
 * community shelf needs neither of them, so browsing it does not spawn two
 * useless IPC calls per tab switch.
 */
export default function MarketPage({
  bots,
  onRefresh,
  onInstall,
}: {
  bots: BotItem[]
  onRefresh: () => void
  onInstall?: (botId: string) => void
}): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings
  const { store } = useSession()
  const activeBotId = store.activeBotId ?? 'default'
  const [tab, setTab] = useState<MarketTab>('skills')
  // The Community Market is the default source: it works with or without Steam.
  const [source, setSource] = useState<MarketSource>('community')
  const [steamAvailable, setSteamAvailable] = useState(false)
  const [refreshKey, setRefreshKey] = useState(0)
  const [communityRefreshKey, setCommunityRefreshKey] = useState(0)
  const [directModalOpen, setDirectModalOpen] = useState(false)
  const [publishModalOpen, setPublishModalOpen] = useState(false)
  const [agreementNeeded, setAgreementNeeded] = useState(false)
  const [agreementUrl, setAgreementUrl] = useState('')
  // Publishable rows for the upload picker: the SAME local rows the panel below
  // lists, fetched with the SAME call each panel makes in catalog mode
  // (`skillsList({ catalog: true })`, `pluginsList({})`), so a skill/plugin you
  // can see here is exactly one you can publish — never a second fetch shape.
  const [skillItems, setSkillItems] = useState<PublishableItem[]>([])
  const [pluginItems, setPluginItems] = useState<PublishableItem[]>([])

  // Probe Steam once. Best effort: any failure (no Steam, helper missing, IPC
  // absent) leaves the Workshop source hidden instead of showing a shelf that
  // cannot install anything.
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const res = (await api().workshopStatus?.()) as
          | { ok?: boolean; value?: { available?: boolean } }
          | undefined
        const ok = Boolean(res?.ok && res.value?.available === true)
        if (!cancelled) setSteamAvailable(ok)
      } catch {
        if (!cancelled) setSteamAvailable(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  // Steam can disappear under us (logged out, helper died). Never strand the page
  // on a shelf that is no longer reachable.
  useEffect(() => {
    if (!steamAvailable && source === 'workshop') setSource('community')
  }, [steamAvailable, source])

  useEffect(() => {
    if (source !== 'workshop') return
    if (tab === 'bots') return
    let cancelled = false
    void (async () => {
      try {
        if (tab === 'skills') {
          const res = (await api().skillsList({ catalog: true })) as {
            ok: boolean
            value?: { slug: string; name: string; description?: string }[]
          }
          if (cancelled || !res?.ok || !Array.isArray(res.value)) return
          setSkillItems(
            res.value.map((row) => ({
              slug: row.slug,
              name: row.name,
              description: row.description,
            })),
          )
        } else {
          const res = (await api().pluginsList({})) as {
            ok: boolean
            value?: {
              slug: string
              name: string
              nameEn?: string
              description?: string
              descriptionEn?: string
            }[]
          }
          if (cancelled || !res?.ok || !Array.isArray(res.value)) return
          setPluginItems(
            res.value.map((row) => ({
              slug: row.slug,
              name: row.name,
              nameEn: row.nameEn,
              description: row.description,
              descriptionEn: row.descriptionEn,
            })),
          )
        }
      } catch {
        // The panel below owns the error toast; the picker just stays empty.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [source, tab, refreshKey])

  const handleUploaded = useCallback(() => {
    setRefreshKey((k) => k + 1)
    onRefresh?.()
  }, [onRefresh])

  const handleNeedAgreement = useCallback((url: string) => {
    setAgreementUrl(url)
    setAgreementNeeded(true)
  }, [])

  /**
   * A Community Market install/uninstall just changed local state. A pack can
   * change the host UI (new plugin seats) or create a bot the shell has to open,
   * so each kind gets the refresh it actually needs.
   */
  const handleCommunityChanged = useCallback(
    (changed: MarketItemChanged) => {
      setCommunityRefreshKey((k) => k + 1)
      if (changed.kind === 'plugin' || changed.pluginsChanged) notifyPluginUiReload()
      if (changed.kind === 'bot' && changed.botId && onInstall) {
        onInstall(changed.botId)
        return
      }
      onRefresh?.()
    },
    [onInstall, onRefresh],
  )

  return (
    <div className="ft-auto-panel ft-market">
      <div className="ft-skills-header ft-market-tabs">
        <div className="ft-market-tabs-left">
          {steamAvailable ? (
            <Segmented
              data-ft-market-source="1"
              size="small"
              value={source}
              onChange={(v) => setSource(v as MarketSource)}
              options={[
                { label: t(locale, 'market.source.community'), value: 'community' },
                { label: t(locale, 'market.source.workshop'), value: 'workshop' },
              ]}
            />
          ) : null}
          <Segmented
            size="small"
            value={tab}
            onChange={(v) => {
              setTab(v as MarketTab)
              // #U3 — an agreement banner armed on one tab belongs to that tab only:
              // it must never leak onto the tab the user switched to.
              setAgreementNeeded(false)
              setAgreementUrl('')
            }}
            options={[
              { label: t(locale, 'marketplace.tab.skills'), value: 'skills' },
              { label: t(locale, 'marketplace.tab.plugins'), value: 'plugins' },
              { label: t(locale, 'marketplace.tab.bots'), value: 'bots' },
            ]}
          />
        </div>
        {source === 'community' ? (
          <Space size={8}>
            <Button
              size="small"
              icon={<GithubOutlined />}
              data-ft-market-direct-btn="1"
              onClick={() => setDirectModalOpen(true)}
            >
              {t(locale, 'market.direct.openBtn')}
            </Button>
            <Button
              size="small"
              type="primary"
              icon={<UploadOutlined />}
              data-ft-market-publish-btn="1"
              onClick={() => setPublishModalOpen(true)}
            >
              {t(locale, 'market.publish.openBtn')}
            </Button>
          </Space>
        ) : tab === 'skills' ? (
          <WorkshopUploadButton
            kind="skill"
            items={skillItems}
            onUploaded={handleUploaded}
            onNeedAgreement={handleNeedAgreement}
          />
        ) : tab === 'plugins' ? (
          <WorkshopUploadButton
            kind="plugin"
            items={pluginItems}
            onUploaded={handleUploaded}
            onNeedAgreement={handleNeedAgreement}
          />
        ) : (
          <WorkshopUploadButton
            kind="bot"
            items={bots.map((b) => ({ slug: b.id, name: b.name, description: b.soul ?? '' }))}
            onUploaded={handleUploaded}
            onNeedAgreement={handleNeedAgreement}
          />
        )}
      </div>
      <div className="ft-market-body">
        {source === 'community' ? (
          <CommunityMarketList
            kind={kindForTab(tab)}
            refreshKey={communityRefreshKey}
            directModalOpen={directModalOpen}
            onCloseDirectModal={() => setDirectModalOpen(false)}
            onInstalled={handleCommunityChanged}
          />
        ) : tab === 'skills' ? (
          <SkillsPanel
            catalog
            view="workshop"
            onCreate={() => {}}
            hideWorkshopHeader
            externalWorkshopRefreshKey={refreshKey}
            externalAgreement={{ needed: agreementNeeded, url: agreementUrl }}
            onExternalAgreementHandled={() => setAgreementNeeded(false)}
          />
        ) : tab === 'plugins' ? (
          <PluginsPanel
            catalog
            view="workshop"
            onCreate={() => {}}
            hideWorkshopHeader
            externalWorkshopRefreshKey={refreshKey}
            externalAgreement={{ needed: agreementNeeded, url: agreementUrl }}
            onExternalAgreementHandled={() => setAgreementNeeded(false)}
          />
        ) : (
          <div className="ft-workshop-container">
            <WorkshopList kind="bot" refreshKey={refreshKey} agreementNeeded={agreementNeeded} agreementUrl={agreementUrl} onAgreementHandled={() => setAgreementNeeded(false)} onInstalled={(slug) => { if (slug && onInstall) onInstall(slug); else onRefresh() }} />
          </div>
        )}
      </div>
      <CommunityPublishModal
        open={publishModalOpen}
        kind={kindForTab(tab)}
        activeBotId={activeBotId}
        onClose={() => setPublishModalOpen(false)}
        onPublished={() => {
          setCommunityRefreshKey((k) => k + 1)
          onRefresh?.()
        }}
      />
    </div>
  )
}
