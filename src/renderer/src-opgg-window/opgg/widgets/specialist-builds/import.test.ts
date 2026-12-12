import { AKARI_NO_RETRY_HEADER } from '@shared/akari-protocol/namespace'
import type { SpecialistGame, SpecialistHistory } from '@shared/shards/specialist-builds'
import type { ChampSelectSession } from '@shared/types/league-client/champ-select'
import type { Style, SummonerSpell } from '@shared/types/league-client/game-data'
import type { GameflowSession } from '@shared/types/league-client/gameflow'
import type { PerkPage } from '@shared/types/league-client/perks'
import axios from 'axios'
import { describe, expect, it, vi } from 'vitest'
import { effectScope, reactive, shallowRef } from 'vue'

import { selectOpponent, zedDraft } from './draft'
import { type ImportRequest, importLoadout } from './import-executor'
import {
  allowedPatch,
  canWriteDraft,
  clientPatch,
  importTarget,
  pageName,
  reliableOpponent,
  runePage,
  spellPair
} from './import-rules'
import { useSpecialistImport } from './use-import'

const stores = vi.hoisted(() => ({ instance: vi.fn(), settings: vi.fn(), league: vi.fn() }))
vi.mock('@renderer-shared/shards', () => ({ useInstance: stores.instance }))
vi.mock('@renderer-shared/shards/league-client', () => ({ LeagueClientRenderer: class {} }))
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
    runLoadoutTask: (task: () => Promise<unknown>) => task(),
    flashPosition: { value: 'f' }
  })
}))

const game: SpecialistGame = {
  startedAt: 1797081843,
  duration: 1264,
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
function session() {
  const myTeam = [{ cellId: 2, puuid: 'self', championId: 238, assignedPosition: 'middle' }]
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
  const draft = zedDraft('ChampSelect', s, flow.gameData.queue)!
  return importTarget(draft, selectOpponent(draft, 0, null)!, s, 'self')!
}

describe('Zed99 import eligibility', () => {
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
      (v: ChampSelectSession) => (v.myTeam[0].championId = 103),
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

  it('previews early guesses without importing, and requires evidence for a full-team prediction', () => {
    const s = session()
    s.theirTeam[0].assignedPosition = ''
    const draft = () => zedDraft('ChampSelect', s, flow.gameData.queue)!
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
    ) => spellPair({ ...game, spells: ids }, spells, level, map, current, pref)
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

// Use Axios's real body serialization with a local stand-in for the LCU transport.
function client() {
  const s = session()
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
  const selection = { cellId: 2, championId: 238, puuid: 'self', spell1Id: 4, spell2Id: 14 }
  const state = {
    room: true,
    version: '16.24.1',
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

describe('Zed99 import and readback', () => {
  it('does not combine a newer public game with a previous import or override a change on refresh', async () => {
    vi.useFakeTimers()
    const scope = effectScope()
    try {
      const c = client()
      const settings = reactive({ autoZed99Runes: true, autoZed99Spells: false })
      stores.instance.mockReturnValue({ httpClient: c.http })
      stores.settings.mockReturnValue({ frontendSettings: settings })
      stores.league.mockReturnValue({
        gameflow: { session: flow },
        summoner: { me: { puuid: 'self', summonerLevel: 50 } },
        champSelect: { session: c.session, disabledChampionIds: new Set() },
        gameData: { perkstyles: { styles }, summonerSpells: spells },
        isConnected: true
      })
      const draft = zedDraft('ChampSelect', c.session, flow.gameData.queue)!
      const activeDraft = shallowRef(draft)
      const featured = shallowRef(game)
      const history = shallowRef({ conflicts: [game.startedAt] } as SpecialistHistory)
      const { display, reapply } = scope.run(() =>
        useSpecialistImport({
          draft: activeDraft,
          opponent: shallowRef(selectOpponent(draft, 0, null)),
          history,
          priors: shallowRef(null),
          featured,
          visible: shallowRef(true)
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
      activeDraft.value = zedDraft('ChampSelect', c.session, flow.gameData.queue)!
      await flush()
      c.session.gameId = 7
      activeDraft.value = draft
      await flush()
      expect(c.selection.spell1Id).toBe(14)
      expect(c.writes).toHaveLength(originalCount + 2)
      c.session.id = 'different'
      activeDraft.value = zedDraft('ChampSelect', c.session, flow.gameData.queue)!
      await flush()
      expect(c.selection.spell1Id).toBe(12)
      expect(c.writes).toHaveLength(originalCount + 3)
    } finally {
      scope.stop()
      vi.useRealTimers()
    }
  })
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
    expect(await c.run()).toMatchObject({ runes: { outcome: 'same' }, spells: { outcome: 'same' } })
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
