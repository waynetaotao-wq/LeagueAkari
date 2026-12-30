import { i18next } from '@main/i18n'
import {
  canConfigureSeat,
  personalPresetKeys,
  personalPresets
} from '@shared/shards/auto-champ-config'
import {
  PRESET_RUNE_PAGE_LABEL,
  presetRunePageNaming,
  writeRunePage
} from '@shared/shards/auto-champ-config/rune-page'
import { formatError } from '@shared/utils/errors'
import { compareShallow } from 'mobx'

import type { AutoChampionConfigMainContext, ChampionConfigMeta } from './context'
import type { ChampionRunesConfig, SummonerSpellsConfig } from './state'

export class AutoChampConfigController {
  constructor(private readonly context: AutoChampionConfigMainContext) {}

  watch() {
    this._watchCurrentChampion()
    this._watchChampionSelectConversation()
  }

  private _watchCurrentChampion() {
    const { leagueClient, mobxUtils, settings } = this.context
    const { champSelect, gameflow, summoner } = leagueClient.data
    let revision = 0

    mobxUtils.reaction(
      () => {
        // The champion, the seat and the account arrive through independent events. Wait for
        // them to agree, and ignore the client's once-a-second timer updates afterwards.
        const session = champSelect.session
        const queue = gameflow.session?.gameData.queue
        const championId = champSelect.currentChampion
        const player = summoner.me?.puuid
        if (
          !settings.enabled ||
          !leagueClient.state.isConnected ||
          gameflow.phase !== 'ChampSelect' ||
          !session ||
          !queue?.type ||
          !championId ||
          !player ||
          champSelect.disabledChampionIds.has(championId) ||
          !canConfigureSeat(session, gameflow.session, player, championId)
        )
          return null
        const seat = session.myTeam.find((p) => p.cellId === session.localPlayerCellId)!
        return [
          championId,
          seat.assignedPosition,
          queue.gameMode,
          queue.type,
          player,
          session.id || session.gameId,
          seat.cellId
        ] as const
      },
      (draft) => {
        const version = ++revision
        if (!draft) return
        const [championId, position, gameMode, queueType] = draft
        const target = { championId, assignedPosition: position, gameMode, queueType }
        const { runes, spells } = personalPresets(settings, target)
        const meta = { championId, position }
        const gameId = champSelect.session?.gameId
        const current = () =>
          version === revision &&
          (!gameId || !champSelect.session?.gameId || champSelect.session.gameId === gameId)

        if (runes) {
          void this._createOrReplaceRunesPage(
            runes,
            meta,
            () => current() && personalPresets(settings, target).runes === runes
          )
        }

        if (spells) {
          void this._applySummonerSpells(
            spells,
            meta,
            () => current() && personalPresets(settings, target).spells === spells
          )
        }
      },
      { equals: compareShallow }
    )
  }

  private _watchChampionSelectConversation() {
    const { leagueClient, mobxUtils, settings } = this.context

    mobxUtils.reaction(
      () =>
        [
          leagueClient.data.chat.conversations.championSelect?.id,
          Boolean(leagueClient.data.gameflow.session),
          Boolean(leagueClient.data.champSelect.session)
        ] as const,
      ([id, g, c]) => {
        if (
          settings.enabled &&
          id &&
          leagueClient.data.gameflow.phase === 'ChampSelect' &&
          g &&
          c
        ) {
          const gSession = leagueClient.data.gameflow.session!
          const cSession = leagueClient.data.champSelect.session!

          const localPlayerCellId = cSession.localPlayerCellId
          const self = cSession.myTeam.find((player) => player.cellId === localPlayerCellId)

          if (!self) {
            return
          }

          const gameMode = gSession.gameData.queue.gameMode
          const queueType = gSession.gameData.queue.type
          const selfPosition = self.assignedPosition

          const keys = personalPresetKeys({ gameMode, queueType, assignedPosition: selfPosition })
          if (!keys.length) {
            return
          }

          // 寻找已配置的所有英雄
          const runesChampionIds: number[] = []
          const spellsChampionIds: number[] = []

          Object.entries(settings.runesV2).forEach(([championId, runesConfig]) => {
            if (keys.some((key) => runesConfig[key])) {
              runesChampionIds.push(Number(championId))
            }
          })

          Object.entries(settings.summonerSpells).forEach(([championId, spellsConfig]) => {
            if (keys.some((key) => spellsConfig[key])) {
              spellsChampionIds.push(Number(championId))
            }
          })

          const unionChampionIds = Array.from(new Set([...runesChampionIds, ...spellsChampionIds]))
          const names = unionChampionIds
            .map((id) => leagueClient.data.gameData.champions[id]?.name || id)
            .slice(0, 16)

          if (names.length) {
            void this._sendInChat(
              i18next.t('auto-champ-config-main.auto-config-enabled', {
                names: names.join(', ')
              })
            )
          } else {
            void this._sendInChat(
              i18next.t('auto-champ-config-main.auto-config-enabled-no-champion')
            )
          }
        }
      },
      { equals: compareShallow }
    )
  }

  private _getRunesName(config: ChampionRunesConfig, meta: ChampionConfigMeta) {
    const { leagueClient } = this.context
    const { championId, position } = meta

    const championName = leagueClient.data.gameData.champions[championId]?.name || championId
    const positionName = position ? i18next.t(`positions.${position}`, { ns: 'common' }) : null

    const primaryStyleName =
      leagueClient.data.gameData.perkstyles.styles[config.primaryStyleId]?.name ||
      config.primaryStyleId
    const subStyleName =
      leagueClient.data.gameData.perkstyles.styles[config.subStyleId]?.name || config.subStyleId
    const perkNames = config.selectedPerkIds.map(
      (id) => leagueClient.data.gameData.perks[id]?.name || id
    )

    if (positionName) {
      return {
        pageName: `${PRESET_RUNE_PAGE_LABEL} ${i18next.t(
          'auto-champ-config-main.runes.pageNameWithPosition',
          {
            name: championName,
            position: positionName
          }
        )}`,
        message: i18next.t('auto-champ-config-main.runes.appliedWithPosition', {
          name: championName,
          primary: primaryStyleName,
          sub: subStyleName,
          all: perkNames.join(', '),
          position: positionName
        }),
        errorMessage: i18next.t('auto-champ-config-main.runes.errorAppliedWithPosition', {
          name: championName,
          position: positionName
        })
      }
    } else {
      return {
        pageName: `${PRESET_RUNE_PAGE_LABEL} ${i18next.t('auto-champ-config-main.runes.pageName', {
          name: championName
        })}`,
        message: i18next.t('auto-champ-config-main.runes.applied', {
          name: championName,
          primary: primaryStyleName,
          sub: subStyleName,
          all: perkNames.join(', ')
        }),
        errorMessage: i18next.t('auto-champ-config-main.runes.errorApplied', {
          name: championName
        })
      }
    }
  }

  private _getSummonerSpellsName(config: SummonerSpellsConfig, meta: ChampionConfigMeta) {
    const { leagueClient } = this.context
    const { championId, position } = meta

    const championName = leagueClient.data.gameData.champions[championId]?.name || championId
    const positionName = position ? i18next.t(`positions.${position}`, { ns: 'common' }) : null

    const spell1Name =
      leagueClient.data.gameData.summonerSpells[config.spell1Id]?.name || config.spell1Id
    const spell2Name =
      leagueClient.data.gameData.summonerSpells[config.spell2Id]?.name || config.spell2Id

    if (positionName) {
      return {
        message: i18next.t('auto-champ-config-main.summonerSpells.appliedWithPosition', {
          name: championName,
          spell1: spell1Name,
          spell2: spell2Name,
          position: positionName
        }),
        errorMessage: i18next.t('auto-champ-config-main.summonerSpells.errorAppliedWithPosition', {
          name: championName,
          position: positionName
        })
      }
    } else {
      return {
        message: i18next.t('auto-champ-config-main.summonerSpells.applied', {
          name: championName,
          spell1: spell1Name,
          spell2: spell2Name
        }),
        errorMessage: i18next.t('auto-champ-config-main.summonerSpells.errorApplied', {
          name: championName
        })
      }
    }
  }

  private async _createOrReplaceRunesPage(
    config: ChampionRunesConfig,
    meta: ChampionConfigMeta,
    current: () => boolean
  ) {
    const { ipc, leagueClient, logger, namespace } = this.context
    const { message, pageName, errorMessage } = this._getRunesName(config, meta)
    try {
      const result = await writeRunePage(leagueClient.api.perks, {
        name: pageName,
        // Defined in one place: the specialists' import recognises these pages by it too.
        ...presetRunePageNaming((key, options) => i18next.t(key, { ...options })),
        champions: leagueClient.data.gameData.champions,
        runes: config,
        current
      })
      if (!current() || result.status === 'changed' || result.status === 'edited') return
      if (result.status === 'unavailable') {
        logger.warn('No safe rune page available for the personal preset')
        await this._sendInChat(errorMessage)
        return
      }
      await this._sendInChat(message)
      logger.info('Runes page updated', config, meta)
    } catch (error) {
      if (!current()) return
      ipc.sendEvent(namespace, 'error-runes-update', formatError(error))
      logger.warn('Unable to update runes page', error)
      await this._sendInChat(errorMessage)
    }
  }

  private async _applySummonerSpells(
    config: SummonerSpellsConfig,
    meta: ChampionConfigMeta,
    current: () => boolean
  ) {
    const { ipc, leagueClient, logger, namespace } = this.context
    const { message, errorMessage } = this._getSummonerSpellsName(config, meta)

    try {
      await leagueClient.api.champSelect.setSummonerSpells({
        spell1Id: config.spell1Id,
        spell2Id: config.spell2Id
      })

      if (!current()) return
      await this._sendInChat(message)
    } catch (error) {
      if (!current()) return
      ipc.sendEvent(namespace, 'error-spells-update', formatError(error))
      logger.warn(`Unable to update summoner spells`, error)
      await this._sendInChat(errorMessage)
    }
  }

  private async _sendInChat(message: string) {
    const { ipc, leagueClient, logger, namespace } = this.context

    if (!leagueClient.data.chat.conversations.championSelect) {
      return
    }

    try {
      await leagueClient.api.chat.chatSend(
        leagueClient.data.chat.conversations.championSelect.id,
        `[League Akari] ${message}`,
        'celebration'
      )
    } catch (error) {
      ipc.sendEvent(namespace, 'error-chat-send', formatError(error))
      logger.warn(`Unable to send message`, error)
    }
  }
}
