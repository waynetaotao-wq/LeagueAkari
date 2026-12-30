import { useComponentName } from '@renderer-shared/composables/useComponentName'
import { useInstance } from '@renderer-shared/shards'
import { LeagueClientRenderer } from '@renderer-shared/shards/league-client'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import { LoggerRenderer } from '@renderer-shared/shards/logger'
import { SUMMONER_SPELL_FLASH_ID } from '@shared/constants/summoner-spells'
import {
  recommendationRunePageNaming,
  writeRunePage
} from '@shared/shards/auto-champ-config/rune-page'
import type { MySelection } from '@shared/types/league-client/champ-select'
import { OpggChampionBuildResponse } from '@shared/types/opgg'
import { useTranslation } from 'i18next-vue'
import { useMessage } from 'naive-ui'
import { type InjectionKey, inject, provide } from 'vue'

import { isBzRecommendation } from '../bz-overlay'
import {
  type MatchupLoadoutIdentity,
  formatMatchupLoadoutSuffix,
  getMatchupLoadoutIdentity,
  matchupLoadoutSourceSlug
} from '../matchup-overlay'
import { restoreRecipe } from './recipe-restore'

const STARTER_BUILDS = 3
const CORE_BUILDS = 4

/** 只记实际写入的方案及其来源，不含胜率、出场率或界面上额外展示的备选。 */
export function itemSetContentKey(build: OpggChampionBuildResponse) {
  const { starter_items, boots, prism_items, core_items, last_items } = build.data
  return JSON.stringify(
    [
      starter_items?.slice(0, STARTER_BUILDS),
      boots,
      prism_items,
      core_items?.slice(0, CORE_BUILDS),
      last_items
    ].map((rows) =>
      (rows ?? []).map((row) => [isBzRecommendation(row), row.ids.map(restoreRecipe)])
    )
  )
}

type FlashPreference = 'auto' | 'd' | 'f'
export interface AutomaticWrite<T extends unknown[] = []> {
  current: () => boolean
  previous?: string
  remember: (selection: string, ...extra: T) => void
}

export type ManualSlot = 'runes' | 'spells' | 'items'
type ManualSelection = (slot: ManualSlot) => () => boolean
const manualSelection: InjectionKey<ManualSelection> = Symbol('manual-loadout')

export function useLoadout(onManual?: ManualSelection) {
  if (onManual) provide(manualSelection, onManual)
  const manual = onManual ?? inject(manualSelection, null)
  const lc = useInstance(LeagueClientRenderer)
  const log = useInstance(LoggerRenderer)

  const lcs = useLeagueClientStore()
  const message = useMessage()

  const componentName = useComponentName()

  const { t } = useTranslation()
  // The label and lane names of this writer's rune pages are defined in one place, because the
  // specialists' import recognises these pages by them too.
  const pageNaming = () => recommendationRunePageNaming((key, options) => t(key, { ...options }))
  const recommendationLabel = pageNaming().label

  // 以下三个写入函数都返回是否写入成功；自动配置只把成功的写入记为“已写过”，失败的下次仍会重试。

  // 更新召唤师技能，会考虑到闪现位置的偏好
  const setSummonerSpells = async (
    ids: number[],
    preference: FlashPreference | (() => FlashPreference),
    auto?: AutomaticWrite<[FlashPreference]> & { matches: (selection: MySelection) => boolean }
  ) => {
    const current = auto?.current ?? manual?.('spells')
    try {
      const selection = (await lc.api.champSelect.getMySelections()).data

      const [oldSpell1Id, oldSpell2Id] = [selection.spell1Id, selection.spell2Id]
      if (current && !current()) return false
      if (
        auto &&
        (!auto.matches(selection) ||
          (auto.previous && auto.previous !== [oldSpell1Id, oldSpell2Id].join(',')))
      )
        return false
      const flashPosition = typeof preference === 'function' ? preference() : preference
      let [newSpell1Id, newSpell2Id] = ids

      // 有闪现的情况且不为 auto 时, 优先按照偏好闪现位置, 否则强制按照 auto
      if (
        flashPosition !== 'auto' &&
        (newSpell1Id === SUMMONER_SPELL_FLASH_ID || newSpell2Id === SUMMONER_SPELL_FLASH_ID)
      ) {
        if (newSpell2Id === SUMMONER_SPELL_FLASH_ID) {
          if (flashPosition === 'd') {
            ;[newSpell1Id, newSpell2Id] = [newSpell2Id, newSpell1Id]
          }
        } else if (newSpell1Id === SUMMONER_SPELL_FLASH_ID) {
          if (flashPosition === 'f') {
            ;[newSpell1Id, newSpell2Id] = [newSpell2Id, newSpell1Id]
          }
        }
      } else {
        if (newSpell1Id === oldSpell2Id || newSpell2Id === oldSpell1Id) {
          ;[newSpell1Id, newSpell2Id] = [newSpell2Id, newSpell1Id]
        }
      }

      await lc.api.champSelect.setSummonerSpells({
        spell1Id: newSpell1Id,
        spell2Id: newSpell2Id
      })
      // Keep the successful selection for the next conflict check even when the
      // recommendation changed in flight. Only the current request can notify.
      auto?.remember([newSpell1Id, newSpell2Id].join(','), flashPosition)
      if (current && !current()) return false

      message.success(() => t('opgg.view.success', { reason: t('opgg.view.summonerSpells') }))

      if (lcs.chat.conversations.championSelect) {
        lc.api.chat
          .chatSend(
            lcs.chat.conversations.championSelect.id,
            t('opgg.view.spellsSet', {
              spell1: lcs.gameData.summonerSpellName(newSpell1Id),
              spell2: lcs.gameData.summonerSpellName(newSpell2Id)
            }),
            'celebration'
          )
          .catch((error) => {
            log.warn(componentName, 'Failed to send summoner spells message', error)
          })
      }

      return true
    } catch (error) {
      if (current && !current()) return false
      log.warn(componentName, '	set summoner spells failed', error)
      message.warning(t('opgg.view.setSpellsFailedMessage', { reason: (error as any).message }))
      return false
    }
  }

  // 获取符文页名称，如果位置为 none，则只显示英雄名称
  const matchupNameSuffix = (matchup?: MatchupLoadoutIdentity | null) => {
    if (!matchup) return ''
    const opponentName = lcs.gameData.championName(matchup.opponentChampionId)
    return formatMatchupLoadoutSuffix(opponentName, matchup.source)
  }

  const getRunePageName = (
    championId: number,
    position: string,
    matchup?: MatchupLoadoutIdentity | null
  ) => {
    if (position === 'none') {
      return `${recommendationLabel} ${lcs.gameData.championName(championId)}${matchupNameSuffix(matchup)}`
    }

    return `${recommendationLabel} ${lcs.gameData.championName(championId)} - ${t(
      `opgg.filters.positions.${position}`
    )}${matchupNameSuffix(matchup)}`
  }

  const setRunes = async (
    runes: {
      primary_page_id: number
      secondary_page_id: number
      primary_rune_ids: number[]
      secondary_rune_ids: number[]
      stat_mod_ids: number[]
    },
    meta: {
      championId: number
      position: string
      matchup?: MatchupLoadoutIdentity | null
    },
    auto?: AutomaticWrite
  ) => {
    const { championId, position, matchup } = meta
    const current = auto?.current ?? manual?.('runes') ?? (() => true)

    try {
      const result = await writeRunePage(lc.api.perks, {
        name: getRunePageName(championId, position, matchup),
        ...pageNaming(),
        champions: lcs.gameData.champions,
        runes: {
          primaryStyleId: runes.primary_page_id,
          subStyleId: runes.secondary_page_id,
          selectedPerkIds: [
            ...runes.primary_rune_ids,
            ...runes.secondary_rune_ids,
            ...runes.stat_mod_ids
          ]
        },
        current,
        onSelected: auto?.remember,
        previous: auto?.previous
      })
      if (!current()) return false
      if (!('selection' in result)) {
        if (result.status === 'unavailable') message.warning(t('opgg.view.autoRunePageUnavailable'))
        return false
      }
      auto?.remember(result.selection)
      const newRunePageAdded = result.status === 'created'

      message.success(() => t('opgg.view.success', { reason: t('opgg.view.runes') }))

      if (lcs.chat.conversations.championSelect) {
        lc.api.chat
          .chatSend(
            lcs.chat.conversations.championSelect.id,
            t('opgg.view.runesSet', {
              name: getRunePageName(championId, position, matchup),
              action: newRunePageAdded ? t('opgg.view.create') : t('opgg.view.replace')
            }),
            'celebration'
          )
          .catch((error) => {
            log.warn(componentName, 'Failed to send runes message', error)
          })
      }

      return true
    } catch (error) {
      if (!current()) return false
      log.warn(componentName, 'set runes failed', error)
      message.warning(t('opgg.view.setRunesFailedMessage', { reason: (error as any).message }))
      return false
    }
  }

  const toItemSetsUid = (traits: {
    championId: number
    mode?: string
    region?: string
    tier?: string
    position?: string
    version?: string
    matchup?: MatchupLoadoutIdentity | null
  }) => {
    const base = `akari1-${traits.championId}-${traits.mode || '_'}-${traits.region || '_'}-${traits.tier || '_'}-${traits.position || '_'}-${traits.version || '_'}`
    return traits.matchup
      ? `${base}-vs${traits.matchup.opponentChampionId}-${matchupLoadoutSourceSlug(traits.matchup.source)}`
      : base
  }

  const getItemSetsTitle = (options: {
    championId: number
    mode: string
    position: string
    matchup?: MatchupLoadoutIdentity | null
  }) => {
    const { championId, mode, position, matchup } = options

    const championName = lcs.gameData.championName(championId)
    let title = `${recommendationLabel} ${championName}`

    if (mode) {
      const modeName = t(`opgg.filters.modes.${mode}`)
      title += ` - ${modeName || mode}`
    }

    const hasPosition = position && position !== 'none'
    if (hasPosition) {
      const positionName = t(`opgg.filters.positions.${position}`)
      title += ` - ${positionName || position}`
    }

    return `${title}${matchupNameSuffix(matchup)}`
  }

  const getItemSetsChatName = (options: {
    championId: number
    position: string
    matchup?: MatchupLoadoutIdentity | null
  }) => {
    const { championId, position, matchup } = options

    const championName = lcs.gameData.championName(championId)
    let name = `${recommendationLabel} ${championName}`

    const hasPosition = position && position !== 'none'
    if (hasPosition) {
      const positionName = t(`opgg.filters.positions.${position}`)
      name += ` - ${positionName || position}`
    }

    return `${name}${matchupNameSuffix(matchup)}`
  }

  const writeItemSets = async (
    champion: OpggChampionBuildResponse,
    meta: {
      position: string
      mode: string
      region: string
      tier: string
    },
    current: () => boolean = manual?.('items') ?? (() => true)
  ) => {
    try {
      const itemGroups: Array<{ title: string; items: number[] }> = []
      const championId = champion.data.summary.id
      const matchup = getMatchupLoadoutIdentity(champion.data)

      const newUid = toItemSetsUid({
        championId,
        mode: meta.mode,
        region: meta.region,
        tier: meta.tier,
        position: meta.position,
        version: champion.meta.version,
        matchup
      })

      if (champion.data.starter_items && champion.data.starter_items.length) {
        champion.data.starter_items.slice(0, STARTER_BUILDS).forEach((s: any, i: number) => {
          itemGroups.push({
            title: isBzRecommendation(s)
              ? t('opgg.champion.bzStarterItem', { index: i + 1 })
              : t('opgg.champion.starterItem', {
                  index: i + 1,
                  pickRate: (s.pick_rate * 100).toFixed(2)
                }),
            items: s.ids
          })
        })
      }

      if (champion.data.boots && champion.data.boots.length) {
        itemGroups.push({
          title: t('opgg.champion.bootsDesc'),
          items: champion.data.boots.reduce((acc: number[], cur: any) => {
            acc.push(...cur.ids)
            return acc
          }, [])
        })
      }

      // @ts-ignore
      if (champion.data?.prism_items && champion.data?.prism_items.length) {
        itemGroups.push({
          title: t('opgg.champion.prismItemsDesc'),
          items: champion.data?.prism_items.reduce((acc: number[], cur: any) => {
            acc.push(...cur.ids)
            return acc
          }, [])
        })
      }

      if (champion.data.core_items && champion.data.core_items.length) {
        champion.data.core_items.slice(0, CORE_BUILDS).forEach((s: any, i: number) => {
          itemGroups.push({
            title: isBzRecommendation(s)
              ? t('opgg.champion.bzCoreItem', { index: i + 1 })
              : t('opgg.champion.coreItem', {
                  index: i + 1,
                  pickRate: (s.pick_rate * 100).toFixed(2)
                }),
            items: s.ids
          })
        })
      }

      if (champion.data.last_items && champion.data.last_items.length) {
        itemGroups.push({
          title: t('opgg.champion.itemsDesc'),
          items: champion.data.last_items.reduce((acc: number[], cur: any) => {
            acc.push(...cur.ids)
            return acc
          }, [])
        })
      }

      await lc.writeItemSetsToDisk([
        {
          uid: newUid,
          title: getItemSetsTitle({
            championId,
            mode: meta.mode,
            position: meta.position,
            matchup
          }),
          sortrank: 0,
          type: 'global',
          map: 'any',
          mode: 'any',
          blocks: itemGroups.map((g) => ({
            type: g.title,
            items: g.items.map((i) => ({
              id: restoreRecipe(i).toString(),
              count: 1
            }))
          })),
          associatedChampions: [],
          associatedMaps: [],
          preferredItemSlots: []
        }
      ])

      // The file was replaced. A newer queued build must compare against that file.
      if (!current()) return true
      message.success(t('opgg.champion.writtenToDisk'))

      if (lcs.chat.conversations.championSelect) {
        lc.api.chat
          .chatSend(
            lcs.chat.conversations.championSelect.id,
            t('opgg.champion.writeToDisk', {
              name: getItemSetsChatName({
                championId,
                position: meta.position,
                matchup
              })
            }),
            'celebration'
          )
          .catch((error) => {
            log.warn(componentName, 'Failed to send item sets message', error)
          })
      }

      return true
    } catch (error) {
      if (!current()) return false
      log.warn(componentName, 'write item sets failed', error)

      message.warning(
        t('opgg.champion.writeFileFailedMessage', {
          reason: (error as any).message
        })
      )
      return false
    }
  }

  return {
    setSummonerSpells,
    setRunes,
    writeItemSets
  }
}

export function hasItemsSets(champion: OpggChampionBuildResponse) {
  return (
    (champion.data.starter_items && champion.data.starter_items.length) ||
    (champion.data.boots && champion.data.boots.length) ||
    (champion.data.prism_items && champion.data.prism_items.length) ||
    (champion.data.core_items && champion.data.core_items.length) ||
    (champion.data.last_items && champion.data.last_items.length)
  )
}
