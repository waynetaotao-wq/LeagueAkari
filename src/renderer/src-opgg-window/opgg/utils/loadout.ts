import { useComponentName } from '@renderer-shared/composables/useComponentName'
import { useInstance } from '@renderer-shared/shards'
import { LeagueClientRenderer } from '@renderer-shared/shards/league-client'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import { LoggerRenderer } from '@renderer-shared/shards/logger'
import { SUMMONER_SPELL_FLASH_ID } from '@shared/constants/summoner-spells'
import { OpggChampionBuildResponse } from '@shared/types/opgg'
import { useTranslation } from 'i18next-vue'
import { useMessage } from 'naive-ui'

import { isBzRecommendation } from '../bz-overlay'
import {
  type MatchupLoadoutIdentity,
  formatMatchupLoadoutSuffix,
  getMatchupLoadoutIdentity,
  matchupLoadoutSourceSlug
} from '../matchup-overlay'
import { restoreRecipe } from './recipe-restore'

export function useLoadout() {
  const lc = useInstance(LeagueClientRenderer)
  const log = useInstance(LoggerRenderer)

  const lcs = useLeagueClientStore()
  const message = useMessage()

  const componentName = useComponentName()

  const { t } = useTranslation()
  const recommendationLabel = `[${t('appName', { ns: 'common' })}]`

  // 以下三个写入函数都返回是否写入成功；自动配置只把成功的写入记为“已写过”，失败的下次仍会重试。

  // 更新召唤师技能，会考虑到闪现位置的偏好
  const setSummonerSpells = async (
    ids: number[],
    flashPosition: 'auto' | 'd' | 'f',
    current: () => boolean = () => true
  ) => {
    try {
      const selection = (await lc.api.champSelect.getMySelections()).data

      const [oldSpell1Id, oldSpell2Id] = [selection.spell1Id, selection.spell2Id]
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

      if (!current()) return false
      await lc.api.champSelect.setSummonerSpells({
        spell1Id: newSpell1Id,
        spell2Id: newSpell2Id
      })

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
    current: () => boolean = () => true
  ) => {
    const { championId, position, matchup } = meta

    try {
      const inventory = (await lc.api.perks.getPerkInventory()).data
      if (!current()) return false
      let newRunePageAdded = false

      if (inventory.canAddCustomPage) {
        const { data: added } = await lc.api.perks.postPerkPage({
          name: getRunePageName(championId, position, matchup),
          isEditable: true,
          primaryStyleId: runes.primary_page_id.toString()
        })
        if (!current()) return false
        await lc.api.perks.putPage({
          id: added.id,
          isRecommendationOverride: false,
          isTemporary: false,
          name: getRunePageName(championId, position, matchup),
          primaryStyleId: runes.primary_page_id,
          selectedPerkIds: [
            ...runes.primary_rune_ids,
            ...runes.secondary_rune_ids,
            ...runes.stat_mod_ids
          ],
          subStyleId: runes.secondary_page_id
        })
        if (!current()) return false
        await lc.api.perks.putCurrentPage(added.id)
        newRunePageAdded = true
      } else {
        const pages = (await lc.api.perks.getPerkPages()).data
        if (!current() || !pages.length) {
          return false
        }

        const page1 = pages[0]

        await lc.api.perks.putPage({
          id: page1.id,
          isRecommendationOverride: false,
          isTemporary: false,
          name: getRunePageName(championId, position, matchup),
          primaryStyleId: runes.primary_page_id,
          selectedPerkIds: [
            ...runes.primary_rune_ids,
            ...runes.secondary_rune_ids,
            ...runes.stat_mod_ids
          ],
          subStyleId: runes.secondary_page_id
        })

        if (!current()) return false
        await lc.api.perks.putCurrentPage(page1.id)
      }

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
    }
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
        champion.data.starter_items.slice(0, 3).forEach((s: any, i: number) => {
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
        champion.data.core_items.slice(0, 4).forEach((s: any, i: number) => {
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
      log.warn(componentName, 'write item sets failed', error)

      message.warning(
        t('opgg.champion.writeFileFailedMessage', {
          error: (error as any).message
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
