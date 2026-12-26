import { describe, expect, it } from 'vitest'

import {
  type DraftAdviceLook,
  type DraftAdviceSnapshot,
  advanceDraftAdvice,
  draftGameEndedAt,
  draftKeyForSession,
  isSameDraft,
  matchDraftGame,
  mergeDraftAdvice,
  readDraftOutcome,
  sanitizeDraftAdviceSnapshot,
  sanitizeDraftAdviceSummary,
  sanitizeDraftManualChoices,
  trustedLockGuess
} from './index'

const START = 1_800_000_000_000

const look = (values: Partial<DraftAdviceLook> = {}): DraftAdviceLook => ({
  queueId: 420,
  mode: 'blind',
  role: 'middle',
  gameId: 0,
  population: {
    region: 'na',
    tier: 'gold',
    bracket: 'all',
    laneRegion: 'na',
    lanePatch: '16.23',
    matchupPatch: '16.23',
    pooledPatch: null
  },
  statistics: { lanes: 'ready', matchups: 'ready' },
  linked: { accounts: 0, games: 0, masteryOnly: 0 },
  banTurn: false,
  banDone: false,
  bansShown: null,
  ownBans: [],
  pickTurn: false,
  picksShown: null,
  showing: 0,
  opponent: null,
  ownPick: 0,
  enemyPicks: [],
  allBans: [],
  ...values
})

const idsOf = (rows: Array<{ championId: number }> | null | undefined) =>
  rows ? rows.map((row) => row.championId) : null

const bans = (...ids: number[]) =>
  ids.map((championId, index) => ({ championId, reason: 'lane' as const, score: 1 - index / 10 }))
const picks = (...ids: number[]) =>
  ids.map((championId, index) => ({ championId, kind: 'own' as const, score: 0.03 - index / 100 }))

/** Walks a champion select look by look, a second apart. */
function walk(looks: DraftAdviceLook[]) {
  let record: DraftAdviceSnapshot | null = null
  const history: DraftAdviceSnapshot[] = []
  looks.forEach((item, index) => {
    record = advanceDraftAdvice(record, item, START + index * 1000)
    history.push(record!)
  })
  return history
}

describe('what a champion select record holds at each moment', () => {
  it('fixes the ban list of the moment my turn began and follows the screen until my ban', () => {
    const history = walk([
      // Planning seconds: a list is on screen, but it is not my turn yet.
      look({ bansShown: bans(1, 2, 3) }),
      look({ banTurn: true, bansShown: bans(4, 2, 3) }),
      look({ banTurn: true, bansShown: bans(4, 5, 3) }),
      look({ banDone: true, ownBans: [5], allBans: [5, 9] })
    ])
    expect(history[0].ban).toMatchObject({ turnAt: null, atTurn: null, done: false })
    expect(history[0].ban.final?.map((ban) => ban.championId)).toEqual([1, 2, 3])
    expect(history[1].ban).toMatchObject({ turnAt: START + 1000, atTurnDelayMs: 0 })
    expect(history[1].ban.atTurn?.map((ban) => ban.championId)).toEqual([4, 2, 3])
    // The turn's first list stays; the final one is what I last saw before banning.
    expect(history[3].ban.atTurn?.map((ban) => ban.championId)).toEqual([4, 2, 3])
    expect(history[3].ban.final?.map((ban) => ban.championId)).toEqual([4, 5, 3])
    expect(history[3].ban).toMatchObject({ own: [5], done: true })
    expect(history[3].allBans).toEqual([5, 9])
  })

  it('takes the first list shown during my turn when the advice was still being worked out', () => {
    const history = walk([
      look({ banTurn: true, bansShown: null }),
      look({ banTurn: true, bansShown: null }),
      look({ banTurn: true, bansShown: bans(7) }),
      look({ banDone: true, ownBans: [7] })
    ])
    expect(history[1].ban.atTurn).toBeNull()
    expect(history[2].ban).toMatchObject({ turnAt: START, atTurnDelayMs: 2000 })
    expect(history[2].ban.atTurn?.map((ban) => ban.championId)).toEqual([7])
  })

  it('says so when no list was ever shown, and keeps "nothing worth a ban" apart from that', () => {
    const [, silent] = walk([look({ banTurn: true }), look({ banDone: true, ownBans: [3] })])
    expect(silent.ban).toMatchObject({ atTurn: null, final: null, own: [3] })
    const [empty] = walk([look({ banTurn: true, bansShown: [] })])
    expect(empty.ban.atTurn).toEqual([])
  })

  it('records the pick list of my turn, the guess at my lock and the last guess of the select', () => {
    const history = walk([
      look({ banDone: true, picksShown: picks(238, 103) }),
      look({ banDone: true, pickTurn: true, picksShown: picks(103, 238, 517) }),
      look({ banDone: true, pickTurn: true, picksShown: picks(517, 103, 238), enemyPicks: [84] }),
      // I lock in while the lane is still open: there is nobody to guess yet.
      look({ banDone: true, ownPick: 103, picksShown: picks(103), enemyPicks: [84] }),
      look({
        banDone: true,
        ownPick: 103,
        picksShown: picks(103),
        enemyPicks: [84, 4],
        opponent: { championId: 4, source: 'locked', probability: 0.93 }
      })
    ])
    expect(history[1].pick.atTurn?.map((pick) => pick.championId)).toEqual([103, 238, 517])
    expect(history[3].pick).toMatchObject({ own: 103, lockedAt: START + 3000 })
    // After the lock the lists stop following the screen.
    expect(history[4].pick.atTurn?.map((pick) => pick.championId)).toEqual([103, 238, 517])
    expect(history[4].pick.final?.map((pick) => pick.championId)).toEqual([517, 103, 238])
    expect(history[4].opponent).toEqual({
      atLock: null,
      final: { championId: 4, source: 'locked', probability: 0.93 }
    })
    expect(history[4].enemyPicks).toEqual([84, 4])
  })

  it('keeps the guess that stood at the moment of my lock', () => {
    const history = walk([
      look({
        pickTurn: true,
        enemyPicks: [84],
        opponent: { championId: 84, source: 'mixed', probability: 0.5 }
      }),
      look({ ownPick: 238, opponent: { championId: 84, source: 'mixed', probability: 0.5 } }),
      look({ ownPick: 238, opponent: { championId: 4, source: 'locked', probability: 0.9 } })
    ])
    expect(history[2].opponent.atLock).toMatchObject({ championId: 84, source: 'mixed' })
    expect(history[2].opponent.final).toMatchObject({ championId: 4 })
  })

  it('starts over for another queue and refuses queues the advisor does not work in', () => {
    const first = advanceDraftAdvice(null, look({ banTurn: true, bansShown: bans(1) }), START)
    const other = advanceDraftAdvice(first, look({ queueId: 440 }), START + 1)
    expect(other?.ban.atTurn).toBeNull()
    expect(advanceDraftAdvice(null, look({ queueId: 450 }), START)).toBeNull()
  })

  it('scores only the last visible pre-lock estimate even when both candidates were known', () => {
    const before = {
      championId: 64,
      source: 'mixed' as const,
      probability: 0.41,
      originalProbability: 0.37,
      runnerUp: 0.22
    }
    const after = { championId: 4, source: 'locked' as const, probability: 0.83 }
    const [, locked] = walk([
      look({ gameId: 77, pickTurn: true, enemyPicks: [4, 64], opponent: before }),
      look({ gameId: 77, ownPick: 103, enemyPicks: [4, 64, 54, 202, 111], opponent: after })
    ])
    const advice = sanitizeDraftAdviceSnapshot(JSON.parse(JSON.stringify(locked)))!
    expect(advice.opponent).toEqual({ atLock: before, final: after })
    const record = {
      id: 1,
      gameId: 77,
      queueId: 420,
      createdAt: START,
      status: 'done' as const,
      advice,
      outcome: readDraftOutcome(finishedGame(), 'me')
    }
    expect(trustedLockGuess(record)).toEqual(before)
    expect(trustedLockGuess({ ...record, gameId: 78 })).toBeNull()
    expect(trustedLockGuess({ ...record, completedAt: START + 500 })).toBeNull()
    expect(
      trustedLockGuess({ ...record, outcome: { ...record.outcome!, endedAt: START + 1000 } })
    ).toBeNull()
    const switched = advanceDraftAdvice(
      advice,
      look({ gameId: 78, ownPick: 103, enemyPicks: [4], opponent: after }),
      START + 2000
    )!
    expect(switched.opponent.atLock).toBeNull()
    expect(mergeDraftAdvice(advice, switched)).toEqual(switched)
  })

  it('never reconstructs an estimate from a cleared, late or different-role frame', () => {
    const opponent = { championId: 84, source: 'mixed' as const, probability: 0.52 }
    const turn = look({ pickTurn: true, enemyPicks: [84], opponent })
    const locked = look({ ownPick: 103, enemyPicks: [84], opponent })
    for (const frames of [
      [locked],
      [turn, { ...turn, opponent: null }, locked],
      [{ ...turn, role: 'top' as const }, locked],
      [{ ...turn, opponent: null }, locked]
    ]) {
      const last = walk(frames).at(-1)!
      expect(last.opponent).toEqual({ atLock: null, final: opponent })
    }
  })
})

describe('nothing but champion ids and fixed codes is stored', () => {
  it('drops names, player ids and every field it does not know', () => {
    const stored = sanitizeDraftAdviceSnapshot({
      v: 1,
      queueId: 710,
      mode: 'scouted',
      role: 'TOP',
      gameId: 5_123_456_789,
      puuid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      population: {
        region: 'na',
        tier: 'gold',
        bracket: 'all',
        laneRegion: 'Player Name#TAG',
        lanePatch: '16.23',
        matchupPatch: 'somebody@example',
        pooledPatch: null
      },
      statistics: { lanes: 'ready', matchups: 'whatever' },
      linked: { accounts: 2, games: 86, names: ['Other#NA1'] },
      ban: {
        turnAt: START,
        atTurn: [
          {
            championId: 13,
            reason: 'scout',
            score: 0.4,
            player: { puuid: 'enemy-puuid', name: 'Enemy#NA1' },
            otherPlayers: [{ puuid: 'another-enemy' }]
          },
          { championId: 'Enemy#NA1', reason: 'lane', score: 1 }
        ],
        final: null,
        own: [13, 'x', -4],
        done: true
      },
      pick: {
        atTurn: [{ championId: 103, kind: 'own', score: null, name: 'Ahri' }],
        own: 103,
        lockedAt: START
      },
      opponent: {
        atLock: { championId: 105, source: 'client', probability: 2, puuid: 'enemy-puuid' },
        final: { championId: 0, source: 'client', probability: 1 }
      },
      enemyPicks: [105, 'enemy-puuid', 24],
      allBans: [1, 2]
    })!
    const text = JSON.stringify(stored)
    for (const leak of ['puuid', 'Enemy', 'Other#NA1', 'Player Name', 'example', 'Ahri', 'aaaa'])
      expect(text).not.toContain(leak)
    expect(stored).toMatchObject({
      queueId: 710,
      mode: 'scouted',
      role: 'top',
      gameId: 5_123_456_789,
      population: { region: 'na', laneRegion: null, lanePatch: '16.23', matchupPatch: null },
      statistics: { lanes: 'ready', matchups: 'none' },
      linked: { accounts: 2, games: 86 },
      ban: { atTurn: [{ championId: 13, reason: 'scout', score: 0.4 }], own: [13], done: true },
      opponent: { atLock: { championId: 105, source: 'client', probability: 1 }, final: null },
      enemyPicks: [105, 24]
    })
  })

  it('refuses what is not a record of a supported champion select', () => {
    expect(sanitizeDraftAdviceSnapshot(null)).toBeNull()
    expect(sanitizeDraftAdviceSnapshot({ queueId: 450, mode: 'blind' })).toBeNull()
    expect(sanitizeDraftAdviceSnapshot({ queueId: 420, mode: 'anything' })).toBeNull()
  })

  it('never mistakes a malformed adjusted confidence for a raw prediction', () => {
    const guess = { championId: 4, source: 'mixed', probability: 0.67 }
    for (const invalid of [{ originalProbability: 0.23 }, { runnerUp: 0.8 }, { runnerUp: 0.35 }]) {
      const snapshot = sanitizeDraftAdviceSnapshot({
        queueId: 420,
        mode: 'blind',
        opponent: { atLock: { ...guess, ...invalid }, final: guess }
      })
      expect(snapshot?.opponent).toEqual({ atLock: null, final: guess })
    }
  })

  it('keeps the summary for other windows to three cards of ids and numbers', () => {
    const summary = sanitizeDraftAdviceSummary({
      queueId: 420,
      mode: 'blind',
      role: 'middle',
      banState: 'active',
      bans: [1, 2, 3, 4].map((championId) => ({
        championId,
        reason: 'lane',
        laneShare: 0.1,
        winRate: 7,
        name: 'x'
      })),
      picks: [
        {
          championId: 103,
          kind: 'own',
          ranked: true,
          outlook: 'favorable',
          versus: { championId: 4, winRate: 0.51, games: 2509, player: 'Enemy#NA1' }
        }
      ],
      ownPick: 0,
      opponents: [
        { championId: 4, probability: 0.9, puuid: 'enemy' },
        { championId: 84, probability: 0.1 },
        { championId: 61, probability: 0.1 }
      ],
      opponentSource: 'locked',
      statistics: 'ready'
    })!
    expect(summary.bans).toHaveLength(3)
    expect(summary.bans![0]).toEqual({
      championId: 1,
      reason: 'lane',
      laneShare: 0.1,
      winRate: null
    })
    expect(summary.picks[0].versus).toEqual({ championId: 4, winRate: 0.51, games: 2509 })
    expect(summary.opponents.map((row) => row.championId)).toEqual([4, 84])
    expect(JSON.stringify(summary)).not.toMatch(/Enemy|puuid|enemy/)
  })
})

const player = (
  puuid: string,
  teamId: number,
  teamPosition: string,
  championId: number,
  win: boolean
) => ({ puuid, teamId, teamPosition, championId, win, gameEndedInEarlySurrender: false })

const finishedGame = (values: Record<string, unknown> = {}) => ({
  gameId: 77,
  queueId: 420,
  gameCreation: START + 6 * 60_000,
  endOfGameResult: 'GameComplete',
  participants: [
    player('me', 100, 'MIDDLE', 103, true),
    player('a', 100, 'TOP', 24, true),
    player('b', 200, 'TOP', 54, false),
    player('c', 200, 'JUNGLE', 64, false),
    player('d', 200, 'MIDDLE', 4, false),
    player('e', 200, 'BOTTOM', 202, false),
    player('f', 200, 'UTILITY', 111, false)
  ],
  ...values
})

describe('what match history says about the game', () => {
  it('finds the result and the opposing champion with my own team position', () => {
    expect(readDraftOutcome(finishedGame(), 'me')).toEqual({
      result: 'win',
      ownChampionId: 103,
      playedRole: 'middle',
      laneOpponentChampionId: 4,
      enemyChampionIds: [54, 64, 4, 202, 111]
    })
  })

  it('calls a remake a remake whatever the win flag says', () => {
    const game = finishedGame()
    game.participants[2].gameEndedInEarlySurrender = true
    expect(readDraftOutcome(game, 'me')?.result).toBe('remake')
    expect(
      readDraftOutcome(finishedGame({ endOfGameResult: 'Abort_Unexpected' }), 'me')?.result
    ).toBe('remake')
  })

  it('names no lane opponent when the positions do not single one out', () => {
    const game = finishedGame()
    game.participants[4].teamPosition = ''
    expect(readDraftOutcome(game, 'me')).toMatchObject({
      result: 'win',
      laneOpponentChampionId: null
    })
    game.participants[4].teamPosition = 'MIDDLE'
    game.participants[5].teamPosition = 'MIDDLE'
    expect(readDraftOutcome(game, 'me')?.laneOpponentChampionId).toBeNull()
    // The client's own list names only the account itself: a result, nobody else.
    const ownOnly = finishedGame({ participants: [player('me', 100, '', 103, false)] })
    expect(readDraftOutcome(ownOnly, 'me')).toMatchObject({
      result: 'loss',
      playedRole: null,
      laneOpponentChampionId: null,
      enemyChampionIds: []
    })
  })

  it('reads nothing from a game the account was not in', () => {
    expect(readDraftOutcome(finishedGame(), 'stranger')).toBeNull()
    expect(readDraftOutcome(null, 'me')).toBeNull()
  })

  it('does not treat a hidden identifier as my account or a duplicate enemy seat', () => {
    const hidden = '00000000-0000-0000-0000-000000000000'
    const game = finishedGame()
    game.participants[2].puuid = hidden
    expect(readDraftOutcome(game, hidden)).toBeNull()
    game.participants[4].puuid = hidden
    expect(readDraftOutcome(game, 'me')?.laneOpponentChampionId).toBe(4)
  })

  it('does not turn a missing team or an ambiguous roster into a lane opponent', () => {
    const examples = [
      finishedGame(),
      finishedGame(),
      finishedGame(),
      finishedGame(),
      finishedGame()
    ]
    examples[0].participants[0].teamId = 0
    examples[1].participants[1].teamPosition = 'MIDDLE'
    examples[2].participants[2].puuid = 'd'
    examples[3].participants[2].championId = 4
    examples[4].participants.push(player('extra', 200, 'BOTTOM', 222, false))
    for (const game of examples)
      expect(readDraftOutcome(game, 'me')).toMatchObject({
        result: 'win',
        laneOpponentChampionId: null
      })
  })

  it('uses the server finish or the actual start plus seconds, and never counts a brief incomplete game as a win', () => {
    const start = START + 7 * 60_000
    const end = start + 1_801_000
    const game = finishedGame({
      gameDuration: 1800,
      gameStartTimestamp: start,
      gameEndTimestamp: end
    })
    expect(readDraftOutcome(game, 'me')?.endedAt).toBe(end)
    expect(draftGameEndedAt({ ...game, gameEndTimestamp: undefined })).toBe(start + 1_800_000)
    expect(
      draftGameEndedAt({ ...game, gameEndTimestamp: undefined, gameStartTimestamp: undefined })
    ).toBe(game.gameCreation + 1_800_000)
    expect(draftGameEndedAt(finishedGame())).toBeNull()
    expect(readDraftOutcome(finishedGame({ gameDuration: 120 }), 'me')).toBeNull()
    expect(
      readDraftOutcome(
        finishedGame({ gameDuration: 120, endOfGameResult: 'Abort_Unexpected' }),
        'me'
      )?.result
    ).toBe('remake')
  })

  it('accepts a known trade by game id but rejects stale ownership, conflicts and ambiguous fallback matches', () => {
    const id = { gameId: 77, queueId: 420, createdAt: START, ownPick: 238 }
    const missing = { ...id, gameId: null, ownPick: 103 }
    const game = finishedGame()
    expect(matchDraftGame(id, [game], 'me')).toBe(game)
    expect(matchDraftGame(id, [game], 'not-seated')).toBeNull()
    expect(matchDraftGame(id, [game, { ...game, queueId: 440 }], 'me')).toBeNull()
    expect(matchDraftGame(missing, [game], 'me', { before: game.gameCreation })).toBeNull()
    expect(matchDraftGame(missing, [{ ...game, gameId: 0 }], 'me')).toBeNull()
    const duplicate = { ...game, participants: game.participants.concat(game.participants[0]) }
    expect(matchDraftGame(id, [duplicate], 'me')).toBeNull()
    expect(matchDraftGame(missing, [duplicate], 'me')).toBeNull()
  })

  it('finds the game by its id, or by the queue, the minutes after the select and my champion', () => {
    const games = [
      finishedGame({ gameId: 70, gameCreation: START - 3_600_000 }),
      finishedGame(),
      finishedGame({ gameId: 78, queueId: 440 })
    ]
    const record = { gameId: null, queueId: 420, createdAt: START, ownPick: 103 }
    expect(matchDraftGame({ ...record, gameId: 70 }, games, 'me')?.gameId).toBe(70)
    expect(matchDraftGame({ ...record, gameId: 999 }, games, 'me')).toBeNull()
    expect(matchDraftGame(record, games, 'me')?.gameId).toBe(77)
    // Another champion, or two games that both fit: not this select's game.
    expect(matchDraftGame({ ...record, ownPick: 238 }, games, 'me')).toBeNull()
    expect(matchDraftGame(record, [...games, finishedGame({ gameId: 79 })], 'me')).toBeNull()
    expect(matchDraftGame({ ...record, ownPick: 0 }, games, 'me')).toBeNull()
  })

  it('lets a select without an id claim neither a later select’s game nor one already held', () => {
    const games = [finishedGame()]
    const record = { gameId: null, queueId: 420, createdAt: START, ownPick: 103 }
    // The game was created six minutes after this select began.
    expect(matchDraftGame(record, games, 'me', { before: START + 8 * 60_000 })?.gameId).toBe(77)
    // A later select of the same account began before the game was created: it is that one's.
    expect(matchDraftGame(record, games, 'me', { before: START + 4 * 60_000 })).toBeNull()
    expect(matchDraftGame(record, games, 'me', { taken: new Set([77]) })).toBeNull()
    // A select that knows its game id keeps it, whatever the others hold.
    expect(
      matchDraftGame({ ...record, gameId: 77 }, games, 'me', { before: START, taken: new Set() })
        ?.gameId
    ).toBe(77)
  })
})

describe('several bans of my own (a Clash captain)', () => {
  const clash = (values: Partial<DraftAdviceLook>) =>
    look({ queueId: 700, mode: 'scouted', ...values })

  it('keeps, for each of my bans, the cards that were on screen right before it', () => {
    const history = walk([
      clash({ banTurn: true, bansShown: bans(13, 105, 238) }),
      // My first ban is in; the list moves on while the other side bans.
      clash({ ownBans: [13], bansShown: bans(105, 238) }),
      clash({ banTurn: true, ownBans: [13], bansShown: bans(105, 7) }),
      clash({ ownBans: [13, 105], bansShown: bans(7, 238) }),
      clash({ banTurn: true, ownBans: [13, 105], bansShown: bans(7) }),
      clash({ banDone: true, ownBans: [13, 105, 7] })
    ])
    const last = history.at(-1)!
    expect(last.ban.own).toEqual([13, 105, 7])
    expect(last.ban.ownSeen.map(idsOf)).toEqual([[13, 105, 238], [105, 7], [7]])
    // The list of the first turn stays what it was; the last one is the one before the last ban.
    expect(idsOf(last.ban.atTurn)).toEqual([13, 105, 238])
    expect(idsOf(last.ban.final)).toEqual([7])
    expect(history[1].ban.ownSeen.map(idsOf)).toEqual([[13, 105, 238]])
  })

  it('invents no list for a ban that was already in when the record began', () => {
    const [late] = walk([clash({ ownBans: [13], bansShown: bans(105) })])
    expect(late.ban).toMatchObject({ own: [13], ownSeen: [null] })
  })
})

describe('what I was showing when my pick turn began', () => {
  it('is kept with the cards of that moment, and the card it put there is marked', () => {
    const shown = [{ championId: 4, kind: 'shown' as const, score: null }, ...picks(238, 103, 517)]
    const history = walk([
      look({ banDone: true, pickTurn: true, showing: 4, picksShown: shown }),
      look({ banDone: true, pickTurn: true, showing: 238, picksShown: picks(238, 103, 517) }),
      look({ banDone: true, ownPick: 238 })
    ])
    expect(history[2].pick).toMatchObject({ showingAtTurn: 4, own: 238 })
    expect(history[2].pick.atTurn?.[0]).toEqual({ championId: 4, kind: 'shown', score: null })
    expect(idsOf(history[2].pick.final)).toEqual([238, 103, 517])
  })
})

describe('a select taken up again (reconnect, app restart, window reload)', () => {
  /** A select recorded from its start: ban turn, own ban, pick turn, lock with a guess. */
  const recorded = () =>
    walk([
      look({ banTurn: true, bansShown: null }),
      look({ banTurn: true, bansShown: bans(4, 84, 55) }),
      look({ banTurn: true, bansShown: bans(4, 5, 55) }),
      look({ banDone: true, ownBans: [5], allBans: [5, 9] }),
      look({
        banDone: true,
        pickTurn: true,
        showing: 103,
        picksShown: picks(103, 238),
        ownBans: [5],
        enemyPicks: [84],
        opponent: { championId: 84, source: 'mixed', probability: 0.5 },
        allBans: [5, 9]
      }),
      look({
        banDone: true,
        ownPick: 103,
        ownBans: [5],
        enemyPicks: [84],
        allBans: [5, 9],
        opponent: { championId: 84, source: 'mixed', probability: 0.5 }
      })
    ]).at(-1)!

  /** What a window that has just started sees: only how things stand now. */
  const fresh = (values: Partial<DraftAdviceLook> = {}) =>
    advanceDraftAdvice(
      null,
      look({
        banDone: true,
        ownBans: [5],
        ownPick: 103,
        enemyPicks: [84, 4, 62],
        allBans: [5, 9, 11],
        opponent: { championId: 4, source: 'locked', probability: 0.95 },
        ...values
      }),
      START + 600_000
    )!

  it('keeps what was fixed before and takes what is newer', () => {
    const stored = recorded()
    // The fresh record alone has lost every list.
    expect(fresh().ban).toMatchObject({ turnAt: null, atTurn: null, final: null, ownSeen: [null] })
    const merged = mergeDraftAdvice(stored, fresh())
    expect(merged.ban).toMatchObject({ turnAt: START, atTurnDelayMs: 1000, own: [5], done: true })
    expect(idsOf(merged.ban.atTurn)).toEqual([4, 84, 55])
    expect(idsOf(merged.ban.final)).toEqual([4, 5, 55])
    expect(merged.ban.ownSeen.map(idsOf)).toEqual([[4, 5, 55]])
    expect(merged.pick).toMatchObject({
      turnAt: START + 4000,
      showingAtTurn: 103,
      own: 103,
      lockedAt: START + 5000
    })
    expect(idsOf(merged.pick.atTurn)).toEqual([103, 238])
    expect(merged.opponent).toEqual({
      atLock: { championId: 84, source: 'mixed', probability: 0.5 },
      final: { championId: 4, source: 'locked', probability: 0.95 }
    })
    expect(merged.enemyPicks).toEqual([84, 4, 62])
    expect(merged.allBans).toEqual([5, 9, 11])
    // Merging what is already merged changes nothing.
    expect(mergeDraftAdvice(merged, fresh())).toEqual(merged)
    expect(mergeDraftAdvice(null, fresh())).toEqual(fresh())
  })

  it('remembers that nobody could be guessed at my lock', () => {
    const stored = walk([
      look({ pickTurn: true, picksShown: picks(103) }),
      look({ ownPick: 103 })
    ])[1]
    expect(stored.opponent.atLock).toBeNull()
    const merged = mergeDraftAdvice(stored, fresh())
    expect(merged.opponent.atLock).toBeNull()
    expect(merged.opponent.final).toMatchObject({ championId: 4 })
  })

  it('keeps the original pick and list frozen through a missing lock and a trade', () => {
    const stored = recorded()
    const transient = advanceDraftAdvice(
      stored,
      look({ pickTurn: true, picksShown: picks(61) }),
      START + 9000
    )!
    expect(transient.pick).toEqual(stored.pick)
    const incoming = fresh({ ownPick: 61 })
    const merged = mergeDraftAdvice(stored, incoming)
    expect(merged.pick).toMatchObject({ own: 61, atLock: { championId: 103, role: 'middle' } })
    expect(merged.pick.final).toEqual(stored.pick.final)
    const legacy = structuredClone(stored)
    delete legacy.pick.atLock
    expect(mergeDraftAdvice(legacy, incoming).pick.atLock).toBeUndefined()
    expect(isSameDraft(stored, fresh({ ownPick: 0 }))).toBe(false)
  })

  it('takes the list of my turn from the new record when none was stored yet', () => {
    const stored = walk([look({ banTurn: true, bansShown: null })])[0]
    const incoming = advanceDraftAdvice(
      null,
      look({ banTurn: true, bansShown: bans(7, 8) }),
      START + 9000
    )!
    const merged = mergeDraftAdvice(stored, incoming)
    // The turn began when the first record saw it begin; the list came nine seconds later.
    expect(merged.ban).toMatchObject({ turnAt: START, atTurnDelayMs: 9000 })
    expect(idsOf(merged.ban.atTurn)).toEqual([7, 8])
  })

  it('tells another select apart from the same one continued', () => {
    const stored = recorded()
    expect(isSameDraft(stored, fresh())).toBe(true)
    // Bans and locked champions never go away within one champion select.
    expect(isSameDraft(stored, fresh({ allBans: [9, 11] }))).toBe(false)
    expect(isSameDraft(stored, fresh({ enemyPicks: [4, 62] }))).toBe(false)
    expect(isSameDraft(stored, fresh({ ownBans: [] }))).toBe(false)
    expect(isSameDraft(stored, fresh({ queueId: 440 }))).toBe(false)
  })
})

describe('manual choices shared between windows', () => {
  it('shares the real session id, falling back to a positive game id or an unknown select', () => {
    expect(draftKeyForSession(420, { id: '  draft-7 ', gameId: 45 })).toBe('420:draft-7')
    expect(draftKeyForSession(710, { id: ' 000 ', gameId: 45 })).toBe('710:45')
    expect(
      draftKeyForSession(710, { id: '00000000-0000-0000-0000-000000000000', gameId: 45 })
    ).toBe('710:45')
    expect(draftKeyForSession(700, { id: ' ', gameId: -1 })).toBe('700:0')
    expect(draftKeyForSession(440, null)).toBe('440:0')
  })
  it('passes a lane, a locked champion or a seat, and a pool of champions', () => {
    expect(
      sanitizeDraftManualChoices('420:draft-101', {
        role: 'TOP',
        opponent: 'champion:103',
        pool: [103, 'x', 238, 103]
      })
    ).toEqual({
      draftKey: '420:draft-101',
      role: 'top',
      opponent: 'champion:103',
      pool: [103, 238]
    })
    expect(
      sanitizeDraftManualChoices('710:draft-7', { role: null, opponent: 'cell:7', pool: null })
    ).toEqual({ draftKey: '710:draft-7', role: null, opponent: 'cell:7', pool: null })
  })

  it('never passes a player id, and nothing without a champion select to belong to', () => {
    for (const opponent of ['player-7', '11111111-2222-3333-4444-555555555555', 'cell:x', 7])
      expect(
        sanitizeDraftManualChoices('710:draft-7', { role: 'middle', opponent, pool: [] })
      ).toEqual({ draftKey: '710:draft-7', role: 'middle', opponent: null, pool: [] })
    expect(sanitizeDraftManualChoices('', { role: 'middle' })).toBeNull()
    expect(sanitizeDraftManualChoices('710:draft-7', null)).toBeNull()
  })
})
