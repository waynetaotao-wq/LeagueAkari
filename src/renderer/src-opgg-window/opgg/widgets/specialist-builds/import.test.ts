import { AKARI_NO_RETRY_HEADER } from '@shared/akari-protocol/namespace'
import { generatedRunePage } from '@shared/shards/auto-champ-config/rune-page'
import {
  type SpecialistGame,
  type SpecialistHistory,
  SPECIALIST_RUNE_PAGE as pageName,
  specialistFor
} from '@shared/shards/specialist-builds'
import type { RolePriors } from '@shared/types/counter-intel'
import type { ChampSelectSession } from '@shared/types/league-client/champ-select'
import type { Style, SummonerSpell } from '@shared/types/league-client/game-data'
import type { GameflowSession } from '@shared/types/league-client/gameflow'
import type { PerkPage } from '@shared/types/league-client/perks'
import axios, { type InternalAxiosRequestConfig } from 'axios'
import i18next from 'i18next'
import fs from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { effectScope, reactive, shallowRef } from 'vue'
import YAML from 'yaml'

import { selectOpponent, specialistDraft } from './draft'
import { type ImportRequest, type PageChoice, importLoadout } from './import-executor'
import {
  type HandBack,
  type ImportOutcome,
  allowedPatch,
  canWriteDraft,
  clientPatch,
  draftObstacle,
  handBack,
  importTarget,
  reliableOpponent,
  revokedByHand,
  runePage,
  runesFromGame,
  spellPair,
  spellsFromGame,
  suppliesRoleStatistics
} from './import-rules'
import { statusText, statusTone } from './import-status'
import { type ImportDisplay, useSpecialistImport } from './use-import'

const stores = vi.hoisted(() => ({
  instance: vi.fn(),
  settings: vi.fn(),
  league: vi.fn(),
  // What the card tells the general auto-config about the slots it has handed back.
  handBack: vi.fn(),
  // The queue Zed99's imports share with the general writes. By default it is free.
  queue: vi.fn((task: () => Promise<unknown>) => task())
}))
vi.mock('@renderer-shared/shards', () => ({ useInstance: stores.instance }))
vi.mock('@renderer-shared/shards/league-client', () => ({ LeagueClientRenderer: class {} }))
vi.mock('@renderer-shared/shards/logger', () => ({ LoggerRenderer: class {} }))
vi.mock('@renderer-shared/shards/league-client/store', () => ({
  useLeagueClientStore: stores.league
}))
vi.mock('@opgg-window/shards/opgg/store', () => ({ useOpggStore: stores.settings }))
vi.mock('@renderer-shared/shards/auto-champ-config/store', () => ({
  useAutoChampConfigStore: () => ({ settings: { enabled: false } })
}))
vi.mock('@renderer-shared/shards/window-manager/store', () => ({
  useOpggWindowStore: () => ({ settings: { enabled: true } })
}))
vi.mock('../../context', () => ({
  useHasAutoChampConfig: () => () => null,
  useOpgg: () => ({
    runLoadoutTask: stores.queue,
    flashPosition: { value: 'f' },
    handBackSpecialist: stores.handBack
  })
}))

const game: SpecialistGame = {
  startedAt: 1797081843,
  duration: 1264,
  lane: 'middle',
  opponentId: 4,
  side: 'RED',
  won: false,
  kills: 0,
  deaths: 8,
  assists: 1,
  patch: '16.23',
  source: 'deeplol',
  spells: [1, 12],
  primaryStyle: 8300,
  secondaryStyle: 8000,
  keystone: 8369,
  runes: { primary: [8369, 8321, 8313, 8347], secondary: [9105, 8017], shards: [5008, 5008, 5011] },
  purchases: null,
  skills: null,
  finalItems: [1055]
}
const regular = (...perks: number[]) => ({ perks, type: 'kMixedRegularSplashable' })
const stat = (...perks: number[]) => ({ perks, type: 'kStatMod' })
const styles = {
  8300: {
    id: 8300,
    allowedSubStyles: [8000],
    slots: [
      { type: 'kKeyStone', perks: [8369] },
      regular(8321),
      regular(8313),
      regular(8347),
      stat(5005, 5008),
      stat(5008, 5010),
      stat(5011, 5001)
    ]
  },
  8000: { id: 8000, slots: [regular(8009), regular(9105, 9104), regular(8017)] }
} as unknown as Record<number, Style>
const spells = Object.fromEntries(
  [1, 4, 11, 12, 14].map((id) => [id, { id, gameModes: ['CLASSIC'], summonerLevel: 9 }])
) as Record<number, SummonerSpell>
const flow = {
  phase: 'ChampSelect',
  gameData: {
    gameId: 7,
    queue: { gameMode: 'CLASSIC', type: 'RANKED_SOLO_5x5', mapId: 11, id: 420 }
  },
  map: { id: 11 }
} as GameflowSession
// Zed99, the first specialist, and one of those added with the registry. What is imported is
// the game of the specialist of the champion I hold, for that champion and for no other.
const SUBJECTS = [specialistFor(238)!, specialistFor(61)!]
// Ahri: a champion without a specialist.
const PLAIN = 103

// The composable reads the names of the general writers' rune pages (label, lanes) from the
// app's global translations. Here they are these, unless a module under test brought its own.
if (!i18next.isInitialized)
  await i18next.init({
    lng: 'en',
    ns: ['renderer', 'common'],
    defaultNS: 'renderer',
    resources: {
      en: {
        renderer: {
          opgg: {
            filters: {
              positions: {
                top: 'Top',
                jungle: 'Jungle',
                mid: 'Mid',
                adc: 'Bot',
                support: 'Support'
              }
            }
          }
        },
        common: {
          appName: 'League Akari',
          positions: {
            top: 'Top',
            jungle: 'Jungle',
            middle: 'Middle',
            bottom: 'Bottom',
            utility: 'Support'
          }
        }
      }
    }
  })
/** The mid lane as the recommendation window writes it into a page name. */
const MID = String(i18next.t('opgg.filters.positions.mid'))

describe.each(SUBJECTS)('import for $label ($championId)', (specialist) => {
  const own = specialist.championId
  const another = SUBJECTS.find((entry) => entry !== specialist)!
  // How a log line names the champion and its fixed public account.
  const tag = `champion=${own} specialist="${specialist.label}"`
  function session() {
    const myTeam = [{ cellId: 2, puuid: 'self', championId: own, assignedPosition: 'middle' }]
    const theirTeam = [4, 64, 22, 86, 89].map((championId, i) => ({
      cellId: i + 5,
      championId,
      assignedPosition: i === 0 ? 'middle' : ''
    }))
    return {
      id: 'draft',
      gameId: 7,
      queueId: 420,
      localPlayerCellId: 2,
      isSpectating: false,
      benchEnabled: false,
      myTeam,
      theirTeam,
      timer: { phase: 'BAN_PICK', adjustedTimeLeftInPhase: 24000 },
      actions: [
        [...myTeam, ...theirTeam].map((p) => ({
          actorCellId: p.cellId,
          championId: p.championId,
          type: 'pick',
          completed: true,
          isInProgress: false
        }))
      ]
    } as ChampSelectSession
  }
  function resolve(s: ChampSelectSession) {
    const draft = specialistDraft('ChampSelect', s, flow.gameData.queue)!
    // Without enemy lanes there is no target yet; only the executor tests need one.
    const opponent = selectOpponent(draft, 0, null)
    return (opponent && importTarget(draft, opponent, s, 'self'))!
  }

  describe(' import eligibility', () => {
    it('waits for both locks, honors swaps, rejects an expired clock, a different account or a different session', () => {
      const s = session()
      const target = resolve(s)
      const eligible = () => canWriteDraft(s, flow, target)
      expect(eligible()).toBe(true)
      s.actions[0][0].completed = false
      expect(eligible()).toBe(false)
      s.actions[0][0].completed = true
      s.actions[0][1].completed = false
      expect(eligible()).toBe(false)
      s.actions = []
      expect(eligible()).toBe(false)
      s.timer.phase = 'FINALIZATION'
      expect(eligible()).toBe(true)
      s.timer.adjustedTimeLeftInPhase = 0
      expect(eligible()).toBe(false)
      for (const mutate of [
        (v: ChampSelectSession) => (v.myTeam[0].championId = PLAIN),
        // A trade to another champion that has a specialist is still not the champion decided for.
        (v: ChampSelectSession) => (v.myTeam[0].championId = another.championId),
        (v: ChampSelectSession) => (v.theirTeam[0].championId = 103),
        (v: ChampSelectSession) => (v.myTeam[0].puuid = 'another'),
        (v: ChampSelectSession) => (v.gameId = 99),
        (v: ChampSelectSession) => (v.localPlayerCellId = 7),
        (v: ChampSelectSession) => (v.isSpectating = true),
        (v: ChampSelectSession) => (v.skipChampionSelect = true),
        (v: ChampSelectSession) => (v.timer.phase = 'GAME_STARTING')
      ]) {
        const changed = session()
        mutate(changed)
        expect(canWriteDraft(changed, flow, target)).toBe(false)
      }
    })

    // [lolps] The client writes the game-flow game id when a game starts and leaves it until
    // the next one starts. In a champion select it is therefore 0 (the first of a client run)
    // or the id of the game before (every later one; the client's own logs of 2026-12-28,
    // eleven champion selects in a row). It never names the champion select that is running.
    it('writes whatever game id the game-flow session still carries from the game before', () => {
      const s = session()
      const target = resolve(s)
      for (const gameId of [0, 6, 7, 9000000006]) {
        const carried = { ...flow, gameData: { ...flow.gameData, gameId } } as GameflowSession
        expect(draftObstacle(s, carried, target)).toBeNull()
        expect(canWriteDraft(s, carried, target)).toBe(true)
      }
      // Another champion select is still told apart: by the champion select's own identity.
      const other = session()
      other.gameId = 8
      expect(draftObstacle(other, flow, target)).toBe('session')
    })

    it('names what stands in the way of a write', () => {
      const target = resolve(session())
      const after = (mutate: (v: ChampSelectSession) => unknown, f = flow) => {
        const changed = session()
        mutate(changed)
        return draftObstacle(changed, f, target)
      }
      expect(after(() => {})).toBeNull()
      expect(after((v) => (v.actions[0][0].completed = false))).toBe('myPick')
      expect(after((v) => (v.actions[0][0].isInProgress = true))).toBe('myPick')
      expect(after((v) => (v.actions[0][1].completed = false))).toBe('enemyPick')
      expect(after((v) => (v.gameId = 99))).toBe('session')
      expect(after((v) => (v.localPlayerCellId = 7))).toBe('session')
      expect(after((v) => (v.queueId = 440))).toBe('session')
      expect(after((v) => (v.isSpectating = true))).toBe('flow')
      expect(after((v) => (v.benchEnabled = true))).toBe('flow')
      expect(after((v) => (v.timer.phase = 'PLANNING'))).toBe('phase')
      expect(after((v) => (v.timer.phase = 'GAME_STARTING'))).toBe('phase')
      expect(
        after((v) => Object.assign(v.timer, { phase: 'FINALIZATION', adjustedTimeLeftInPhase: 0 }))
      ).toBe('phase')
      expect(after((v) => (v.myTeam[0].championId = PLAIN))).toBe('seat')
      expect(after((v) => (v.myTeam[0].puuid = 'another'))).toBe('seat')
      expect(after((v) => (v.theirTeam[0].championId = 103))).toBe('seat')
      // A second enemy seat claims my lane: the one the client named is no longer certain.
      expect(after((v) => (v.theirTeam[1].assignedPosition = 'middle'))).toBe('lane')
      const flows: Partial<GameflowSession>[] = [
        { phase: 'InProgress' },
        { gameClient: { running: true } } as Partial<GameflowSession>,
        { map: { id: 12 } } as Partial<GameflowSession>,
        { gameData: { ...flow.gameData, queue: { ...flow.gameData.queue, id: 440 } } },
        { gameData: { ...flow.gameData, queue: { ...flow.gameData.queue, mapId: 12 } } },
        { gameData: { ...flow.gameData, queue: { ...flow.gameData.queue, gameMode: 'ARAM' } } }
      ]
      for (const change of flows)
        expect(after(() => {}, { ...flow, ...change } as GameflowSession)).toBe('flow')
      // A prediction waits for all five enemy picks, not only for the one it names.
      const guessed = session()
      guessed.theirTeam[0].assignedPosition = ''
      const draft = specialistDraft('ChampSelect', guessed, flow.gameData.queue)!
      const guess = importTarget(draft, { id: 4, reason: 'predicted' }, guessed, 'self')!
      expect(draftObstacle(guessed, flow, guess)).toBeNull()
      guessed.actions[0][5].isInProgress = true
      expect(draftObstacle(guessed, flow, guess)).toBe('enemyPick')
      guessed.actions[0][5].isInProgress = false
      guessed.theirTeam[4].assignedPosition = 'top'
      expect(draftObstacle(guessed, flow, guess)).toBeNull()
      guessed.theirTeam[4].assignedPosition = 'middle'
      expect(draftObstacle(guessed, flow, guess)).toBe('lane')
      expect(
        draftObstacle(guessed, flow, { ...guess, opponent: { id: 4, reason: 'preview' } })
      ).toBe('preview')
    })

    it('previews early guesses without importing, and requires evidence for a full-team prediction', () => {
      const s = session()
      s.theirTeam[0].assignedPosition = ''
      const draft = () => specialistDraft('ChampSelect', s, flow.gameData.queue)!
      const target = { id: 4, reason: 'predicted' as const }
      const priors = {
        4: { middle: 0.97 },
        64: { jungle: 0.99 },
        22: { bottom: 1 },
        86: { top: 1 },
        89: { utility: 1 }
      }
      expect(reliableOpponent(draft(), target, priors)).toBe(true)
      expect(reliableOpponent(draft(), { id: 4, reason: 'preview' }, priors)).toBe(false)
      expect(reliableOpponent(draft(), target, { ...priors, 89: {} })).toBe(false)
      expect(
        reliableOpponent(draft(), target, {
          ...priors,
          4: { middle: 0.5, top: 0.5 },
          86: { middle: 0.5, top: 0.5 }
        })
      ).toBe(false)
      const expected = importTarget(draft(), target, s, 'self')!
      expect(canWriteDraft(s, flow, expected)).toBe(true)
      s.actions[0][5].completed = false
      expect(selectOpponent(draft(), 0, priors)).toEqual(target)
      expect(reliableOpponent(draft(), target, priors)).toBe(false)
      expect(canWriteDraft(s, flow, expected)).toBe(false)
    })

    it('accepts at most one published patch back, including an evidenced season boundary', () => {
      expect(clientPatch('16.24.555.4444')).toBe('16.24')
      expect(clientPatch('16.24-extra')).toBeNull()
      // [lolps] How the client really names the game it runs: the numbers, then build
      // information after a plus sign. The first string is what the client's own patch plugin
      // logged as its game version on 2026-12-29 ("Patcher Game Client Version"), the second how
      // the same release is named in its list of installed parts. Read strictly as digits and
      // dots, this was "patch unknown" in every import of a real evening.
      const real =
        '16.24.8469498+branch.releases-16-24.code.public.content.release.anticheat.vanguard'
      expect(clientPatch(real)).toBe('16.24')
      expect(
        clientPatch(
          '16.24.8469498+branch.releases-16-24.code.public.content.release.cpuarch.x86.platform.windows'
        )
      ).toBe('16.24')
      expect(clientPatch('16.24.846.9498+branch.releases-16-24.code.public.content.release')).toBe(
        '16.24'
      )
      expect(clientPatch('16.24.846.9498+anything.else')).toBe('16.24')
      expect(clientPatch(` ${real}\n`)).toBe('16.24')
      // A release branch that contradicts the numbers in front of it is not believed.
      expect(clientPatch(real.replace('releases-16-24', 'releases-16-23'))).toBeNull()
      expect(clientPatch(real.replace('releases-16-24', 'releases-17-1'))).toBeNull()
      for (const other of ['', 'v16.24', '16', '16.', '0.24', '16.0', '116.24', '16.245', 16.24])
        expect(clientPatch(other)).toBeNull()
      expect(clientPatch('16.24 beta')).toBeNull()
      // Found by the independent review of 2026-12-29: a plus sign with nothing after it, and a
      // release named in another spelling than the one seen so far, were both let through.
      expect(clientPatch('16.24+')).toBeNull()
      expect(clientPatch('16.24.1+')).toBeNull()
      for (const contradiction of [
        '16.24.1+branch.releases-16-23-hotfix.code',
        '16.24.1+branch.releases-16.23.code',
        '16.24.1+branch.release-16-23.code',
        '16.24.1+BRANCH.RELEASES-16-23.code',
        '16.24.1+code.branch.releases-16-230',
        '16.24.1+branch.releases-16-24.branch.releases-16-23',
        '16.24.1+content.release_15_24'
      ])
        expect(clientPatch(contradiction), contradiction).toBeNull()
      // The same spellings naming the release of the numbers are fine, and so is build
      // information that names no release.
      for (const consistent of [
        '16.24.1+branch.releases-16-24-hotfix.code',
        '16.24.1+BRANCH.RELEASES-16-24.code',
        '16.24.1+branch.releases-16-24.branch.releases-16-24',
        '16.04.1+branch.releases-16-4.code',
        '16.24.1+content.release.anticheat.vanguard'
      ])
        expect(clientPatch(consistent), consistent).toBe(
          consistent.startsWith('16.04') ? '16.4' : '16.24'
        )
      expect(clientPatch('16.24.1.2.3.4')).toBeNull()
      expect(allowedPatch('16.24', '16.24')).toBe(true)
      expect(allowedPatch('16.23', '16.24')).toBe(true)
      expect(allowedPatch('16.22', '16.24')).toBe(false)
      expect(allowedPatch('16.25', '16.24')).toBe(false)
      expect(allowedPatch('16.24', '17.1')).toBe(false)
      expect(allowedPatch('16.24', '17.1', ['17.1', '16.24', '16.23'])).toBe(true)
    })

    it('enforces the local client rows and shard slots, level, map and Flash preference without inserting Flash', () => {
      const current = { spell1Id: 4, spell2Id: 14 }
      const pair = (
        ids: number[],
        pref: ImportRequest['flash'] = 'auto',
        level = 20,
        map = flow.map
      ) =>
        spellPair({ ...game, spells: ids }, spells, level, map, current, pref, {
          lane: 'middle',
          seat: 'middle'
        })
      expect(pair([1, 12], 'f')).toEqual({ spell1Id: 1, spell2Id: 12 })
      expect(pair([12, 4], 'recorded')).toEqual({ spell1Id: 12, spell2Id: 4 })
      expect(pair([12, 4])).toEqual({ spell1Id: 4, spell2Id: 12 })
      expect(pair([4, 14], 'f')).toEqual({ spell1Id: 14, spell2Id: 4 })
      expect(pair([4, 11])).toBeNull()
      expect(pair([4, 50])).toBeNull()
      expect(pair([1, 12], 'auto', 4)).toBeNull()
      expect(
        pair([1, 12], 'auto', 20, {
          ...flow.map,
          perPositionDisallowedSummonerSpells: { MIDDLE: { spells: [1] } }
        })
      ).toBeNull()
      expect(
        pair([1, 12], 'auto', 20, {
          ...flow.map,
          perPositionRequiredSummonerSpells: { middle: { spells: [4] } }
        })
      ).toBeNull()
      for (const override of [
        { secondary: [9104, 9105] },
        { primary: [8369, 8313, 8321, 8347] },
        { shards: [5008, 5008, 5010] }
      ])
        expect(runePage({ ...game, runes: { ...game.runes!, ...override } }, styles)).toBeNull()
      expect(runePage({ ...game, runes: null }, styles)).toBeNull()
    })
  })

  // Enemy seats in order: 4, 64, 22, 86, 89 on cells 5 to 9.
  function laneDraft(myLane: string, enemyLanes: string[] = []) {
    const s = session()
    s.myTeam[0].assignedPosition = myLane
    s.theirTeam.forEach((p, i) => (p.assignedPosition = enemyLanes[i] ?? ''))
    return s
  }
  const clientLanes = ['middle', 'jungle', 'bottom', 'top', 'utility']
  const lanePriors = {
    4: { middle: 0.97 },
    64: { jungle: 0.99 },
    22: { bottom: 1 },
    86: { top: 1 },
    89: { utility: 1 }
  }

  describe(' import eligibility outside mid', () => {
    it('imports for the one enemy seat the client places in my lane and stops when either seat changes', () => {
      const s = laneDraft('top', clientLanes)
      const draft = () => specialistDraft('ChampSelect', s, flow.gameData.queue)!
      const opponent = selectOpponent(draft(), 0, null)!
      expect(opponent).toEqual({ id: 86, reason: 'assigned' })
      expect(reliableOpponent(draft(), opponent, null)).toBe(true)
      const target = importTarget(draft(), opponent, s, 'self')!
      expect(target).toMatchObject({ lane: 'top', seat: 'top', enemyCell: 8 })
      expect(canWriteDraft(s, flow, target)).toBe(true)
      // The enemy mid is never a target for a top laner, however certain it is.
      expect(reliableOpponent(draft(), { id: 4, reason: 'assigned' }, lanePriors)).toBe(false)
      s.theirTeam[0].assignedPosition = 'top'
      expect(canWriteDraft(s, flow, target)).toBe(false)
      s.theirTeam[0].assignedPosition = 'middle'
      s.myTeam[0].assignedPosition = 'middle'
      expect(canWriteDraft(s, flow, target)).toBe(false)
      s.myTeam[0].assignedPosition = 'top'
      expect(canWriteDraft(s, flow, target)).toBe(true)
      // The top seat goes back to hovering: wait, and never fall back to a guess.
      s.actions[0][4].completed = false
      expect(canWriteDraft(s, flow, target)).toBe(false)
      expect(selectOpponent(draft(), 0, lanePriors)).toBeNull()
    })

    it('imports a prediction only for my own lane, with all five locked and the statistics behind it', () => {
      const s = laneDraft('top')
      const draft = () => specialistDraft('ChampSelect', s, flow.gameData.queue)!
      const target = { id: 86, reason: 'predicted' as const }
      expect(selectOpponent(draft(), 0, lanePriors)).toEqual(target)
      expect(reliableOpponent(draft(), target, lanePriors)).toBe(true)
      // The enemy mid is the likeliest mid laner, which says nothing about my lane.
      expect(reliableOpponent(draft(), { id: 4, reason: 'predicted' }, lanePriors)).toBe(false)
      expect(reliableOpponent(draft(), target, { ...lanePriors, 86: { middle: 1 } })).toBe(false)
      expect(
        reliableOpponent(draft(), target, {
          ...lanePriors,
          86: { top: 0.5, middle: 0.5 },
          4: { top: 0.5, middle: 0.5 }
        })
      ).toBe(false)
      const expected = importTarget(draft(), target, s, 'self')!
      expect(canWriteDraft(s, flow, expected)).toBe(true)
      // The client names a top seat after all, or places the predicted seat elsewhere.
      s.theirTeam[1].assignedPosition = 'top'
      expect(canWriteDraft(s, flow, expected)).toBe(false)
      s.theirTeam[1].assignedPosition = ''
      s.theirTeam[3].assignedPosition = 'jungle'
      expect(canWriteDraft(s, flow, expected)).toBe(false)
      s.theirTeam[3].assignedPosition = ''
      s.actions[0][2].completed = false
      expect(reliableOpponent(draft(), target, lanePriors)).toBe(false)
      expect(canWriteDraft(s, flow, expected)).toBe(false)
    })

    it('imports for the lane chosen in the matchup panel and still watches the seat the client assigned', () => {
      const s = laneDraft('top', clientLanes)
      const key = specialistDraft('ChampSelect', s, flow.gameData.queue)!.key
      const panel = { key, lane: 'middle', target: null, priors: null }
      const draft = specialistDraft('ChampSelect', s, flow.gameData.queue, panel)!
      const opponent = selectOpponent(draft, 0, null)!
      expect(opponent).toEqual({ id: 4, reason: 'assigned' })
      const target = importTarget(draft, opponent, s, 'self')!
      expect(target).toMatchObject({ lane: 'middle', seat: 'top', enemyCell: 5 })
      expect(canWriteDraft(s, flow, target)).toBe(true)
      s.myTeam[0].assignedPosition = 'jungle'
      expect(canWriteDraft(s, flow, target)).toBe(false)
    })

    it('never imports for a lane that is only assumed, not even a seat the client calls mid', () => {
      const s = laneDraft('', clientLanes)
      const draft = specialistDraft('ChampSelect', s, flow.gameData.queue)!
      const guess = selectOpponent(draft, 0, lanePriors)!
      expect(guess).toEqual({ id: 4, reason: 'predicted' })
      expect(reliableOpponent(draft, guess, lanePriors)).toBe(false)
      expect(importTarget(draft, guess, s, 'self')).toBeNull()
      expect(importTarget(draft, { id: 4, reason: 'manual' }, s, 'self')).toBeNull()
    })

    it('writes spells only where the recorded pair is valid for my position and never invents Smite', () => {
      const current = { spell1Id: 4, spell2Id: 14 }
      const pair = (
        ids: number[],
        lane: 'top' | 'jungle' | 'middle',
        seat: string = lane,
        rules: Partial<GameflowSession['map']> = {}
      ) =>
        spellPair(
          { ...game, spells: ids },
          spells,
          30,
          { ...flow.map, ...rules },
          current,
          'recorded',
          {
            lane,
            seat
          }
        )
      const jungleRules = {
        perPositionRequiredSummonerSpells: { JUNGLE: { spells: [11] } },
        perPositionDisallowedSummonerSpells: Object.fromEntries(
          ['TOP', 'MIDDLE', 'BOTTOM', 'UTILITY'].map((key) => [key, { spells: [11] }])
        )
      }
      // A jungle seat requires Smite. A mid game has none, so nothing is written.
      expect(pair([12, 4], 'jungle', 'jungle', jungleRules)).toBeNull()
      expect(pair([12, 4], 'jungle')).toBeNull()
      // His own jungle game does carry it.
      expect(pair([11, 4], 'jungle', 'jungle', jungleRules)).toEqual({ spell1Id: 11, spell2Id: 4 })
      // Smite stays out of every other seat, listed by the client or not.
      expect(pair([11, 4], 'top', 'top', jungleRules)).toBeNull()
      expect(pair([11, 4], 'top')).toBeNull()
      expect(pair([12, 4], 'top', 'top', jungleRules)).toEqual({ spell1Id: 12, spell2Id: 4 })
      // Only the rules of my own position count.
      const midOnly = { perPositionDisallowedSummonerSpells: { MIDDLE: { spells: [12] } } }
      expect(pair([12, 4], 'top', 'top', midOnly)).toEqual({ spell1Id: 12, spell2Id: 4 })
      expect(pair([12, 4], 'middle', 'middle', midOnly)).toBeNull()
      // A lane chosen in the panel does not lift the rules of the seat the client assigned.
      expect(pair([12, 4], 'middle', 'jungle', jungleRules)).toBeNull()
      expect(pair([12, 4], 'middle', 'jungle')).toBeNull()
      expect(pair([11, 4], 'jungle', 'middle')).toBeNull()
      expect(pair([12, 4], 'top', 'middle', midOnly)).toBeNull()
    })

    it('takes runes and spells from a game of another lane, but never across the jungle', () => {
      for (const from of [spellsFromGame, runesFromGame]) {
        expect(from({ lane: 'middle' }, 'middle')).toBe(true)
        expect(from({ lane: 'middle' }, 'top')).toBe(true)
        expect(from({ lane: 'top' }, 'utility')).toBe(true)
        expect(from({ lane: 'jungle' }, 'jungle')).toBe(true)
        expect(from({ lane: 'jungle' }, 'middle')).toBe(false)
        expect(from({ lane: 'middle' }, 'jungle')).toBe(false)
      }
    })
  })

  // Use Axios's real body serialization with a local stand-in for the LCU transport.
  function client(s = session()) {
    const cancel = new AbortController()
    const request: ImportRequest = {
      target: resolve(s),
      game,
      flow,
      styles,
      spells,
      level: 50,
      flash: 'd',
      enabled: ['runes', 'spells'],
      previous: {},
      current: () => true,
      signal: cancel.signal
    }
    const writes: { url: string; method: string; data: unknown; noRetry: boolean }[] = []
    type Page = Pick<
      PerkPage,
      | 'id'
      | 'name'
      | 'current'
      | 'isEditable'
      | 'isValid'
      | 'selectedPerkIds'
      | 'quickPlayChampionIds'
      | 'isTemporary'
      | 'isRecommendationOverride'
    >
    const pages: Page[] = [
      {
        id: 8,
        name: 'Keep',
        current: true,
        isEditable: true,
        isValid: false,
        selectedPerkIds: [],
        quickPlayChampionIds: [],
        isTemporary: false,
        isRecommendationOverride: false
      }
    ]
    const selection = { cellId: 2, championId: own, puuid: 'self', spell1Id: 4, spell2Id: 14 }
    const state = {
      room: true,
      version: '16.24.1',
      /** What `/system/v1/builds` answers; null: the request fails. */
      build: null as { version: string } | null,
      losePatch: false,
      rejectPatch: false,
      afterCreate: () => {},
      onRead: (_url: string) => {}
    }
    const http = axios.create({
      adapter: async (config) => {
        const url = config.url!,
          method = config.method!
        const response = (data: unknown) => ({
          data: structuredClone(data),
          status: 200,
          statusText: 'OK',
          headers: {},
          config
        })
        if (method === 'get') {
          state.onRead(url)
          if (url === '/lol-patch/v1/game-version') return response(state.version)
          if (url === '/system/v1/builds' && state.build) return response(state.build)
          if (url === '/lol-champ-select/v1/session') return response(s)
          if (url === '/lol-champ-select/v1/session/my-selection') return response(selection)
          if (url === '/lol-perks/v1/pages') return response(pages)
          if (url === '/lol-perks/v1/inventory')
            return response({ canAddCustomPage: state.room, isCustomPageCreationUnlocked: true })
        } else {
          const data = JSON.parse(config.data)
          writes.push({
            method,
            url,
            data,
            noRetry:
              config.headers.get(AKARI_NO_RETRY_HEADER) === '1' &&
              config['axios-retry']?.retries === 0
          })
          if (method === 'post' && url === '/lol-perks/v1/pages') {
            const created = { ...data, id: 9, current: false, isValid: true }
            pages.push(created)
            state.afterCreate()
            return response(created)
          }
          if (method === 'put' && url === '/lol-perks/v1/currentpage') {
            for (const page of pages) page.current = page.id === data
            return response(null)
          }
          if (method === 'put' && url === '/lol-perks/v1/pages/' + data.id) {
            const target = pages.find((p) => p.id === data.id)!
            Object.assign(target, data, { isValid: true })
            return response(target)
          }
          if (method === 'patch' && url === '/lol-champ-select/v1/session/my-selection') {
            if (state.rejectPatch) throw Error('client unavailable after submit')
            if (!state.losePatch) Object.assign(selection, data)
            return response(null)
          }
        }
        throw Error('Unexpected LCU request')
      }
    })
    return {
      state,
      pages,
      selection,
      writes,
      request,
      session: s,
      http,
      cancel,
      run: () => importLoadout(http, request)
    }
  }

  // The real composable with the stand-in client, a recording logger and a recording context:
  // `handedBack()` is what the general auto-config was last told about the two slots.
  type PanelTarget = {
    championId: number
    source: 'manual' | 'automatic'
    probability: number | null
  }
  function mount(
    c: ReturnType<typeof client>,
    options: {
      featured?: SpecialistGame | null
      /** The games on record: the card shows the one against the lane opponent, if there is one. */
      records?: SpecialistGame[]
      priors?: RolePriors | null
      /** The data source has no role statistics: missing ones will not arrive. */
      noStatistics?: true
      history?: Partial<SpecialistHistory>
      /** What the matchup panel shows for this draft: the lane it uses and its target. */
      panel?: () => { lane: string; target: PanelTarget | null }
      /** A caller that passes only what the card shows, not the lane opponent beside it. */
      shownOnly?: true
      /** The client's game-flow session, when a test needs another one than `flow`. */
      flow?: GameflowSession
    } = {}
  ) {
    const log = vi.fn()
    stores.handBack.mockClear()
    stores.instance.mockReturnValue({ httpClient: c.http, info: log })
    const settings = reactive({ autoZed99Runes: true, autoZed99Spells: true })
    stores.settings.mockReturnValue({ frontendSettings: settings })
    const league = reactive({
      gameflow: { session: options.flow ?? flow },
      summoner: { me: { puuid: 'self', summonerLevel: 50 } },
      champSelect: { session: c.session, disabledChampionIds: new Set() },
      gameData: {
        perkstyles: { styles },
        summonerSpells: spells,
        // The names the client knows: what tells the app's own rune pages from the player's.
        champions: { 103: { name: 'Ahri' }, 238: { name: 'Zed' } }
      },
      isConnected: true
    })
    stores.league.mockReturnValue(league)
    const priors = shallowRef<RolePriors | null>(
      options.priors === undefined ? lanePriors : options.priors
    )
    // Null while I hold a champion without a specialist: then there is no card at all.
    const read = () => {
      const plain = specialistDraft('ChampSelect', c.session, flow.gameData.queue)
      const panel = options.panel?.()
      return (
        plain &&
        specialistDraft(
          'ChampSelect',
          c.session,
          flow.gameData.queue,
          panel && { key: plain.key, ...panel, priors: priors.value }
        )
      )
    }
    const onRecord = (id: number | undefined) =>
      options.records?.find((row) => row.opponentId === id) ?? null
    const draft = shallowRef(read())
    const laneOpponent = shallowRef(draft.value && selectOpponent(draft.value, 0, priors.value))
    const laneFeatured = shallowRef(
      options.featured !== undefined
        ? options.featured
        : options.records
          ? onRecord(laneOpponent.value?.id)
          : game
    )
    const opponent = shallowRef(laneOpponent.value)
    const featured = shallowRef(laneFeatured.value)
    let previewing = false
    const history = shallowRef({
      conflicts: [],
      refreshing: false,
      ...options.history
    } as SpecialistHistory)
    const scope = effectScope()
    const { display, reapply } = scope.run(() =>
      useSpecialistImport({
        draft,
        opponent,
        featured,
        ...(options.shownOnly ? {} : { laneOpponent, laneFeatured }),
        priors,
        ...(options.noStatistics ? { statisticsExpected: shallowRef(false) } : {}),
        history
      })
    )!
    type Told = {
      sessionId: string
      gameId: number
      championId: number
      runes: boolean
      spells: boolean
    } | null
    return {
      display,
      reapply,
      scope,
      history,
      settings,
      league,
      priors,
      /**
       * The client pushed the session again, or the panel changed: the draft and the lane opponent
       * are read again. A preview in the card stays on.
       */
      push() {
        draft.value = read()
        laneOpponent.value = draft.value && selectOpponent(draft.value, 0, priors.value)
        if (options.records) laneFeatured.value = onRecord(laneOpponent.value?.id)
        if (previewing) return
        opponent.value = laneOpponent.value
        featured.value = laneFeatured.value
      },
      /** The game the card shows for the lane opponent. */
      show(next: SpecialistGame | null) {
        laneFeatured.value = next
        if (!previewing) featured.value = next
      },
      /** The card previews another enemy. The lane opponent and its game stay what they were. */
      preview(id: number, shown: SpecialistGame | null) {
        previewing = true
        opponent.value = { id, reason: 'preview' }
        featured.value = shown
      },
      /** 跟随对位判断: the preview ends. */
      follow() {
        previewing = false
        opponent.value = laneOpponent.value
        featured.value = laneFeatured.value
      },
      lines: () => log.mock.calls.map((call) => String(call[1])),
      told: () => stores.handBack.mock.calls.map((call) => call[0] as Told),
      handedBack: () => stores.handBack.mock.calls.at(-1)?.[0] as Told
    }
  }
  type Mounted = ReturnType<typeof mount>

  // Fake timers around one champion select; the composable is always stopped afterwards.
  async function during(build: () => Mounted, body: (m: Mounted) => Promise<void>) {
    vi.useFakeTimers()
    let m: Mounted | undefined
    try {
      m = build()
      await body(m)
    } finally {
      m?.scope.stop()
      vi.useRealTimers()
    }
  }
  const pass = (ms = 1500) => vi.advanceTimersByTimeAsync(ms)
  const reported = (runes: boolean, spells: boolean, championId = own) => ({
    sessionId: 'draft',
    gameId: 7,
    championId,
    runes,
    spells
  })
  const perkWrites = (c: ReturnType<typeof client>) =>
    c.writes.filter((w) => w.url.startsWith('/lol-perks/')).length
  const spellWrites = (c: ReturnType<typeof client>) =>
    c.writes.filter((w) => w.url.endsWith('/my-selection')).length

  describe(' import and readback', () => {
    // [lolps] The state of the real client in every champion select but the first of a run:
    // the game-flow session still carries the id of the game before (see ' import eligibility').
    it('imports in the champion select that follows a game, whose id the game-flow session still carries', async () => {
      const c = client()
      const carried = { ...flow, gameData: { ...flow.gameData, gameId: 6 } } as GameflowSession
      await during(
        () => mount(c, { flow: carried }),
        async (m) => {
          await pass()
          expect(m.display.value).toMatchObject({
            report: { runes: 'applied', spells: 'applied' },
            handedBack: {}
          })
          expect(perkWrites(c)).toBeGreaterThan(0)
          expect(spellWrites(c)).toBe(1)
          expect(c.pages.find((page) => page.current)?.name).toBe(pageName)
          expect(m.handedBack()).toEqual(reported(false, false))
          expect(m.lines().at(-1)).toBe(
            `Import: game=7 ${tag} lane=middle opponent=4 runes=applied spells=applied record=${game.startedAt}/middle`
          )
        }
      )
    })

    // [lolps] The second thing a real evening showed (2026-12-29): once the locks were right,
    // every import ended in "patch unknown". The client names the game it runs with build
    // information after the numbers, and the reader took digits and dots only.
    it('reads the patch from the game version as the client writes it', async () => {
      const c = client()
      c.state.version =
        '16.24.8469498+branch.releases-16-24.code.public.content.release.anticheat.vanguard'
      const reads: string[] = []
      c.state.onRead = (url) => reads.push(url)
      await during(
        () => mount(c),
        async (m) => {
          await pass()
          expect(m.display.value).toMatchObject({
            report: { runes: 'applied', spells: 'applied' },
            handedBack: {}
          })
          expect(c.pages.find((page) => page.current)?.name).toBe(pageName)
          // The first source answered: the second is not asked.
          expect(reads).not.toContain('/system/v1/builds')
          expect(m.lines().some((line) => line.startsWith('Import note:'))).toBe(false)
        }
      )
    })

    it('falls back on the client’s own build when the game version cannot be read', async () => {
      for (const version of ['not a version', '', '16.24.8469498+branch.releases-16-23.code']) {
        const c = client()
        c.state.version = version
        c.state.build = { version: '16.24.848.5056' }
        await during(
          () => mount(c),
          async (m) => {
            await pass()
            expect(m.display.value.report).toEqual({ runes: 'applied', spells: 'applied' })
            // The import went through on the second source, and the log keeps what the first
            // one had answered: a game version that could not be read is worth knowing about.
            expect(m.lines().filter((line) => line.startsWith('Import note:'))).toEqual([
              `Import note: game=7 ${tag} lane=middle opponent=4 client patch 16.24 taken from its build: game-version="${version}"`
            ])
          }
        )
      }
      // A body that is not text is not read as a version at all (the number 16.1 for "16.10").
      const parsed = client()
      parsed.state.version = 16.1 as never
      await during(
        () => mount(parsed),
        async (m) => {
          await pass()
          expect(m.display.value.report).toEqual({ runes: 'unknownPatch', spells: 'unknownPatch' })
          expect(parsed.writes).toHaveLength(0)
          expect(m.lines()).toContain(
            `Import note: game=7 ${tag} lane=middle opponent=4 client patch not read: game-version is number, not text; request -> Error`
          )
        }
      )
      // The game version request fails outright.
      const failing = client()
      const answers = failing.http.defaults.adapter as (
        config: InternalAxiosRequestConfig
      ) => Promise<unknown>
      failing.http.defaults.adapter = async (config) => {
        if (config.url === '/lol-patch/v1/game-version')
          throw Object.assign(new Error('gone'), { config, response: { status: 404 } })
        return answers(config) as never
      }
      failing.state.build = { version: '16.24.848.5056' }
      await during(
        () => mount(failing),
        async (m) => {
          await pass()
          expect(m.display.value.report).toEqual({ runes: 'applied', spells: 'applied' })
        }
      )
      // The build is one patch ahead of the recorded game's patch at most, like the game version.
      const ahead = client()
      ahead.state.version = 'not a version'
      ahead.state.build = { version: '16.25.850.1000' }
      await during(
        () => mount(ahead),
        async (m) => {
          await pass()
          expect(m.display.value.report).toEqual({ runes: 'wrongPatch', spells: 'wrongPatch' })
          expect(ahead.writes).toHaveLength(0)
          expect(m.lines()).toContain(
            `Import note: game=7 ${tag} lane=middle opponent=4 recorded on 16.23, the client is on 16.25`
          )
        }
      )
    })

    // [lolps] The third thing in the way of a real import: an account with no room for another
    // rune page, which is what an account looks like after a while of automatic runes.
    it('imports on a full account by taking a page the app made itself, and hands nothing back', async () => {
      const c = client()
      c.state.room = false
      c.pages.push({
        ...c.pages[0],
        id: 21,
        name: `[League Akari] Ahri - ${MID}`,
        current: false,
        isValid: true,
        selectedPerkIds: [8112, 8143, 8138, 8135, 9104, 8014, 5005, 5008, 5001]
      })
      await during(
        () => mount(c),
        async (m) => {
          await pass()
          expect(m.display.value).toMatchObject({
            report: { runes: 'applied', spells: 'applied' },
            handedBack: {}
          })
          expect(c.pages).toHaveLength(2)
          expect(c.pages[1]).toMatchObject({ id: 21, name: pageName, current: true })
          expect(c.pages[0]).toMatchObject({ name: 'Keep', current: false, selectedPerkIds: [] })
          expect(c.writes.some((w) => w.method === 'post')).toBe(false)
          expect(m.handedBack()).toEqual(reported(false, false))
          expect(m.lines().some((line) => line.startsWith('Import note:'))).toBe(false)
        }
      )
      // Only pages the player made: the runes are handed back, with the count in the log.
      const personal = client()
      personal.state.room = false
      await during(
        () => mount(personal),
        async (m) => {
          await pass()
          expect(m.display.value.report).toEqual({ runes: 'noRoom', spells: 'applied' })
          expect(m.display.value.handedBack).toEqual({ runes: 'noRoom' })
          expect(perkWrites(personal)).toBe(0)
          expect(m.lines()).toContain(
            `Import note: game=7 ${tag} lane=middle opponent=4 runes: no room for a page (1 pages, 0 made by the app)`
          )
        }
      )
    })

    it('says in the log what the client answered when no patch could be read, and writes nothing', async () => {
      const c = client()
      c.state.version = '16.24 something new'
      await during(
        () => mount(c),
        async (m) => {
          await pass()
          expect(m.display.value.report).toEqual({
            runes: 'unknownPatch',
            spells: 'unknownPatch'
          })
          expect(c.writes).toHaveLength(0)
          const notes = m.lines().filter((line) => line.startsWith('Import note:'))
          expect(notes).toHaveLength(1)
          expect(notes[0]).toBe(
            `Import note: game=7 ${tag} lane=middle opponent=4 client patch not read: ` +
              'game-version="16.24 something new"; request -> Error'
          )
        }
      )
      // Both sources answer and neither is a version.
      const odd = client()
      odd.state.version = 'x'.repeat(300)
      odd.state.build = { version: 'live' }
      await during(
        () => mount(odd),
        async (m) => {
          await pass()
          const note = m.lines().find((line) => line.startsWith('Import note:'))!
          expect(note).toContain(`game-version="${'x'.repeat(96)}"; builds.version="live"`)
          expect(note.length).toBeLessThan(260)
          expect(odd.writes).toHaveLength(0)
        }
      )
    })

    it('says in the log which request failed, and what the client’s own session said', async () => {
      // The page list cannot be read: the runes fail, the spells go through.
      const c = client()
      const answers = c.http.defaults.adapter as (
        config: InternalAxiosRequestConfig
      ) => Promise<unknown>
      c.http.defaults.adapter = async (config) => {
        if (config.url === '/lol-perks/v1/pages')
          throw Object.assign(new Error('busy'), { config, response: { status: 503 } })
        return answers(config) as never
      }
      await during(
        () => mount(c),
        async (m) => {
          await pass()
          expect(m.display.value.report).toEqual({ runes: 'failed', spells: 'applied' })
          expect(m.lines()).toContain(
            `Import note: game=7 ${tag} lane=middle opponent=4 runes: get /lol-perks/v1/pages -> 503`
          )
        }
      )
      // The client's own session no longer has the opponent locked when it is asked again.
      const moved = client()
      const stored = structuredClone(moved.session)
      const served = moved.http.defaults.adapter as (
        config: InternalAxiosRequestConfig
      ) => Promise<{ data: unknown }>
      moved.http.defaults.adapter = async (config) => {
        const response = await served(config)
        if (config.method === 'get' && config.url === '/lol-champ-select/v1/session') {
          const fresh = structuredClone(stored)
          fresh.actions[0][1].completed = false
          response.data = fresh
        }
        return response as never
      }
      await during(
        () => mount(moved),
        async (m) => {
          await pass()
          expect(m.display.value.report).toEqual({ runes: 'changed', spells: 'changed' })
          expect(moved.writes).toHaveLength(0)
          expect(
            m
              .lines()
              .filter((line) => line.startsWith('Import note:'))
              .every((line) => line.endsWith('the session read from the client says enemyPick'))
          ).toBe(true)
          expect(m.lines().some((line) => line.startsWith('Import note:'))).toBe(true)
        }
      )
    })

    it('says in the log which lock it is waiting for', async () => {
      const c = client()
      // My own pick is still open, then the enemy's, then neither.
      c.session.actions[0][0].completed = false
      await during(
        () => mount(c),
        async (m) => {
          await pass()
          expect(m.display.value.reason).toBe('lock')
          expect(m.lines().at(-1)).toBe(
            `Import: game=7 ${tag} lane=middle opponent=4 blocked=lock:myPick`
          )
          c.session.actions[0][0].completed = true
          c.session.actions[0][1].isInProgress = true
          m.push()
          await pass(250)
          expect(m.lines().at(-1)).toBe(
            `Import: game=7 ${tag} lane=middle opponent=4 blocked=lock:enemyPick`
          )
          expect(c.writes).toHaveLength(0)
          c.session.actions[0][1].isInProgress = false
          m.push()
          await pass()
          expect(m.display.value.report).toEqual({ runes: 'applied', spells: 'applied' })
        }
      )
      // No opponent at all: the enemy of my lane has not locked.
      const early = client()
      early.session.actions[0][1].completed = false
      await during(
        () => mount(early),
        async (m) => {
          await pass(250)
          expect(m.display.value.reason).toBe('lock')
          expect(m.lines().at(-1)).toBe(
            `Import: game=7 ${tag} lane=middle opponent=none blocked=lock:opponent`
          )
        }
      )
      // The client says I hold another champion than the one the card is for.
      const traded = client()
      await during(
        () => {
          const m = mount(traded)
          Object.assign(m.league.champSelect, { currentChampion: PLAIN })
          return m
        },
        async (m) => {
          m.push()
          await pass(250)
          expect(m.display.value.reason).toBe('lock')
          expect(m.lines().at(-1)).toBe(
            `Import: game=7 ${tag} lane=middle opponent=4 blocked=lock:champion`
          )
          expect(traded.writes).toHaveLength(0)
        }
      )
      // Two enemy seats show the opponent's champion: there is no single seat to import for.
      const doubled = client()
      doubled.session.theirTeam[1].championId = 4
      await during(
        () => mount(doubled),
        async (m) => {
          await pass(250)
          expect(m.display.value.reason).toBe('lock')
          expect(m.lines().at(-1)).toBe(
            `Import: game=7 ${tag} lane=middle opponent=4 blocked=lock:target`
          )
          expect(doubled.writes).toHaveLength(0)
        }
      )
    })

    it('does not combine a newer public game with a previous import or override a change on refresh', async () => {
      vi.useFakeTimers()
      const scope = effectScope()
      try {
        const c = client()
        const settings = reactive({ autoZed99Runes: true, autoZed99Spells: false })
        stores.instance.mockReturnValue({ httpClient: c.http, info: vi.fn() })
        stores.settings.mockReturnValue({ frontendSettings: settings })
        stores.league.mockReturnValue({
          gameflow: { session: flow },
          summoner: { me: { puuid: 'self', summonerLevel: 50 } },
          champSelect: { session: c.session, disabledChampionIds: new Set() },
          gameData: { perkstyles: { styles }, summonerSpells: spells },
          isConnected: true
        })
        const draft = specialistDraft('ChampSelect', c.session, flow.gameData.queue)!
        const activeDraft = shallowRef<typeof draft | null>(draft)
        const featured = shallowRef(game)
        const history = shallowRef({ conflicts: [game.startedAt] } as SpecialistHistory)
        const { display, reapply } = scope.run(() =>
          useSpecialistImport({
            draft: activeDraft,
            opponent: shallowRef(selectOpponent(draft, 0, null)),
            history,
            priors: shallowRef(null),
            featured
          })
        )!
        const flush = () => vi.advanceTimersByTimeAsync(250)
        await flush()
        expect(display.value.reason).toBe('conflict')
        expect(c.writes).toHaveLength(0)
        history.value = { ...history.value, conflicts: [] }
        await flush()
        expect(display.value.report).toEqual({ runes: 'applied' })
        const originalCount = c.writes.length
        featured.value = {
          ...game,
          startedAt: game.startedAt + 1800,
          spells: [12, 4],
          runes: { ...game.runes!, secondary: [9104, 8017] }
        }
        settings.autoZed99Spells = true
        await flush()
        expect(c.writes).toHaveLength(originalCount)
        expect(display.value).toMatchObject({
          report: { spells: 'newer', runes: 'newer' },
          retry: true
        })
        reapply()
        await flush()
        expect(display.value.report).toEqual({ runes: 'applied', spells: 'applied' })
        expect(c.selection).toMatchObject({ spell1Id: 12, spell2Id: 4 })
        expect(c.pages[1].selectedPerkIds.slice(4, 6)).toEqual([9104, 8017])
        c.selection.spell1Id = 14
        featured.value = { ...featured.value }
        history.value = { ...history.value, refreshing: true }
        c.session.gameId = 0
        activeDraft.value = specialistDraft('ChampSelect', c.session, flow.gameData.queue)!
        await flush()
        c.session.gameId = 7
        activeDraft.value = draft
        await flush()
        expect(c.selection.spell1Id).toBe(14)
        expect(c.writes).toHaveLength(originalCount + 2)
        c.session.id = 'different'
        activeDraft.value = specialistDraft('ChampSelect', c.session, flow.gameData.queue)!
        await flush()
        expect(c.selection.spell1Id).toBe(12)
        expect(c.writes).toHaveLength(originalCount + 3)
      } finally {
        scope.stop()
        vi.useRealTimers()
      }
    })
    it('imports a mid game for a top laner, and neither runes nor spells across the jungle', async () => {
      const c = client(laneDraft('top', clientLanes))
      c.request.flash = 'recorded'
      // A jungle game for a lane seat: the page and the pair were built for another job.
      c.request.game = { ...game, opponentId: 86, lane: 'jungle', spells: [11, 4] }
      expect(await c.run()).toMatchObject({
        runes: { outcome: 'otherLane' },
        spells: { outcome: 'otherLane' }
      })
      expect(c.writes).toHaveLength(0)
      expect(c.pages).toHaveLength(1)
      c.request.game = { ...game, opponentId: 86 }
      expect(await c.run()).toMatchObject({
        runes: { outcome: 'applied' },
        spells: { outcome: 'applied' }
      })
      expect(c.pages[1]).toMatchObject({ current: true, name: pageName })
      expect(c.selection).toMatchObject({ spell1Id: 1, spell2Id: 12 })

      // A lane game for a jungle seat is refused the same way; his own jungle game is not.
      const jungle = client(laneDraft('jungle', clientLanes))
      jungle.request.flash = 'recorded'
      jungle.request.game = { ...game, opponentId: 64 }
      expect(await jungle.run()).toMatchObject({
        runes: { outcome: 'otherLane' },
        spells: { outcome: 'otherLane' }
      })
      expect(jungle.writes).toHaveLength(0)
      jungle.request.game = { ...game, opponentId: 64, lane: 'jungle', spells: [11, 4] }
      expect(await jungle.run()).toMatchObject({
        runes: { outcome: 'applied' },
        spells: { outcome: 'applied' }
      })
      expect(jungle.selection).toMatchObject({ spell1Id: 11, spell2Id: 4 })
    })

    it('logs each change of the decision once, with numbers and the label of the public account only', async () => {
      const c = client(laneDraft('top', clientLanes))
      await during(
        () => mount(c, { featured: { ...game, opponentId: 86 } }),
        async (m) => {
          await pass(250)
          expect(m.display.value.report).toEqual({ runes: 'applied', spells: 'applied' })
          // One line per state the two slots went through, none of them twice.
          const lines = m.lines()
          expect(lines[0]).toBe(
            `Import: game=7 ${tag} lane=top opponent=86 runes=pending spells=pending record=1797081843/middle`
          )
          expect(lines.at(-1)).toBe(
            `Import: game=7 ${tag} lane=top opponent=86 runes=applied spells=applied record=1797081843/middle`
          )
          expect(new Set(lines).size).toBe(lines.length)
          // Session pushes that change nothing add no line, and no line names the player.
          m.push()
          await pass(5000)
          expect(m.lines()).toEqual(lines)
          expect(m.lines().join()).not.toContain('self')
        }
      )
    })
  })

  // [lolps] A slot is Zed99's only while Zed99 can still deliver it. `handedBack()` is what the
  // general auto-config is told; the stand-in client records what Zed99 itself wrote.
  describe(' hands a slot back to the general auto-config', () => {
    const topGame: SpecialistGame = { ...game, opponentId: 86 }

    it('names the reason from settled facts only', () => {
      const facts = {
        assumedLane: false,
        ready: true,
        opponent: true,
        reliable: true,
        record: true,
        conflict: false,
        refreshing: false,
        enemiesLocked: false,
        finalization: false,
        writable: true,
        awaitingStatistics: false,
        previewing: false,
        outcome: null
      }
      // Deliverable, in flight, written, kept by hand: Zed99 holds the slot.
      for (const outcome of [null, 'pending', 'applied', 'same', 'edited', 'unconfirmed'])
        expect(handBack({ ...facts, outcome: outcome as ImportOutcome | null })).toBeNull()
      expect(handBack({ ...facts, outcome: 'personal' })).toBeNull()
      expect(handBack({ ...facts, assumedLane: true })).toBe('lane')
      // A guess can still firm up until the enemy picks are in.
      expect(handBack({ ...facts, reliable: false })).toBeNull()
      expect(handBack({ ...facts, opponent: false })).toBeNull()
      expect(handBack({ ...facts, reliable: false, enemiesLocked: true })).toBe('prediction')
      expect(handBack({ ...facts, opponent: false, finalization: true })).toBe('prediction')
      expect(handBack({ ...facts, reliable: false, record: false })).toBeNull()
      // The role statistics have not arrived: the guess may be firm in a moment. Only the end
      // of the picks stops the waiting.
      const waiting = { ...facts, opponent: false, enemiesLocked: true, awaitingStatistics: true }
      expect(handBack(waiting)).toBeNull()
      expect(handBack({ ...waiting, finalization: true })).toBe('prediction')
      // A slot not yet written, next to one that holds an older game: the newer game is not
      // imported by itself, so nobody would write it.
      expect(handBack({ ...facts, outcome: 'newer' })).toBe('newer')
      // A preview pauses the import. Left on at the end of the picks, it has cost the slot.
      expect(handBack({ ...facts, previewing: true })).toBeNull()
      expect(handBack({ ...facts, previewing: true, finalization: true })).toBe('preview')
      expect(handBack({ ...facts, previewing: true, finalization: true, record: false })).toBe(
        'noSample'
      )
      // No game, or a disputed one, for an opponent that is certain.
      expect(handBack({ ...facts, record: false })).toBe('noSample')
      expect(handBack({ ...facts, conflict: true })).toBe('conflict')
      expect(handBack({ ...facts, record: false, refreshing: true })).toBeNull()
      expect(handBack({ ...facts, record: false, refreshing: true, finalization: true })).toBe(
        'noSample'
      )
      // Older pages of an on-demand history are still on their way: the game may be on one of
      // them. Only a missing game is waited for: older pages settle nothing about a disputed one.
      expect(handBack({ ...facts, record: false, filling: true })).toBeNull()
      expect(handBack({ ...facts, record: false, filling: true, finalization: true })).toBe(
        'noSample'
      )
      expect(handBack({ ...facts, conflict: true, filling: true })).toBe('conflict')
      expect(handBack({ ...facts, filling: true })).toBeNull()
      // Results after which Zed99 does not try again by itself.
      for (const outcome of [
        'wrongPatch',
        'unknownPatch',
        'invalid',
        'otherLane',
        'noRoom',
        'pageConflict',
        'failed'
      ] as const)
        expect(handBack({ ...facts, outcome })).toBe(outcome)
      // Still waiting for a lock, the client or local data: only the end of the picks decides.
      expect(handBack({ ...facts, writable: false })).toBeNull()
      expect(handBack({ ...facts, writable: false, finalization: true })).toBe('unavailable')
      expect(handBack({ ...facts, ready: false })).toBeNull()
      expect(handBack({ ...facts, ready: false, finalization: true })).toBe('unavailable')
      expect(handBack({ ...facts, outcome: 'resources' })).toBeNull()
      expect(handBack({ ...facts, outcome: 'changed', finalization: true })).toBe('unavailable')
    })

    it('says in the status line that a slot was handed back, and nothing else for that slot', () => {
      const t = (key: string, values?: Record<string, string>) =>
        key.replace('opgg.specialist.auto.', '') +
        (values ? `(${values.name}: ${values.status})` : '')
      const shown = (state: Partial<ImportDisplay>): ImportDisplay => ({
        report: {},
        handedBack: {},
        enabled: ['runes', 'spells'],
        retry: false,
        ...state
      })
      // Still Zed99's: the usual wording.
      expect(statusText(shown({ reason: 'prediction' }), t)).toBe('prediction')
      const given = shown({
        reason: 'noSample',
        handedBack: { runes: 'noSample', spells: 'noSample' }
      })
      expect(statusText(given, t)).toBe('handBack.noSample')
      expect(statusTone(given)).toBe('muted')
      // One slot written and one handed back: each says its own.
      const mixed = shown({
        report: { runes: 'applied', spells: 'invalid' },
        handedBack: { spells: 'invalid' }
      })
      expect(statusText(mixed, t)).toBe(
        'result(runes: applied) · result(shortSpells: handBack.invalid)'
      )
      expect(statusTone(mixed)).toBe('muted')
      const done = shown({ report: { runes: 'applied', spells: 'same' } })
      expect(statusText(done, t)).toBe('applied')
      expect(statusTone(done)).toBe('accent')
      // A problem that is still Zed99's is a warning; once handed back it is only a state.
      const patch = { runes: 'wrongPatch', spells: 'wrongPatch' } as const
      expect(statusTone(shown({ report: patch }))).toBe('caution')
      expect(statusTone(shown({ report: patch, handedBack: patch }))).toBe('muted')
      // With no switch on, a disputed game is still pointed out.
      const disputed = shown({ enabled: [], reason: 'conflict' })
      expect(statusText(disputed, t)).toBe('conflict')
      expect(statusTone(disputed)).toBe('caution')
      // A preview left on to the end of the picks: the slots it cost say so, a written one does not.
      const previewed = shown({
        reason: 'preview',
        handedBack: { runes: 'preview', spells: 'preview' }
      })
      expect(statusText(previewed, t)).toBe('handBack.preview')
      expect(statusTone(previewed)).toBe('muted')
      expect(statusText(shown({ reason: 'preview', handedBack: { spells: 'preview' } }), t)).toBe(
        'result(runes: preview) · result(shortSpells: handBack.preview)'
      )
      // A newer game next to a written slot: that slot keeps what it has, the other is handed back.
      const stale = shown({
        report: { runes: 'newer', spells: 'newer' },
        handedBack: { spells: 'newer' },
        retry: true
      })
      expect(statusText(stale, t)).toBe(
        'result(runes: newer) · result(shortSpells: handBack.newer)'
      )
      expect(statusTone(stale)).toBe('caution')
    })

    it('has a phrase in both languages for everything the status line can say', async () => {
      // Every member of the three unions has to be listed here, or this file does not compile.
      const reasons: Record<HandBack, true> = {
        lane: true,
        noSample: true,
        conflict: true,
        prediction: true,
        preview: true,
        unavailable: true,
        wrongPatch: true,
        unknownPatch: true,
        invalid: true,
        otherLane: true,
        noRoom: true,
        pageConflict: true,
        failed: true,
        newer: true
      }
      const outcomes: Record<ImportOutcome, true> = {
        applied: true,
        same: true,
        personal: true,
        edited: true,
        invalid: true,
        noRoom: true,
        pageConflict: true,
        unconfirmed: true,
        failed: true,
        wrongPatch: true,
        unknownPatch: true,
        changed: true,
        pending: true,
        resources: true,
        newer: true,
        conflict: true,
        otherLane: true
      }
      const blocks: Record<NonNullable<ImportDisplay['reason']>, true> = {
        preview: true,
        prediction: true,
        lock: true,
        client: true,
        noSample: true,
        conflict: true,
        lane: true
      }
      const phrases = i18next.createInstance()
      await phrases.init({
        resources: Object.fromEntries(
          ['zh-CN', 'en'].map((language) => [
            language,
            {
              translation: YAML.parse(
                fs.readFileSync(`src/shared/i18n/${language}/renderer/opgg.yaml`, 'utf8')
              )
            }
          ])
        ),
        interpolation: { escapeValue: false }
      })
      const names = <T extends string>(list: Record<T, true>) => Object.keys(list) as T[]
      for (const [lng, handedBack] of [
        ['zh-CN', '交回通用推荐'],
        ['en', 'handed back to auto-apply']
      ]) {
        const say = (state: Partial<ImportDisplay>) =>
          statusText(
            { report: {}, handedBack: {}, enabled: ['runes', 'spells'], retry: false, ...state },
            (key, values) => phrases.t(key, { page: pageName, ...values, lng })
          )
        // A missing phrase comes back as its own key.
        expect(phrases.t('opgg.specialist.auto.handBack.nothing', { lng })).toContain('opgg.')
        const said = (text: string) => {
          expect(text).not.toBe('')
          expect(text).not.toContain('opgg.')
          // No phrase names one specialist: the same line serves every champion.
          expect(text).not.toContain('Zed99')
        }
        // The one phrase that names the shared rune page names it as it is.
        expect(say({ report: { runes: 'noRoom' } })).toContain(pageName)
        for (const reason of names(reasons)) {
          const text = say({ handedBack: { runes: reason, spells: reason } })
          said(text)
          expect(text).toContain(handedBack)
        }
        for (const outcome of names(outcomes)) said(say({ report: { runes: outcome } }))
        for (const block of names(blocks)) said(say({ reason: block }))
        // One phrase per slot, each under its own name; and the full-page wording with a choice.
        said(say({ report: { runes: 'applied', spells: 'failed' } }))
        said(
          say({
            report: { runes: 'noRoom', spells: 'applied' },
            choices: [{ id: 1, name: 'Page' } as PageChoice]
          })
        )
      }
    })

    it('lets a choice made by hand in the matchup panel undo only the hand-back it answers', () => {
      const lane = { lane: true, opponent: false }
      const opponent = { lane: false, opponent: true }
      // An unknown lane is settled by choosing the lane, not by naming an opponent.
      expect(revokedByHand('lane', lane)).toBe(true)
      expect(revokedByHand('lane', opponent)).toBe(false)
      // An unsure opponent by naming it, or by another lane whose opponent may be certain.
      expect(revokedByHand('prediction', opponent)).toBe(true)
      expect(revokedByHand('prediction', lane)).toBe(true)
      expect(revokedByHand('prediction', { lane: false, opponent: false })).toBe(false)
      // Everything else stays with the general auto-config until 重新导入.
      for (const reason of [
        'noSample',
        'conflict',
        'preview',
        'unavailable',
        'wrongPatch',
        'unknownPatch',
        'invalid',
        'otherLane',
        'noRoom',
        'pageConflict',
        'failed',
        'newer'
      ] as const)
        expect(revokedByHand(reason, { lane: true, opponent: true })).toBe(false)
    })

    it('expects role statistics only from a data source that has them', () => {
      expect(suppliesRoleStatistics('opgg')).toBe(true)
      expect(suppliesRoleStatistics('lolps')).toBe(true)
      // Not known yet while the source is being read.
      expect(suppliesRoleStatistics(null)).toBe(true)
      expect(suppliesRoleStatistics('qq101')).toBe(false)
    })

    it('gives both slots back at once when the lane is only assumed, and says so', async () => {
      const c = client(laneDraft('', clientLanes))
      await during(
        () => mount(c),
        async (m) => {
          await pass(250)
          expect(m.display.value).toMatchObject({ reason: 'lane', retry: false })
          expect(m.display.value.handedBack).toEqual({})
          expect(m.handedBack()).toEqual(reported(false, false))
          await pass()
          expect(m.display.value.handedBack).toEqual({ runes: 'lane', spells: 'lane' })
          expect(m.handedBack()).toEqual(reported(true, true))
          expect(c.writes).toHaveLength(0)
          expect(m.lines()).toEqual([
            `Import: game=7 ${tag} lane=middle(assumed) opponent=4 blocked=lane`,
            `Import: game=7 ${tag} lane=middle(assumed) opponent=4 blocked=lane handed back=runes:lane,spells:lane`
          ])
        }
      )
    })

    type Setup = (c: ReturnType<typeof client>) => Parameters<typeof mount>[1]
    const cases: [string, Setup, Record<string, string>, { perks: number; spells: number }][] = [
      ['no game against the opponent', () => ({ featured: null }), both('noSample'), none()],
      [
        'the two sources disagree about the game',
        () => ({ featured: topGame, history: { conflicts: [topGame.startedAt] } }),
        both('conflict'),
        none()
      ],
      [
        'the game is from a patch that may not be used',
        (c) => ((c.state.version = '16.26.1'), { featured: topGame }),
        both('wrongPatch'),
        none()
      ],
      [
        'the patch cannot be read',
        (c) => ((c.state.version = 'unknown'), { featured: topGame }),
        both('unknownPatch'),
        none()
      ],
      [
        'the page does not fit the current rune data',
        () => ({
          featured: { ...topGame, runes: { ...game.runes!, secondary: [9104, 9105] } }
        }),
        { runes: 'invalid' },
        { perks: 0, spells: 1 }
      ],
      [
        'the game was played across the jungle boundary',
        () => ({ featured: { ...topGame, lane: 'jungle', spells: [11, 4] } }),
        both('otherLane'),
        none()
      ],
      [
        'the spells are not allowed in my position',
        () => ({ featured: { ...topGame, spells: [11, 4] } }),
        { spells: 'invalid' },
        { perks: 2, spells: 0 }
      ],
      [
        'no rune page is free',
        (c) => ((c.state.room = false), { featured: topGame }),
        { runes: 'noRoom' },
        { perks: 0, spells: 1 }
      ],
      [
        'the dedicated page is taken',
        (c) => (
          (c.pages[0].name = pageName),
          (c.pages[0].quickPlayChampionIds = [103]),
          { featured: topGame }
        ),
        { runes: 'pageConflict' },
        { perks: 0, spells: 1 }
      ],
      [
        'the rune pages cannot be read',
        (c) => (
          (c.state.onRead = (url) => {
            if (url.endsWith('/pages')) throw Error('client busy')
          }),
          { featured: topGame }
        ),
        { runes: 'failed' },
        { perks: 0, spells: 1 }
      ]
    ]
    function both(reason: string) {
      return { runes: reason, spells: reason }
    }
    function none() {
      return { perks: 0, spells: 0 }
    }

    it.each(cases)('when %s', async (_reason, setup, handedBack, wrote) => {
      const c = client(laneDraft('top', clientLanes))
      await during(
        () => mount(c, setup(c)),
        async (m) => {
          await pass()
          expect(m.display.value.handedBack).toEqual(handedBack)
          expect(m.handedBack()).toEqual(reported('runes' in handedBack, 'spells' in handedBack))
          // Zed99 itself writes only the slot it kept.
          expect({ perks: perkWrites(c), spells: spellWrites(c) }).toEqual(wrote)
          expect(m.lines().at(-1)).toContain(
            'handed back=' +
              Object.entries(handedBack)
                .map(([slot, reason]) => `${slot}:${reason}`)
                .join(',')
          )
          // Nothing changes, nothing more is written or reported.
          const told = m.told().length
          m.push()
          await pass(5000)
          expect({ perks: perkWrites(c), spells: spellWrites(c) }).toEqual(wrote)
          expect(m.told()).toHaveLength(told)
        }
      )
    })

    it('offers the page choice after handing the runes back, and takes the slot again when used', async () => {
      const c = client(laneDraft('top', clientLanes))
      c.state.room = false
      await during(
        () => mount(c, { featured: topGame }),
        async (m) => {
          await pass()
          expect(m.display.value.handedBack).toEqual({ runes: 'noRoom' })
          const [choice] = m.display.value.choices!
          expect(choice).toMatchObject({ id: 8, name: 'Keep' })
          m.reapply(choice)
          // A generic job that is still waiting on the client must see the click before
          // Zed99's queued job can start, even when its next request is delayed.
          expect(m.handedBack()).toEqual(reported(false, false))
          expect(m.display.value.retry).toBe(false)
          await pass()
          expect(m.display.value.report.runes).toBe('applied')
          expect(m.display.value.handedBack).toEqual({})
          expect(m.handedBack()).toEqual(reported(false, false))
          expect(c.pages[0].name).toBe(pageName)
        }
      )
    })

    it('hands a reclaimed slot back again if the explicit retry also fails before submission', async () => {
      const c = client()
      c.state.version = 'unknown'
      await during(
        () => mount(c),
        async (m) => {
          await pass()
          expect(m.display.value.handedBack).toEqual(both('unknownPatch'))
          c.state.version = '16.26'
          m.reapply()
          expect(m.handedBack()).toEqual(reported(false, false))
          await pass(300)
          expect(m.display.value.handedBack).toEqual({})
          await pass()
          expect(m.display.value.handedBack).toEqual(both('wrongPatch'))
          expect(c.writes).toHaveLength(0)
        }
      )
    })

    it('waits for a history that is still being read before giving up on a missing game', async () => {
      const c = client(laneDraft('top', clientLanes))
      await during(
        () => mount(c, { featured: null, history: { refreshing: true } }),
        async (m) => {
          await pass(5000)
          expect(m.display.value.reason).toBe('noSample')
          expect(m.display.value.handedBack).toEqual({})
          // The refresh brings the game: Zed99 imports it and nothing was handed back.
          m.history.value = { ...m.history.value, refreshing: false }
          m.show(topGame)
          await pass()
          expect(m.display.value.report).toEqual({ runes: 'applied', spells: 'applied' })
          expect(m.told().every((state) => !state?.runes && !state?.spells)).toBe(true)
        }
      )
      const late = client(laneDraft('top', clientLanes))
      late.session.timer.phase = 'FINALIZATION'
      await during(
        () => mount(late, { featured: null, history: { refreshing: true } }),
        async (m) => {
          // The picks are over: waiting any longer would leave the player without runes.
          await pass()
          expect(m.display.value.handedBack).toEqual(both('noSample'))
        }
      )
    })

    it('waits for a record that is still being filled in, and imports the game when an older page brings it', async () => {
      const c = client(laneDraft('top', clientLanes))
      await during(
        // An on-demand history between two of its pages: nothing is being read at this moment.
        () => mount(c, { featured: null, history: { filling: true } }),
        async (m) => {
          await pass(5000)
          // Not handed back, and no word yet that there is no such game.
          expect(m.display.value).toMatchObject({ handedBack: {}, report: {}, retry: false })
          expect(m.display.value.reason).toBeUndefined()
          expect(statusText(m.display.value, (key) => key)).toBe('')
          expect(m.told().every((state) => !state?.runes && !state?.spells)).toBe(true)
          expect(c.writes).toHaveLength(0)
          // The third page brings the game: it is imported, and nobody pressed 重新导入.
          m.show(topGame)
          await pass()
          expect(m.display.value.report).toEqual({ runes: 'applied', spells: 'applied' })
          expect(m.told().every((state) => !state?.runes && !state?.spells)).toBe(true)
          // The filling ends afterwards: nothing changes.
          m.history.value = { ...m.history.value, filling: undefined }
          await pass()
          expect(m.display.value.report).toEqual({ runes: 'applied', spells: 'applied' })
          expect(m.display.value.handedBack).toEqual({})
        }
      )
    })

    it('says that there is no record, and hands back, only when the filling has stopped or the picks are over', async () => {
      // The filling stops without the game.
      const c = client(laneDraft('top', clientLanes))
      await during(
        () => mount(c, { featured: null, history: { filling: true } }),
        async (m) => {
          await pass(5000)
          expect(m.display.value.handedBack).toEqual({})
          m.history.value = { ...m.history.value, filling: undefined }
          await pass(300)
          expect(m.display.value.reason).toBe('noSample')
          expect(m.display.value.handedBack).toEqual({})
          await pass()
          expect(m.display.value.handedBack).toEqual(both('noSample'))
          expect(c.writes).toHaveLength(0)
        }
      )
      // The picks end while it is still filling: waiting any longer would leave the player
      // without runes.
      const late = client(laneDraft('top', clientLanes))
      await during(
        () => mount(late, { featured: null, history: { filling: true } }),
        async (m) => {
          await pass(5000)
          expect(m.display.value.handedBack).toEqual({})
          late.session.timer.phase = 'FINALIZATION'
          m.push()
          await pass()
          expect(m.display.value.reason).toBe('noSample')
          expect(m.display.value.handedBack).toEqual(both('noSample'))
          expect(late.writes).toHaveLength(0)
        }
      )
    })

    // Whether the card's window is in view plays no part: the import has no such input.
    it('gives up at the end of the picks when it still cannot write, for example while neither source can be read', async () => {
      const c = client(laneDraft('top', clientLanes))
      await during(
        () => mount(c, { featured: topGame, history: { unavailable: true } }),
        async (m) => {
          await pass(5000)
          expect(m.handedBack()).toEqual(reported(false, false))
          c.session.timer.phase = 'FINALIZATION'
          m.push()
          await pass()
          expect(m.handedBack()).toEqual(reported(true, true))
          expect(c.writes).toHaveLength(0)
          expect(m.lines().at(-1)).toContain('handed back=runes:unavailable,spells:unavailable')
        }
      )
      // A record that cannot be read says nothing about which games it holds: that no game
      // against the opponent is in view is not "he never met it". The slots wait for the end.
      const unread = client(laneDraft('top', clientLanes))
      await during(
        () => mount(unread, { featured: null, history: { unavailable: true } }),
        async (m) => {
          await pass(5000)
          expect(m.display.value.handedBack).toEqual({})
          unread.session.timer.phase = 'FINALIZATION'
          m.push()
          await pass()
          expect(m.display.value.handedBack).toEqual(both('unavailable'))
          expect(unread.writes).toHaveLength(0)
        }
      )
      // Nor does a record that has not arrived at all. An account that is read on demand takes
      // seconds, and behind a window that is put away nobody is there to see it load: the slots
      // wait for the record, and for the end of the picks if it never comes.
      const loading = client(laneDraft('top', clientLanes))
      await during(
        () => {
          const m = mount(loading, { featured: null })
          m.history.value = null as unknown as SpecialistHistory
          return m
        },
        async (m) => {
          await pass(5000)
          expect(m.display.value.handedBack).toEqual({})
          expect(m.handedBack()).toEqual(reported(false, false))
          // The record arrives with a game against the lane opponent: imported after all.
          m.history.value = { conflicts: [], refreshing: false } as unknown as SpecialistHistory
          m.show(topGame)
          await pass()
          expect(m.display.value.report).toEqual({ runes: 'applied', spells: 'applied' })
          expect(m.display.value.handedBack).toEqual({})
        }
      )
      const never = client(laneDraft('top', clientLanes))
      await during(
        () => {
          const m = mount(never, { featured: null })
          m.history.value = null as unknown as SpecialistHistory
          return m
        },
        async (m) => {
          await pass(5000)
          never.session.timer.phase = 'FINALIZATION'
          m.push()
          await pass()
          expect(m.display.value.handedBack).toEqual(both('unavailable'))
          expect(never.writes).toHaveLength(0)
        }
      )
    })

    it('decides for the lane opponent while the card previews another enemy', async () => {
      // Nothing against the lane opponent: browsing another matchup does not keep the slots.
      const c = client(laneDraft('top', clientLanes))
      await during(
        () => mount(c, { featured: null }),
        async (m) => {
          m.preview(4, game)
          await pass()
          expect(m.display.value).toMatchObject({ reason: 'preview', handedBack: both('noSample') })
          expect(c.writes).toHaveLength(0)
        }
      )
      // A game against the lane opponent: the preview only pauses the import.
      const paused = client(laneDraft('top', clientLanes))
      await during(
        () => mount(paused, { featured: topGame }),
        async (m) => {
          m.preview(4, game)
          await pass(5000)
          expect(m.display.value.reason).toBe('preview')
          expect(m.display.value.handedBack).toEqual({})
          expect(paused.writes).toHaveLength(0)
          m.follow()
          await pass()
          expect(m.display.value.report).toEqual({ runes: 'applied', spells: 'applied' })
        }
      )
    })

    it('gives the slots back at the end of the picks when a preview is still on, and never imports for it', async () => {
      const c = client(laneDraft('top', clientLanes))
      await during(
        () => mount(c, { featured: topGame }),
        async (m) => {
          m.preview(4, game)
          await pass(5000)
          expect(m.display.value.handedBack).toEqual({})
          // The picks end with the preview still on: nobody else would write these slots.
          c.session.timer.phase = 'FINALIZATION'
          m.push()
          await pass()
          expect(m.display.value.reason).toBe('preview')
          expect(m.display.value.handedBack).toEqual(both('preview'))
          expect(m.handedBack()).toEqual(reported(true, true))
          expect(c.writes).toHaveLength(0)
          expect(m.lines().at(-1)).toContain('handed back=runes:preview,spells:preview')
          // Ending the preview afterwards imports nothing by itself. 重新导入 still does.
          m.follow()
          await pass(5000)
          expect(c.writes).toHaveLength(0)
          expect(m.display.value.retry).toBe(true)
          m.reapply()
          await pass()
          expect(m.display.value.report).toEqual({ runes: 'applied', spells: 'applied' })
          expect(m.handedBack()).toEqual(reported(false, false))
        }
      )
      // Ended in time, the preview has cost nothing.
      const brief = client(laneDraft('top', clientLanes))
      brief.session.timer.phase = 'FINALIZATION'
      await during(
        () => mount(brief, { featured: topGame }),
        async (m) => {
          m.preview(4, game)
          await pass(300)
          m.follow()
          await pass()
          expect(m.display.value.report).toEqual({ runes: 'applied', spells: 'applied' })
          expect(m.told().every((state) => !state?.runes && !state?.spells)).toBe(true)
        }
      )
      // A caller that does not say who the lane opponent is still gives the slots back at the end.
      const bare = client(laneDraft('top', clientLanes))
      await during(
        () => mount(bare, { featured: topGame, shownOnly: true }),
        async (m) => {
          m.preview(4, game)
          await pass(5000)
          expect(m.display.value.handedBack).toEqual({})
          bare.session.timer.phase = 'FINALIZATION'
          m.push()
          await pass()
          expect(m.display.value.handedBack).toEqual(both('preview'))
          expect(bare.writes).toHaveLength(0)
        }
      )
    })

    // A newer game is never imported by itself next to a slot that holds an older one. The slot
    // that was not written yet must not be left with nobody.
    const newer: SpecialistGame = {
      ...topGame,
      startedAt: topGame.startedAt + 1800,
      spells: [12, 4],
      runes: { ...game.runes!, secondary: [9104, 8017] }
    }
    const routes: [
      string,
      'runes' | 'spells',
      (m: Mounted, c: ReturnType<typeof client>) => Promise<void>
    ][] = [
      [
        'the second switch is turned on after a newer game arrived',
        'spells',
        async (m) => {
          m.settings.autoZed99Spells = false
          await pass()
          expect(m.display.value.report).toEqual({ runes: 'applied' })
          m.show(newer)
          await pass()
          m.settings.autoZed99Spells = true
        }
      ],
      [
        'the spells waited for local data while the game changed',
        'spells',
        async (m) => {
          m.league.summoner.me = { puuid: 'self', summonerLevel: 0 }
          await pass()
          expect(m.display.value.report).toEqual({ runes: 'applied', spells: 'resources' })
          m.show(newer)
          await pass()
          m.league.summoner.me = { puuid: 'self', summonerLevel: 50 }
        }
      ],
      [
        'the spells failed and the game changed before that could count',
        'spells',
        async (m, c) => {
          c.state.onRead = (url) => {
            if (url.endsWith('/my-selection')) throw Error('client busy')
          }
          await pass(300)
          expect(m.display.value.report).toEqual({ runes: 'applied', spells: 'failed' })
          m.show(newer)
          c.state.onRead = () => {}
        }
      ],
      [
        'the runes waited for local data while the game changed',
        'runes',
        async (m) => {
          m.league.gameData.perkstyles = { styles: {} }
          await pass()
          expect(m.display.value.report).toEqual({ runes: 'resources', spells: 'applied' })
          m.show(newer)
          await pass()
          m.league.gameData.perkstyles = { styles }
        }
      ]
    ]
    it.each(routes)(
      'hands back a slot that a newer game keeps from being imported: %s',
      async (_route, slot, reach) => {
        const c = client(laneDraft('top', clientLanes))
        await during(
          () => mount(c, { featured: topGame }),
          async (m) => {
            await reach(m, c)
            await pass(5000)
            const written = { perks: perkWrites(c), spells: spellWrites(c) }
            expect(m.display.value.report).toEqual({ runes: 'newer', spells: 'newer' })
            expect(m.display.value.handedBack).toEqual({ [slot]: 'newer' })
            expect(m.handedBack()).toEqual(reported(slot === 'runes', slot === 'spells'))
            expect(written[slot === 'runes' ? 'perks' : 'spells']).toBe(0)
            expect(m.lines().at(-1)).toContain(`handed back=${slot}:newer`)
            // The slot Zed99 wrote stays as it is, and 重新导入 moves both to the newer game.
            c.session.timer.phase = 'FINALIZATION'
            m.push()
            await pass(5000)
            expect({ perks: perkWrites(c), spells: spellWrites(c) }).toEqual(written)
            m.reapply()
            await pass()
            expect(m.display.value.report).toEqual({ runes: 'applied', spells: 'applied' })
            expect(m.display.value.handedBack).toEqual({})
            expect(m.handedBack()).toEqual(reported(false, false))
            expect(c.selection).toMatchObject({ spell1Id: 12, spell2Id: 4 })
          }
        )
      }
    )

    it('waits for the role statistics before giving up on a prediction, until the picks end', async () => {
      // Five enemies are locked and the client names no lanes: everything hangs on the statistics.
      const c = client(laneDraft('top'))
      await during(
        () => mount(c, { featured: topGame, priors: null }),
        async (m) => {
          await pass(5000)
          expect(m.display.value.handedBack).toEqual({})
          expect(m.handedBack()).toEqual(reported(false, false))
          m.priors.value = lanePriors
          m.push()
          await pass()
          expect(m.display.value.report).toEqual({ runes: 'applied', spells: 'applied' })
          expect(m.told().every((state) => !state?.runes && !state?.spells)).toBe(true)
        }
      )
      // They never arrive: the end of the picks stops the waiting.
      const late = client(laneDraft('top'))
      await during(
        () => mount(late, { featured: topGame, priors: null }),
        async (m) => {
          await pass(5000)
          late.session.timer.phase = 'FINALIZATION'
          m.push()
          await pass()
          expect(m.display.value.handedBack).toEqual(both('prediction'))
          expect(late.writes).toHaveLength(0)
        }
      )
      // Statistics that have arrived and do not know an enemy are not "still loading".
      const unknown = client(laneDraft('top'))
      await during(
        () => mount(unknown, { featured: topGame, priors: { ...lanePriors, 89: {} } }),
        async (m) => {
          await pass()
          expect(m.display.value.handedBack).toEqual(both('prediction'))
        }
      )
      // A data source without role statistics: there is nothing to wait for.
      const none = client(laneDraft('top'))
      await during(
        () => mount(none, { featured: topGame, priors: null, noStatistics: true }),
        async (m) => {
          await pass()
          expect(m.display.value.handedBack).toEqual(both('prediction'))
          expect(m.handedBack()).toEqual(reported(true, true))
        }
      )
    })

    // Under 60% for either lane: 4 is the likelier top laner, 86 the likelier mid laner.
    const unsure = { ...lanePriors, 4: { top: 0.55, middle: 0.45 }, 86: { top: 0.5, middle: 0.5 } }
    const byHand = (championId: number): PanelTarget => ({
      championId,
      source: 'manual',
      probability: null
    })

    it('takes the slots back when the user then names the opponent by hand in the matchup panel', async () => {
      const c = client(laneDraft('top'))
      let target: PanelTarget | null = null
      await during(
        () =>
          mount(c, {
            records: [game, topGame],
            priors: unsure,
            panel: () => ({ lane: 'top', target })
          }),
        async (m) => {
          await pass()
          expect(m.display.value.handedBack).toEqual(both('prediction'))
          expect(m.handedBack()).toEqual(reported(true, true))
          // What the status line advised: 在对位面板指定.
          target = byHand(86)
          m.push()
          // At once the general auto-config is told to keep out again.
          expect(m.handedBack()).toEqual(reported(false, false))
          await pass()
          expect(m.display.value.report).toEqual({ runes: 'applied', spells: 'applied' })
          expect(m.display.value.handedBack).toEqual({})
          expect(c.pages.find((page) => page.current)?.name).toBe(pageName)
          const wrote = c.writes.length
          m.push()
          await pass(5000)
          expect(c.writes).toHaveLength(wrote)
          expect(m.handedBack()).toEqual(reported(false, false))
        }
      )
    })

    it('takes the slots back when the user then chooses the lane by hand, not when the client names one', async () => {
      const c = client(laneDraft('', clientLanes))
      let lane = ''
      await during(
        () => mount(c, { records: [game, topGame], panel: () => ({ lane, target: null }) }),
        async (m) => {
          await pass()
          expect(m.display.value.handedBack).toEqual(both('lane'))
          lane = 'top'
          m.push()
          expect(m.handedBack()).toEqual(reported(false, false))
          await pass()
          expect(m.display.value.report).toEqual({ runes: 'applied', spells: 'applied' })
          expect(m.display.value.handedBack).toEqual({})
        }
      )
      // The lane is chosen by hand, but he has no game against that lane's enemy: Zed99 looks
      // once more, cannot deliver, and hands the slots back again for that reason.
      const empty = client(laneDraft('', clientLanes))
      lane = ''
      await during(
        () => mount(empty, { records: [game], panel: () => ({ lane, target: null }) }),
        async (m) => {
          await pass()
          expect(m.display.value.handedBack).toEqual(both('lane'))
          lane = 'top'
          m.push()
          expect(m.handedBack()).toEqual(reported(false, false))
          await pass()
          expect(m.display.value.handedBack).toEqual(both('noSample'))
          expect(m.handedBack()).toEqual(reported(true, true))
          expect(empty.writes).toHaveLength(0)
        }
      )
      // The client names the seat afterwards: that is not a choice of the user.
      const assigned = client(laneDraft('', clientLanes))
      await during(
        () => mount(assigned, { records: [game, topGame] }),
        async (m) => {
          await pass()
          expect(m.display.value.handedBack).toEqual(both('lane'))
          assigned.session.myTeam[0].assignedPosition = 'top'
          m.push()
          await pass(5000)
          expect(m.display.value.handedBack).toEqual(both('lane'))
          expect(assigned.writes).toHaveLength(0)
          expect(m.display.value.retry).toBe(true)
        }
      )
      // Naming an opponent does not make the lane known: the slots are not even taken for a moment.
      const named = client(laneDraft('', clientLanes))
      let target: PanelTarget | null = null
      await during(
        () => mount(named, { records: [game, topGame], panel: () => ({ lane: '', target }) }),
        async (m) => {
          await pass()
          expect(m.display.value.handedBack).toEqual(both('lane'))
          const told = m.told().length
          target = byHand(86)
          m.push()
          await pass(5000)
          expect(m.told().slice(told)).toEqual([])
          expect(m.display.value.handedBack).toEqual(both('lane'))
          expect(named.writes).toHaveLength(0)
        }
      )
    })

    it('takes the slots back for an unsure opponent when the user chooses another lane by hand', async () => {
      // Top and jungle could be either of two enemies; the enemy mid is beyond doubt.
      const flex = {
        ...lanePriors,
        4: { middle: 1 },
        86: { top: 0.5, jungle: 0.5 },
        64: { jungle: 0.5, top: 0.5 }
      }
      // My seat is mid, but the panel was switched to top by hand: no certain opponent there.
      const c = client(laneDraft('middle'))
      let lane = 'top'
      await during(
        () =>
          mount(c, {
            records: [game, topGame],
            priors: flex,
            panel: () => ({ lane, target: null })
          }),
        async (m) => {
          await pass()
          expect(m.display.value.handedBack).toEqual(both('prediction'))
          // Back to my own seat's lane, by hand: the enemy mid is certain and he has met it.
          lane = 'middle'
          m.push()
          expect(m.handedBack()).toEqual(reported(false, false))
          await pass()
          expect(m.display.value.report).toEqual({ runes: 'applied', spells: 'applied' })
          expect(m.display.value.handedBack).toEqual({})
        }
      )
    })

    it('does not take a slot back for a new automatic guess, nor for a reason other than lane or opponent', async () => {
      // The statistics change and the guess becomes firm by itself.
      const c = client(laneDraft('top'))
      await during(
        () => mount(c, { records: [game, topGame], priors: unsure }),
        async (m) => {
          await pass()
          expect(m.display.value.handedBack).toEqual(both('prediction'))
          m.priors.value = lanePriors
          m.push()
          await pass(5000)
          expect(m.display.value.handedBack).toEqual(both('prediction'))
          expect(c.writes).toHaveLength(0)
          expect(m.display.value.retry).toBe(true)
        }
      )
      // No game against the certain opponent, then another enemy is named by hand.
      const d = client(laneDraft('top', clientLanes))
      let target: PanelTarget | null = null
      await during(
        () => mount(d, { records: [game], panel: () => ({ lane: 'top', target }) }),
        async (m) => {
          await pass()
          expect(m.display.value.handedBack).toEqual(both('noSample'))
          target = byHand(4)
          m.push()
          await pass(5000)
          expect(m.display.value.handedBack).toEqual(both('noSample'))
          expect(d.writes).toHaveLength(0)
          expect(m.handedBack()).toEqual(reported(true, true))
        }
      )
    })

    it('ends an import the client does not answer after its time limit, and hands that slot back', async () => {
      const c = client(laneDraft('top', clientLanes))
      // The page list is never answered: the request ends only when its signal says so.
      const unanswered = (config: InternalAxiosRequestConfig) =>
        config.url === '/lol-perks/v1/pages'
          ? new Promise<never>((_, reject) => {
              config.signal?.addEventListener?.('abort', () => reject(new Error('aborted')))
            })
          : config
      c.http.interceptors.request.use(unanswered)
      await during(
        () => mount(c, { featured: topGame }),
        async (m) => {
          await pass(4000)
          expect(m.display.value.report).toEqual({ runes: 'pending', spells: 'applied' })
          expect(m.display.value.handedBack).toEqual({})
          // The limit is 4.5 seconds from the start of the request.
          await pass(700)
          expect(m.display.value.report).toEqual({ runes: 'failed', spells: 'applied' })
          expect(m.display.value.handedBack).toEqual({})
          await pass(700)
          expect(m.display.value.handedBack).toEqual({ runes: 'failed' })
          expect(m.handedBack()).toEqual(reported(true, false))
          expect(perkWrites(c)).toBe(0)
          expect(m.lines().at(-1)).toContain('handed back=runes:failed')
        }
      )
      // Waiting three seconds for its turn behind another write does not use the limit up.
      stores.queue.mockImplementationOnce(async (task) => {
        await new Promise((resolve) => setTimeout(resolve, 3000))
        return task()
      })
      const queued = client(laneDraft('top', clientLanes))
      queued.http.interceptors.request.use(unanswered)
      await during(
        () => mount(queued, { featured: topGame }),
        async (m) => {
          await pass(7000)
          expect(m.display.value.report).toEqual({ runes: 'pending', spells: 'applied' })
          await pass(700)
          expect(m.display.value.report).toEqual({ runes: 'failed', spells: 'applied' })
        }
      )
    })

    // The same rules in the mid lane and in any other: the opponent is the enemy of my lane.
    describe.each([
      ['middle', 4, 86],
      ['top', 86, 4]
    ] as const)('in the %s lane', (lane, enemy, guess) => {
      const laneGame: SpecialistGame = { ...game, opponentId: enemy }
      // Either of the two could hold either lane. The likelier one for my lane (`guess`) stays
      // at about 55%, under the 60% a prediction needs to be written for.
      const unsure = {
        ...lanePriors,
        4: { top: 0.55, middle: 0.45 },
        86: { top: 0.5, middle: 0.5 }
      }

      it('writes while nothing was handed back, and is then never handed back or overwritten', async () => {
        const c = client(laneDraft(lane, clientLanes))
        await during(
          () => mount(c, { featured: laneGame }),
          async (m) => {
            await pass()
            expect(m.display.value.report).toEqual({ runes: 'applied', spells: 'applied' })
            const wrote = c.writes.length
            expect(wrote).toBeGreaterThan(0)
            // The opponent changes to one he never met, the picks end, the sources go down.
            m.show(null)
            c.session.timer.phase = 'FINALIZATION'
            m.push()
            await pass(5000)
            m.history.value = { ...m.history.value, unavailable: true }
            await pass(5000)
            expect(m.told().every((state) => !state?.runes && !state?.spells)).toBe(true)
            expect(c.writes).toHaveLength(wrote)
          }
        )
      })

      it('keeps the slots through a prediction under 60% and hands them back when the fifth enemy locks', async () => {
        const c = client(laneDraft(lane))
        c.session.actions[0][5].completed = false
        await during(
          () => mount(c, { priors: unsure, featured: { ...game, opponentId: guess } }),
          async (m) => {
            await pass(5000)
            expect(m.display.value.reason).toBe('prediction')
            expect(m.display.value.handedBack).toEqual({})
            expect(m.handedBack()).toEqual(reported(false, false))
            c.session.actions[0][5].completed = true
            m.push()
            await pass(300)
            expect(m.display.value.handedBack).toEqual({})
            await pass()
            expect(m.display.value.handedBack).toEqual(both('prediction'))
            expect(m.handedBack()).toEqual(reported(true, true))
            expect(c.writes).toHaveLength(0)
            expect(m.lines().at(-1)).toContain('handed back=runes:prediction,spells:prediction')
          }
        )
      })

      it('writes when the fifth lock makes the prediction firm, with no hand-back before it', async () => {
        const c = client(laneDraft(lane))
        c.session.actions[0][5].completed = false
        await during(
          () => mount(c, { featured: laneGame }),
          async (m) => {
            await pass(5000)
            expect(m.display.value.reason).toBe('prediction')
            expect(m.display.value.handedBack).toEqual({})
            expect(c.writes).toHaveLength(0)
            c.session.actions[0][5].completed = true
            m.push()
            await pass()
            expect(m.display.value.report).toEqual({ runes: 'applied', spells: 'applied' })
            expect(m.told().every((state) => !state?.runes && !state?.spells)).toBe(true)
          }
        )
      })

      it('leaves a slot it handed back alone until the user imports by hand', async () => {
        const c = client(laneDraft(lane, clientLanes))
        await during(
          () => mount(c, { featured: null }),
          async (m) => {
            await pass()
            expect(m.handedBack()).toEqual(reported(true, true))
            // A game turns up afterwards. The slots now belong to the general auto-config.
            m.show(laneGame)
            await pass(5000)
            expect(c.writes).toHaveLength(0)
            expect(m.display.value).toMatchObject({ handedBack: both('noSample'), retry: true })
            m.reapply()
            await pass()
            expect(m.display.value.report).toEqual({ runes: 'applied', spells: 'applied' })
            expect(m.display.value.handedBack).toEqual({})
            // Zed99 holds them again: the general auto-config is told to keep out.
            expect(m.handedBack()).toEqual(reported(false, false))
          }
        )
      })
    })
  })

  describe(' import and readback through the client', () => {
    it('creates one complete dedicated page, activates it, and keeps both slots unchanged on a repeat', async () => {
      const c = client()
      const before = structuredClone(c.pages[0])
      const imported = await c.run()
      expect(imported).toMatchObject({
        runes: { outcome: 'applied' },
        spells: { outcome: 'applied' }
      })
      expect(c.selection).toMatchObject({ spell1Id: 1, spell2Id: 12 })
      expect(c.writes).toHaveLength(3)
      expect(c.writes.every((w) => w.noRetry)).toBe(true)
      expect(c.pages[1]).toMatchObject({
        current: true,
        name: pageName,
        selectedPerkIds: [8369, 8321, 8313, 8347, 9105, 8017, 5008, 5008, 5011]
      })
      expect(c.pages[0]).toEqual({ ...before, current: false })
      c.pages[1].selectedPerkIds.splice(4, 2, 8017, 9105)
      expect(await c.run()).toMatchObject({
        runes: { outcome: 'same' },
        spells: { outcome: 'same' }
      })
      expect(c.writes).toHaveLength(3)
      c.request.previous = { runes: imported.runes?.confirmed, spells: imported.spells?.confirmed }
      c.request.game = {
        ...game,
        spells: [12, 4],
        runes: { ...game.runes!, shards: [5005, 5008, 5001] }
      }
      c.selection.spell2Id = 14
      expect(await c.run()).toMatchObject({
        runes: { outcome: 'applied' },
        spells: { outcome: 'edited' }
      })
      expect(c.pages).toHaveLength(2)
      expect(c.writes.at(-1)?.url).toBe('/lol-perks/v1/pages/9')
      expect(c.selection.spell2Id).toBe(14)
      c.pages[1].selectedPerkIds[8] = 5008
      expect((await c.run()).runes?.outcome).toBe('edited')
    })

    it('respects map-specific rune restrictions independently of summoner spells', async () => {
      const c = client()
      c.request.flow = {
        ...flow,
        map: { ...flow.map, properties: { suppressRunesMasteriesPerks: true } }
      }
      expect(await c.run()).toMatchObject({
        runes: { outcome: 'invalid' },
        spells: { outcome: 'applied' }
      })
      expect(c.writes.map((w) => w.method)).toEqual(['patch'])
    })

    it('preserves full and protected pages while independently applying a legal spell pair', async () => {
      const c = client()
      c.state.room = false
      expect(await c.run()).toMatchObject({
        runes: { outcome: 'noRoom' },
        spells: { outcome: 'applied' }
      })
      c.pages[0].name = pageName
      c.pages[0].quickPlayChampionIds = [103]
      expect((await c.run()).runes?.outcome).toBe('pageConflict')
      c.pages[0].quickPlayChampionIds = []
      c.pages.push({ ...c.pages[0], id: 5, current: false })
      expect((await c.run()).runes?.outcome).toBe('pageConflict')
      expect(c.writes.map((w) => w.method)).toEqual(['patch'])
    })

    it('does not overwrite a dedicated page renamed by the player between reads', async () => {
      const c = client()
      c.request.enabled = ['runes']
      expect((await c.run()).runes?.outcome).toBe('applied')
      const n = c.writes.length
      c.request.game = { ...game, runes: { ...game.runes!, secondary: [9104, 8017] } }
      let reads = 0
      c.state.onRead = (url) => {
        if (url.endsWith('/pages') && ++reads === 2) c.pages[1].name = 'Keep these runes'
      }
      expect((await c.run()).runes?.outcome).toBe('pageConflict')
      expect(c.writes).toHaveLength(n)
      expect(c.pages[1].selectedPerkIds.slice(4, 6)).toEqual([9105, 8017])
    })

    it('requires a fresh explicit page choice when full and cancels if the named page was edited', async () => {
      const c = client()
      c.state.room = false
      c.request.enabled = ['runes']
      const choices = (await c.run()).runes?.choices
      expect(choices).toMatchObject([{ id: 8, name: 'Keep' }])
      expect(c.writes).toHaveLength(0)
      c.request.replacement = choices![0]
      c.pages[0].name = 'Renamed'
      expect((await c.run()).runes?.outcome).toBe('pageConflict')
      expect(c.writes).toHaveLength(0)
      c.pages[0].name = 'Keep'
      expect((await c.run()).runes?.outcome).toBe('applied')
      expect(c.writes.map((w) => w.url)).toEqual(['/lol-perks/v1/pages/8'])
      expect(c.pages[0].name).toBe(pageName)
      expect((await c.run()).runes?.outcome).toBe('pageConflict')
      expect(c.writes).toHaveLength(1)
    })

    // [lolps] 2026-12-29. "No room for a page" is the usual state of an account that has used
    // automatic runes for a while: the general writers add a page whenever there is room. Until
    // now the import then stopped and asked, in a window that is put away. It takes one of the
    // app's own pages instead, and only those.
    describe(' on a full account', () => {
      const names = { 103: { name: 'Ahri' }, 238: { name: 'Zed' }, 61: { name: 'Orianna' } }
      const full = () => {
        const c = client()
        c.state.room = false
        c.request.enabled = ['runes']
        c.request.generated = (page) =>
          [
            { label: '[League Akari]', positions: ['Mid', 'Top'] },
            { label: '[Akari]', positions: ['Mid', 'Top'] }
          ].some((naming) => generatedRunePage(page, naming, names))
        const notes: string[] = []
        c.request.onNote = (text) => notes.push(text)
        const add = (id: number, name: string, current = false) => {
          if (current) for (const page of c.pages) page.current = false
          c.pages.push({
            ...c.pages[0],
            id,
            name,
            current,
            isValid: true,
            selectedPerkIds: [8112, 8143, 8138, 8135, 9104, 8014, 5005, 5008, 5001]
          })
          return c.pages.at(-1)!
        }
        return { c, notes, add }
      }

      it('takes a page of the general writers that is not selected, renames it and selects it', async () => {
        const { c, notes, add } = full()
        const first = add(21, '[League Akari] Ahri - Mid')
        const second = add(22, '[Akari] Zed - Mid')
        const before = structuredClone(c.pages[0])
        expect((await c.run()).runes).toMatchObject({ outcome: 'applied' })
        expect(c.writes.map((w) => `${w.method} ${w.url}`)).toEqual([
          'put /lol-perks/v1/pages/21',
          'put /lol-perks/v1/currentpage'
        ])
        expect(first).toMatchObject({ name: pageName, current: true, isValid: true })
        expect(first.selectedPerkIds).toEqual(
          (c.writes[0].data as { selectedPerkIds: number[] }).selectedPerkIds
        )
        // The player's own page and the other writer's page are as they were, bar the selection.
        expect(c.pages[0]).toEqual({ ...before, current: false })
        expect(second).toMatchObject({ name: '[Akari] Zed - Mid', current: false })
        expect(notes).toEqual([])
        // The next import finds its page and writes nothing.
        expect((await c.run()).runes?.outcome).toBe('same')
        expect(c.writes).toHaveLength(2)
      })

      it('leaves the selected page of the general writers alone while another one can be taken', async () => {
        const { c, add } = full()
        const selected = add(21, '[League Akari] Ahri - Mid', true)
        const spare = add(22, '[League Akari] Zed - Mid')
        expect((await c.run()).runes?.outcome).toBe('applied')
        expect(c.writes.map((w) => `${w.method} ${w.url}`)).toEqual([
          'put /lol-perks/v1/pages/22',
          'put /lol-perks/v1/currentpage'
        ])
        expect(spare).toMatchObject({ name: pageName, current: true })
        expect(selected).toMatchObject({ name: '[League Akari] Ahri - Mid', current: false })
      })

      it('takes the selected one when it is the only one', async () => {
        const { c, add } = full()
        const only = add(21, '[League Akari] Orianna - Mid - vs Ahri · OP.GG', true)
        expect((await c.run()).runes?.outcome).toBe('applied')
        expect(c.writes.map((w) => `${w.method} ${w.url}`)).toEqual(['put /lol-perks/v1/pages/21'])
        expect(only).toMatchObject({ name: pageName, current: true })
        expect(c.pages[0]).toMatchObject({ name: 'Keep', selectedPerkIds: [] })
      })

      it('takes no page the player made, and says how many pages there are', async () => {
        const { c, notes, add } = full()
        add(21, '[League Akari] my own page')
        add(22, '[OP.GG] Ahri - Mid')
        add(23, 'Ahri')
        const result = (await c.run()).runes
        expect(result?.outcome).toBe('noRoom')
        expect(result?.choices?.map((choice) => choice.id)).toEqual([8, 21, 22, 23])
        expect(c.writes).toHaveLength(0)
        expect(notes).toEqual(['runes: no room for a page (4 pages, 0 made by the app)'])
      })

      it('takes none that is protected, and none without being told which pages are the app’s', async () => {
        const { c, add } = full()
        const locked = add(21, '[League Akari] Ahri - Mid')
        locked.isEditable = false
        const quick = add(22, '[League Akari] Zed - Mid')
        quick.quickPlayChampionIds = [238]
        expect((await c.run()).runes?.outcome).toBe('noRoom')
        locked.isEditable = true
        delete c.request.generated
        expect((await c.run()).runes?.outcome).toBe('noRoom')
        expect(c.writes).toHaveLength(0)
      })

      it('does not write a page that changed between the two reads', async () => {
        const { c, notes, add } = full()
        const lent = add(21, '[League Akari] Ahri - Mid')
        let reads = 0
        c.state.onRead = (url) => {
          if (url.endsWith('/pages') && ++reads === 2) lent.name = 'Mine after all'
        }
        expect((await c.run()).runes?.outcome).toBe('pageConflict')
        expect(c.writes).toHaveLength(0)
        expect(notes).toEqual(['runes: the page to write changed between two reads'])
      })

      // Found by the independent review of 2026-12-29. The first version recognised the app's
      // pages by label and champion alone and took this one, which the general writer itself
      // treats as the player's page. It also picked it first, because it was not selected.
      it('does not take a page under the app’s label that the player named', async () => {
        const { c, add } = full()
        const kept = add(6, '[League Akari] Ahri - Keep this custom build')
        const made = add(21, '[League Akari] Zed', true)
        const before = structuredClone(kept)
        expect((await c.run()).runes?.outcome).toBe('applied')
        expect(kept).toEqual(before)
        expect(c.writes.map((w) => `${w.method} ${w.url}`)).toEqual(['put /lol-perks/v1/pages/21'])
        expect(made).toMatchObject({ name: pageName, current: true })
        // With that page alone there is nothing to take.
        const alone = full()
        const only = alone.add(6, '[League Akari] Zed - Mid - my build')
        const untouched = structuredClone(only)
        expect((await alone.c.run()).runes?.outcome).toBe('noRoom')
        expect(only).toEqual(untouched)
        expect(alone.c.writes).toHaveLength(0)
        expect(alone.notes).toEqual(['runes: no room for a page (2 pages, 0 made by the app)'])
      })

      // Also from the review: an answer that does not say whether a page can be added used to
      // end in "no room" without a write, and must not become a reason to take a page.
      it('takes nothing when the client does not say whether there is room', async () => {
        const { c, notes, add } = full()
        const made = add(21, '[League Akari] Ahri - Mid')
        const before = structuredClone(made)
        c.state.room = undefined as never
        const result = (await c.run()).runes
        expect(result?.outcome).toBe('noRoom')
        expect(result?.choices?.map((choice) => choice.id)).toEqual([8, 21])
        expect(made).toEqual(before)
        expect(c.writes).toHaveLength(0)
        expect(notes).toEqual(['runes: the client did not say whether a page can be added'])
      })

      it('creates its own page as soon as there is room again', async () => {
        const { c, add } = full()
        add(21, '[League Akari] Ahri - Mid')
        c.state.room = true
        expect((await c.run()).runes?.outcome).toBe('applied')
        expect(c.writes[0]).toMatchObject({ method: 'post', url: '/lol-perks/v1/pages' })
        expect(c.pages[1].name).toBe('[League Akari] Ahri - Mid')
      })
    })

    // [lolps] What a real client may do that a stand-in written from imagination did not: answer
    // the creation with a page it has not finished (no runes in it yet, not valid, not selected)
    // and finish it a moment later: select it, give it its place among the pages, stamp it.
    // The page the import created itself is then written, not treated as someone else's edit.
    it('writes the page it has just created when the client finishes it after answering', async () => {
      const c = client()
      c.request.enabled = ['runes']
      const notes: string[] = []
      c.request.onNote = (text) => notes.push(text)
      c.state.afterCreate = () => {
        const made = c.pages[1] as PerkPage
        made.isValid = false
        made.selectedPerkIds = []
        made.lastModified = 1
        made.order = 0
      }
      let reads = 0
      c.state.onRead = (url) => {
        if (!url.endsWith('/pages') || c.pages.length < 2 || ++reads !== 1) return
        const made = c.pages[1] as PerkPage
        made.lastModified = 2
        made.order = 5
        for (const page of c.pages) page.current = page === made
      }
      expect((await c.run()).runes).toMatchObject({ outcome: 'applied' })
      expect(notes).toEqual([])
      expect(c.writes.map((w) => `${w.method} ${w.url}`)).toEqual([
        'post /lol-perks/v1/pages',
        'put /lol-perks/v1/pages/9'
      ])
      expect(c.pages[1]).toMatchObject({ name: pageName, current: true, isValid: true })
      expect(c.pages[1].selectedPerkIds).toHaveLength(9)
      expect(c.pages[0]).toMatchObject({ name: 'Keep', current: false, selectedPerkIds: [] })
    })

    // Found by the independent review of 2026-12-29: three ways in which "a page this call has
    // just created" was believed too easily.
    it('does not take the answer to a creation as leave to write a page that was there before', async () => {
      const c = client()
      c.request.enabled = ['runes']
      const notes: string[] = []
      c.request.onNote = (text) => notes.push(text)
      // The client answers the creation with the player's own page (its id), unfinished.
      c.state.afterCreate = () => {
        const made = c.pages.pop()!
        made.id = 8
        made.isValid = false
        made.selectedPerkIds = []
      }
      const before = structuredClone(c.pages[0])
      expect((await c.run()).runes?.outcome).toBe('unconfirmed')
      expect(c.pages).toEqual([before])
      expect(c.writes.map((w) => w.method)).toEqual(['post'])
      expect(notes).toEqual(['runes: the client answered the creation with an old page'])
    })

    it('does not write a new page that was renamed before it could be finished', async () => {
      const c = client()
      c.request.enabled = ['runes']
      const notes: string[] = []
      c.request.onNote = (text) => notes.push(text)
      c.state.afterCreate = () => {
        const made = c.pages[1]
        made.isValid = false
        made.selectedPerkIds = []
      }
      let reads = 0
      c.state.onRead = (url) => {
        if (url.endsWith('/pages') && c.pages.length > 1 && ++reads === 1)
          c.pages[1].name = 'Mine now'
      }
      expect((await c.run()).runes?.outcome).toBe('pageConflict')
      expect(c.pages[1]).toMatchObject({ name: 'Mine now', selectedPerkIds: [] })
      expect(c.writes.map((w) => w.method)).toEqual(['post'])
      expect(notes).toEqual(['runes: the page to write changed between two reads'])
    })

    it('does not select the new page again after the player went back to their own', async () => {
      const c = client()
      c.request.enabled = ['runes']
      const notes: string[] = []
      c.request.onNote = (text) => notes.push(text)
      // The client answers with an unfinished page that it has selected.
      c.state.afterCreate = () => {
        const made = c.pages[1]
        made.isValid = false
        made.selectedPerkIds = []
        for (const page of c.pages) page.current = page === made
      }
      // Before the import reads the pages again, the player selects their own page.
      let reads = 0
      c.state.onRead = (url) => {
        if (url.endsWith('/pages') && c.pages.length > 1 && ++reads === 1)
          for (const page of c.pages) page.current = page.id === 8
      }
      expect((await c.run()).runes?.outcome).toBe('edited')
      expect(c.pages[0]).toMatchObject({ name: 'Keep', current: true })
      expect(c.pages[1]).toMatchObject({ current: false, selectedPerkIds: [] })
      expect(c.writes.map((w) => w.method)).toEqual(['post'])
      expect(notes).toEqual(['runes: another page was selected or edited meanwhile'])
    })

    it('still stops when another page than the new one was selected meanwhile', async () => {
      const c = client()
      c.request.enabled = ['runes']
      const notes: string[] = []
      c.request.onNote = (text) => notes.push(text)
      c.pages.push({ ...c.pages[0], id: 5, name: 'Other', current: false })
      c.state.afterCreate = () => {
        const made = c.pages.at(-1)!
        made.isValid = false
        made.selectedPerkIds = []
      }
      let reads = 0
      c.state.onRead = (url) => {
        if (!url.endsWith('/pages') || c.pages.length < 3 || ++reads !== 1) return
        for (const page of c.pages) page.current = page.id === 5
      }
      expect((await c.run()).runes?.outcome).toBe('edited')
      expect(notes).toEqual(['runes: another page was selected or edited meanwhile'])
      expect(c.writes.map((w) => w.method)).toEqual(['post'])
    })

    it('rejects version and identity changes, mistargeted reads and a trade after page creation', async () => {
      const c = client()
      c.state.version = 'unknown'
      expect((await c.run()).spells?.outcome).toBe('unknownPatch')
      c.state.version = '16.25.1'
      expect((await c.run()).runes?.outcome).toBe('wrongPatch')
      c.state.version = '16.24'
      c.session.id = 'other'
      expect((await c.run()).spells?.outcome).toBe('changed')
      c.session.id = 'draft'
      c.request.enabled = ['spells']
      c.selection.puuid = 'another'
      expect((await c.run()).spells?.outcome).toBe('changed')
      expect(c.writes).toHaveLength(0)
      c.request.enabled = ['runes']
      c.state.afterCreate = () => {
        c.session.myTeam[0].championId = 13
      }
      expect((await c.run()).runes?.outcome).toBe('changed')
      expect(c.writes.map((w) => w.method)).toEqual(['post'])
      expect(c.pages[0].current).toBe(true)
    })

    it('does not report success in a new draft even when the client kept the requested spells', async () => {
      const c = client()
      c.request.enabled = ['spells']
      c.state.onRead = (url) => {
        if (url.endsWith('/my-selection') && c.writes.length) c.session.gameId = 81
      }
      expect((await c.run()).spells?.outcome).toBe('changed')
      expect(c.writes).toHaveLength(1)
    })

    it('distinguishes our own interrupted spell submission from later edits by the player', async () => {
      const c = client()
      c.request.enabled = ['spells']
      c.request.previous.spells = '4,14'
      const submitted: ImportRequest['previous'] = {}
      c.request.onSubmit = (slot, value) => {
        submitted[slot] = value
      }
      c.state.onRead = (url) => {
        if (url.endsWith('/my-selection') && c.writes.length) c.cancel.abort()
      }
      expect((await c.run()).spells?.outcome).toBe('unconfirmed')
      c.state.onRead = () => {}
      c.request.signal = new AbortController().signal
      c.request.submitted = { ...submitted }
      c.request.game = { ...game, spells: [4, 12] }
      expect((await c.run()).spells?.outcome).toBe('applied')
      c.selection.spell1Id = 14
      expect((await c.run()).spells?.outcome).toBe('edited')
      expect(c.writes).toHaveLength(2)
    })

    it('protects edits after the first submission even before an initial readback was confirmed', async () => {
      const c = client()
      c.request.enabled = ['spells']
      const submitted: ImportRequest['previous'] = {}
      c.request.onSubmit = (slot, value) => {
        submitted[slot] = value
      }
      c.state.losePatch = true
      expect((await c.run()).spells?.outcome).toBe('unconfirmed')
      c.request.submitted = submitted
      c.request.game = { ...game, spells: [4, 12] }
      c.state.losePatch = false
      c.selection.spell1Id = 12
      expect((await c.run()).spells?.outcome).toBe('edited')
      expect(c.writes).toHaveLength(1)
    })

    it('keeps a manual spell change made while the draft was being checked', async () => {
      const c = client()
      c.request.enabled = ['spells']
      c.request.previous = { spells: '4,14' }
      c.state.onRead = (url) => {
        if (url.endsWith('/session')) c.selection.spell2Id = 12
      }
      expect((await c.run()).spells?.outcome).toBe('edited')
      expect(c.writes).toEqual([])
    })

    it('keeps a page renamed after a confirmed import when the opponent changes', async () => {
      const c = client()
      c.request.enabled = ['runes']
      c.request.previous = { runes: (await c.run()).runes?.confirmed }
      c.pages[1].name = 'My own page'
      c.request.game = { ...game, runes: { ...game.runes!, secondary: [9104, 8017] } }
      expect((await c.run()).runes?.outcome).toBe('edited')
      expect(c.pages).toHaveLength(2)
      expect(c.writes).toHaveLength(2)
    })

    it('preserves trailing zeroes from plain text and accepts a quoted client version', async () => {
      const c = client()
      c.request.enabled = ['spells']
      c.request.game = { ...game, patch: '16.10' }
      c.state.version = '16.10'
      expect((await c.run()).spells?.outcome).toBe('applied')
      c.state.version = '"16.11.123.888"'
      expect((await c.run()).spells?.outcome).toBe('same')
      c.state.version = '16.1'
      expect((await c.run()).spells?.outcome).toBe('wrongPatch')
    })

    it('cancels stale work before submission and never reports an unverified patch as applied', async () => {
      const c = client()
      c.request.enabled = ['spells']
      c.state.onRead = () => c.cancel.abort()
      await c.run()
      expect(c.writes).toHaveLength(0)
      for (const mode of ['rejectPatch', 'losePatch'] as const) {
        const fresh = client()
        fresh.request.enabled = ['spells']
        fresh.state[mode] = true
        expect((await fresh.run()).spells?.outcome).toBe('unconfirmed')
        expect(fresh.writes).toHaveLength(1)
      }
    })
  })

  // One rune page serves every specialist. A rune book that still holds the page an earlier
  // version made for Zed99 keeps that one page: it is reused and takes the shared name.
  describe('the rune page all specialists share', () => {
    const LEGACY = '[League Akari] Zed99'
    const wanted = [8369, 8321, 8313, 8347, 9105, 8017, 5008, 5008, 5011]
    // A page as an earlier version left it, holding `perks`.
    const left = (c: ReturnType<typeof client>, perks: number[], name = LEGACY, id = 9) => {
      const page = {
        ...c.pages[0],
        id,
        name,
        current: false,
        isValid: true,
        primaryStyleId: 8300,
        subStyleId: 8000,
        selectedPerkIds: perks
      }
      c.pages.push(page)
      return page
    }
    const sent = (c: ReturnType<typeof client>) => c.writes.map((w) => `${w.method} ${w.url}`)

    it('is named the same for every specialist', () => {
      expect(pageName).toBe('[League Akari] 绝活实战')
    })

    it('writes into the page still named for Zed99 and renames it, without making a second page', async () => {
      const c = client()
      c.request.enabled = ['runes']
      left(c, [8369, 8321, 8313, 8347, 9104, 8017, 5008, 5008, 5011])
      expect((await c.run()).runes?.outcome).toBe('applied')
      expect(sent(c)).toEqual(['put /lol-perks/v1/pages/9', 'put /lol-perks/v1/currentpage'])
      expect(c.pages).toHaveLength(2)
      expect(c.pages[1]).toMatchObject({
        id: 9,
        name: pageName,
        current: true,
        selectedPerkIds: wanted
      })
      // The user's own page lost nothing but being the active one.
      expect(c.pages[0]).toMatchObject({ id: 8, name: 'Keep', current: false, selectedPerkIds: [] })
      // The next import finds the same page under its new name.
      expect((await c.run()).runes?.outcome).toBe('same')
      expect(c.pages).toHaveLength(2)
    })

    it('only activates that page when it already holds the wanted runes', async () => {
      const c = client()
      c.request.enabled = ['runes']
      left(c, wanted)
      const result = await c.run()
      expect(result.runes?.outcome).toBe('applied')
      // Nothing was written into it, so it keeps the name it has until its runes change.
      expect(sent(c)).toEqual(['put /lol-perks/v1/currentpage'])
      expect(c.pages[1]).toMatchObject({ id: 9, name: LEGACY, current: true })
      expect(c.pages).toHaveLength(2)
      // What was confirmed is what the client holds: a later change of opponent may write again.
      c.request.previous = { runes: result.runes?.confirmed }
      c.request.game = { ...game, runes: { ...game.runes!, secondary: [9104, 8017] } }
      expect((await c.run()).runes?.outcome).toBe('applied')
      expect(c.pages[1]).toMatchObject({ id: 9, name: pageName, current: true })
      expect(c.pages).toHaveLength(2)
    })

    it('refuses to choose between a page under the old name and one under the new', async () => {
      const c = client()
      c.request.enabled = ['runes']
      left(c, wanted)
      left(c, wanted, pageName, 10)
      expect((await c.run()).runes?.outcome).toBe('pageConflict')
      expect(c.writes).toEqual([])
      // Nor may the user dedicate a third page while either is there.
      const full = client()
      full.request.enabled = ['runes']
      full.state.room = false
      left(full, wanted)
      full.pages[1].quickPlayChampionIds = [103]
      expect((await full.run()).runes?.outcome).toBe('pageConflict')
      expect(full.writes).toEqual([])
    })
  })

  // The card stays for the whole champion select, the champion I hold may change in it.
  describe('when I trade to another champion', () => {
    const topGame: SpecialistGame = { ...game, opponentId: 86 }
    // The client moves me to another champion, as a trade does, and pushes the session.
    const trade = (m: Mounted, c: ReturnType<typeof client>, champion: number) => {
      m.league.champSelect.session.myTeam[0].championId = champion
      c.selection.championId = champion
      m.push()
    }

    // A hand-back the card tells the user how to undo (choose the lane, name the opponent) is
    // undone by that choice whichever champion was shown when it was made: what was unknown was
    // the lane or the opponent, not the champion.
    it('takes the slots back for a champion whose unknown lane was chosen while another champion was shown', async () => {
      const c = client(laneDraft('', clientLanes))
      let lane = ''
      await during(
        () => mount(c, { records: [game, topGame], panel: () => ({ lane, target: null }) }),
        async (m) => {
          await pass()
          expect(m.display.value.handedBack).toEqual({ runes: 'lane', spells: 'lane' })
          // I look at another champion that has a specialist. Its lane is unknown as well.
          trade(m, c, another.championId)
          await pass()
          expect(m.display.value.handedBack).toEqual({ runes: 'lane', spells: 'lane' })
          // There I do what the status line says: choose the lane in the matchup panel.
          lane = 'top'
          m.push()
          await pass()
          expect(m.display.value.report).toEqual({ runes: 'applied', spells: 'applied' })
          // Back on the first champion the lane is known: its slots are the import's again.
          trade(m, c, own)
          expect(m.handedBack()).toEqual(reported(false, false))
          expect(m.display.value.handedBack).toEqual({})
          await pass()
          expect(m.display.value.report).toEqual({ runes: 'same', spells: 'same' })
          expect(m.display.value.handedBack).toEqual({})
        }
      )
    })

    it('takes the slots back for a champion whose unsure opponent was named while another champion was shown', async () => {
      // Under 60% for either lane: nobody is certain to be my lane opponent.
      const unsure = {
        ...lanePriors,
        4: { top: 0.55, middle: 0.45 },
        86: { top: 0.5, middle: 0.5 }
      }
      const c = client(laneDraft('top'))
      let target: PanelTarget | null = null
      await during(
        () =>
          mount(c, {
            records: [game, topGame],
            priors: unsure,
            panel: () => ({ lane: 'top', target })
          }),
        async (m) => {
          await pass()
          expect(m.display.value.handedBack).toEqual({ runes: 'prediction', spells: 'prediction' })
          trade(m, c, another.championId)
          await pass()
          expect(m.display.value.handedBack).toEqual({ runes: 'prediction', spells: 'prediction' })
          // There I name the opponent in the matchup panel.
          target = { championId: 86, source: 'manual', probability: null }
          m.push()
          await pass()
          expect(m.display.value.report).toEqual({ runes: 'applied', spells: 'applied' })
          trade(m, c, own)
          expect(m.handedBack()).toEqual(reported(false, false))
          await pass()
          expect(m.display.value.report).toEqual({ runes: 'same', spells: 'same' })
          expect(m.display.value.handedBack).toEqual({})
        }
      )
    })

    it('leaves every other hand-back of the other champion as it was', async () => {
      // The first champion's specialist never met the certain opponent: no question of lane.
      const c = client(laneDraft('top', clientLanes))
      let lane = 'top'
      await during(
        () => mount(c, { featured: null, panel: () => ({ lane, target: null }) }),
        async (m) => {
          await pass()
          expect(m.display.value.handedBack).toEqual({ runes: 'noSample', spells: 'noSample' })
          trade(m, c, another.championId)
          await pass()
          // A lane is chosen by hand, twice, while the other champion is shown.
          for (lane of ['middle', 'top']) {
            m.push()
            await pass()
          }
          trade(m, c, own)
          expect(m.handedBack()).toEqual(reported(true, true))
          expect(m.display.value.handedBack).toEqual({ runes: 'noSample', spells: 'noSample' })
        }
      )
    })

    it('does not see a choice that was made while a champion without a specialist was shown', async () => {
      const c = client(laneDraft('', clientLanes))
      let lane = ''
      await during(
        () => mount(c, { records: [game, topGame], panel: () => ({ lane, target: null }) }),
        async (m) => {
          await pass()
          expect(m.display.value.handedBack).toEqual({ runes: 'lane', spells: 'lane' })
          // No card while this champion is held: nothing follows the matchup panel.
          trade(m, c, PLAIN)
          await pass()
          lane = 'top'
          m.push()
          await pass()
          trade(m, c, own)
          await pass()
          // With one specialist or several, this hand-back stays until 重新导入.
          expect(m.display.value.handedBack).toEqual({ runes: 'lane', spells: 'lane' })
          expect(m.handedBack()).toEqual(reported(true, true))
        }
      )
    })

    it('stops at once for a champion without a specialist, and checks the client again when I come back', async () => {
      const c = client(laneDraft('top', clientLanes))
      await during(
        () => mount(c, { featured: topGame }),
        async (m) => {
          await pass()
          expect(m.display.value.report).toEqual({ runes: 'applied', spells: 'applied' })
          const wrote = c.writes.length
          trade(m, c, PLAIN)
          // No card: nothing is reported as decided, nothing is held, nothing is written.
          expect(m.display.value).toMatchObject({ report: {}, handedBack: {}, retry: false })
          expect(m.handedBack()).toEqual(reported(false, false))
          expect(stores.handBack.mock.calls.at(-1)?.[1]).toEqual({})
          await pass(5000)
          expect(c.writes).toHaveLength(wrote)
          // Back on my champion: what the client holds is read again, and it still matches.
          trade(m, c, own)
          await pass()
          expect(m.display.value.report).toEqual({ runes: 'same', spells: 'same' })
          expect(c.writes).toHaveLength(wrote)
        }
      )
    })

    it('decides afresh for another champion that has a specialist, and keeps each champion’s own hand-backs', async () => {
      const c = client(laneDraft('top', clientLanes))
      await during(
        // The first champion's specialist never met the lane opponent.
        () => mount(c, { featured: null }),
        async (m) => {
          await pass()
          expect(m.display.value.handedBack).toEqual({ runes: 'noSample', spells: 'noSample' })
          expect(m.handedBack()).toEqual(reported(true, true))
          expect(c.writes).toHaveLength(0)

          // The second champion's specialist did. None of the first one's hand-backs apply to it.
          m.show(topGame)
          trade(m, c, another.championId)
          expect(m.handedBack()).toEqual(reported(false, false, another.championId))
          expect(m.display.value.handedBack).toEqual({})
          await pass()
          expect(m.display.value.report).toEqual({ runes: 'applied', spells: 'applied' })
          expect(c.pages.find((page) => page.current)?.name).toBe(pageName)
          expect(
            m.told().some((told) => told?.championId === another.championId && told.runes)
          ).toBe(false)
          expect(m.lines().at(-1)).toContain(
            `champion=${another.championId} specialist="${another.label}" `
          )
          const wrote = c.writes.length

          // Back on the first champion: its slots are still the general auto-config's.
          trade(m, c, own)
          expect(m.handedBack()).toEqual(reported(true, true))
          await pass(5000)
          expect(m.display.value.handedBack).toEqual({ runes: 'noSample', spells: 'noSample' })
          expect(c.writes).toHaveLength(wrote)
          expect(m.display.value.retry).toBe(true)
        }
      )
    })
  })
})
