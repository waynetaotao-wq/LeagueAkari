import { SPECIALISTS, type SpecialistRiotId, specialistFor } from '@shared/shards/specialist-builds'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  ACCOUNT_MEMORY_FILE,
  AccountMemory,
  type AccountReading,
  type KnownAccount,
  type NameAnswers,
  accountName,
  advance,
  knownRiotIds
} from './account-memory'
import * as records from './records'

const ZED = specialistFor(238)!
const ADDED = specialistFor(61)!
// The identifiers the stand-in source gives for the two accounts. Tests never hold real ones.
const idOf = (specialist: typeof ZED) => `id-of-${specialist.championId}`
const ID = idOf(ADDED)
// A fixed "now" for the readings: 2026-12-12 22:00 UTC.
const NOW = 1797112800

function testIdentity() {
  vi.spyOn(records, 'isSpecialist').mockImplementation(
    (specialist, source, value) => source === 'deeplol' && value === idOf(specialist)
  )
}
function clock(seconds = NOW) {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(seconds * 1000)
}
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const REGISTRY = { gameName: ADDED.gameName, tagLine: ADDED.tagLine }
const AFTER = { gameName: 'After', tagLine: 'new' }
const THIRD = { gameName: 'Again', tagLine: 'n3' }

// What a source answered in one reading.
/** It answered to `name` with the account, after saying of `refused` that they are not it. */
const yes = (name: SpecialistRiotId, ...refused: NameAnswers['refused']): NameAnswers => ({
  confirmed: name,
  refused,
  complete: true
})
/** It answered for everything it was asked, and none is the account. */
const no = (...refused: NameAnswers['refused']): NameAnswers => ({ refused, complete: true })
/** It was down, slow or cut off: `refused` is what it had said before that. */
const failed = (...refused: NameAnswers['refused']): NameAnswers => ({ refused, complete: false })
const nobody = (name: SpecialistRiotId) => ({ ...name, taken: false })
const stranger = (name: SpecialistRiotId) => ({ ...name, taken: true })
const reading = (over: Partial<AccountReading>, at = NOW): AccountReading => ({
  at,
  id: ID,
  deeplol: failed(),
  opgg: failed(),
  ...over
})
// A Riot ID a source answered to: first at `since`, last at `at`.
const answered = (name: SpecialistRiotId, at: number, since = at) => ({ ...name, since, at })
const carried = (name: SpecialistRiotId, at: number) => ({ ...name, at })
/** Several readings in a row, each a minute after the one before. */
const after = (known: KnownAccount, ...readings: Partial<AccountReading>[]) =>
  readings.reduce<KnownAccount>(
    (state, next, i) => advance(ADDED, state, reading(next, NOW + i * 60)),
    known
  )

describe('which Riot IDs are asked for, and what the account is called', () => {
  it('asks for the registry’s Riot ID alone while nothing else is known, or nothing differs', () => {
    expect(knownRiotIds(ADDED, {})).toEqual([REGISTRY])
    const same: KnownAccount = {
      confirmed: answered(REGISTRY, 200),
      seen: carried(REGISTRY, 100)
    }
    expect(knownRiotIds(ADDED, same)).toEqual([REGISTRY])
    expect(accountName(ADDED, {})).toEqual({})
    expect(accountName(ADDED, same)).toEqual({})
  })

  it('asks first for the later of the two: the newest game under one against the first answer of the other', () => {
    // The Riot ID first answered (300) after the newest game under the other one (200).
    expect(
      knownRiotIds(ADDED, { confirmed: answered(AFTER, 300), seen: carried(THIRD, 200) })
    ).toEqual([AFTER, THIRD, REGISTRY])
    // A game was played under the other one (200) after this one first answered (100), however
    // often it has answered since (900).
    expect(
      knownRiotIds(ADDED, { confirmed: answered(AFTER, 900, 100), seen: carried(THIRD, 200) })
    ).toEqual([THIRD, AFTER, REGISTRY])
  })

  it('calls the account what a source answered to, never what a record carried', () => {
    expect(accountName(ADDED, { confirmed: answered(AFTER, 300) })).toEqual({ account: AFTER })
    // The newest record carries another Riot ID, and a newer one at that: it is asked for
    // first, but nothing has confirmed that the account still goes by it.
    const unconfirmed: KnownAccount = {
      confirmed: answered(REGISTRY, 100),
      seen: carried(AFTER, 200)
    }
    expect(knownRiotIds(ADDED, unconfirmed)).toEqual([AFTER, REGISTRY])
    expect(accountName(ADDED, unconfirmed)).toEqual({})
    expect(accountName(ADDED, { seen: carried(AFTER, 200) })).toEqual({})
    // Nothing names it: that outweighs whatever else is held.
    expect(accountName(ADDED, { unnamed: true, seen: carried(AFTER, 200) })).toEqual({
      unnamed: true
    })
  })

  it('compares Riot IDs as written and never asks for one that cannot be a Riot ID', () => {
    const spaced = { gameName: ADDED.gameName + ' ', tagLine: ADDED.tagLine }
    expect(knownRiotIds(ADDED, { seen: carried(spaced, 5) })).toEqual([spaced, REGISTRY])
    expect(accountName(ADDED, { confirmed: answered(spaced, 5) })).toEqual({ account: spaced })
    for (const [gameName, tagLine] of [
      ['', 'tag'],
      ['name', ''],
      ['na#me', 'tag'],
      ['name', 'ta\ng'],
      ['x'.repeat(49), 'tag']
    ]) {
      const bad = { gameName, tagLine }
      expect(knownRiotIds(ADDED, { seen: carried(bad, 5), confirmed: answered(bad, 5) })).toEqual([
        REGISTRY
      ])
      expect(accountName(ADDED, { confirmed: answered(bad, 5) })).toEqual({})
    }
  })
})

describe('what follows from a reading', () => {
  it('keeps nothing about an account whose identifier it does not know', () => {
    testIdentity()
    const told = {
      seen: carried(AFTER, NOW - 100),
      deeplol: no(nobody(REGISTRY)),
      opgg: yes(AFTER)
    }
    expect(advance(ADDED, {}, reading({ ...told, id: undefined }))).toEqual({})
    // An identifier that is not the pinned account's is none, another specialist's included.
    expect(advance(ADDED, {}, reading({ ...told, id: 'somebody-else' }))).toEqual({})
    expect(advance(ADDED, {}, reading({ ...told, id: idOf(ZED) }))).toEqual({})
    // One that was held but is not the pinned account's (any more) is none either.
    expect(
      advance(ADDED, { id: 'somebody-else', unnamed: true }, reading({ id: undefined }))
    ).toEqual({})
    // The remembered one stays when a reading found none.
    expect(advance(ADDED, { id: ID }, reading({ id: undefined }))).toEqual({ id: ID })
  })

  it('an account that did not change its name: confirmed under the registry’s Riot ID', () => {
    testIdentity()
    const known = after(
      {},
      { seen: carried(REGISTRY, NOW - 900), deeplol: yes(REGISTRY), opgg: yes(REGISTRY) },
      { deeplol: yes(REGISTRY), opgg: yes(REGISTRY) }
    )
    expect(known).toEqual({
      id: ID,
      confirmed: answered(REGISTRY, NOW + 60, NOW),
      seen: carried(REGISTRY, NOW - 900)
    })
    expect(accountName(ADDED, known)).toEqual({})
    expect(knownRiotIds(ADDED, known)).toEqual([REGISTRY])
  })

  it('renamed and played: named by its new Riot ID in the reading that finds the game', () => {
    testIdentity()
    const before: KnownAccount = {
      id: ID,
      confirmed: answered(REGISTRY, NOW - 3600),
      seen: carried(REGISTRY, NOW - 7200)
    }
    // Both sources know nobody under the registry's Riot ID. The new game carries another one,
    // and the account answers to it on both.
    const known = advance(
      ADDED,
      before,
      reading({
        seen: carried(AFTER, NOW - 600),
        deeplol: yes(AFTER, nobody(REGISTRY)),
        opgg: yes(AFTER, nobody(REGISTRY))
      })
    )
    expect(known).toEqual({
      id: ID,
      confirmed: answered(AFTER, NOW),
      seen: carried(AFTER, NOW - 600),
      gone: [{ ...REGISTRY, at: NOW }]
    })
    expect(accountName(ADDED, known)).toEqual({ account: AFTER })
    expect(knownRiotIds(ADDED, known)).toEqual([AFTER, REGISTRY])
    // One source is enough to name it: the other does not know the new Riot ID yet.
    for (const told of [
      { deeplol: no(nobody(REGISTRY), nobody(AFTER)), opgg: yes(AFTER, nobody(REGISTRY)) },
      { deeplol: yes(AFTER, nobody(REGISTRY)), opgg: no(nobody(REGISTRY), nobody(AFTER)) },
      { deeplol: yes(AFTER, nobody(REGISTRY)), opgg: failed() }
    ])
      expect(
        accountName(
          ADDED,
          advance(ADDED, before, reading({ seen: carried(AFTER, NOW - 600), ...told }))
        )
      ).toEqual({ account: AFTER })
  })

  it('renamed and not played since: named by nobody once both sources say so, and by its new Riot ID once a source answers to it', () => {
    testIdentity()
    const before: KnownAccount = {
      id: ID,
      confirmed: answered(REGISTRY, NOW - 3600),
      seen: carried(REGISTRY, NOW - 7200)
    }
    const told = { deeplol: no(nobody(REGISTRY)), opgg: no(nobody(REGISTRY)) }
    let known = advance(ADDED, before, reading(told))
    expect(known).toEqual({ id: ID, gone: [{ ...REGISTRY, at: NOW }], unnamed: true })
    expect(accountName(ADDED, known)).toEqual({ unnamed: true })
    // The registry's Riot ID is still asked for: that is how a release that names the account
    // again, or the account taking the name back, is noticed.
    expect(knownRiotIds(ADDED, known)).toEqual([REGISTRY])
    // The same answers again, and a reading in which a source failed, change nothing.
    known = after(known, told, { deeplol: no(nobody(REGISTRY)), opgg: failed() }, {})
    expect(accountName(ADDED, known)).toEqual({ unnamed: true })
    // A game under a new Riot ID that neither source knows yet: a name to ask for, not to show.
    known = advance(
      ADDED,
      known,
      reading(
        {
          seen: carried(AFTER, NOW + 900),
          deeplol: no(nobody(REGISTRY), nobody(AFTER)),
          opgg: no(nobody(REGISTRY), nobody(AFTER))
        },
        NOW + 3600
      )
    )
    expect(known.seen).toEqual(carried(AFTER, NOW + 900))
    expect(knownRiotIds(ADDED, known)).toEqual([AFTER, REGISTRY])
    expect(accountName(ADDED, known)).toEqual({ unnamed: true })
    // A source answers to it.
    known = advance(
      ADDED,
      known,
      reading({ deeplol: no(nobody(AFTER), nobody(REGISTRY)), opgg: yes(AFTER) }, NOW + 3660)
    )
    expect(accountName(ADDED, known)).toEqual({ account: AFTER })
    expect(known.unnamed).toBeUndefined()
  })

  it('one source’s "no" does not outweigh the other’s pin-checked "yes" in the same reading', () => {
    testIdentity()
    const followed: KnownAccount = {
      id: ID,
      confirmed: answered(AFTER, NOW - 3600),
      seen: carried(AFTER, NOW - 7200),
      gone: [{ ...REGISTRY, at: NOW - 3600 }]
    }
    // DEEPLOL knows nobody under the Riot ID the account is followed under, or even answers with
    // another account, while OP.GG lists the account under it.
    for (const refusal of [nobody(AFTER), stranger(AFTER)]) {
      const known = advance(
        ADDED,
        followed,
        reading({ deeplol: no(refusal, nobody(REGISTRY)), opgg: yes(AFTER) })
      )
      expect(accountName(ADDED, known)).toEqual({ account: AFTER })
      expect(knownRiotIds(ADDED, known)).toEqual([AFTER, REGISTRY])
      // Nothing new has gone: only the Riot ID that had gone before, refused once more.
      expect(known.gone).toEqual([{ ...REGISTRY, at: NOW }])
      // And nothing that was held about the name was touched: it answers since when it did,
      // and the record that carries it is still the newest.
      expect(known.confirmed).toEqual(answered(AFTER, NOW, NOW - 3600))
      expect(known.seen).toEqual(carried(AFTER, NOW - 7200))
    }
    // The same for the registry's Riot ID of an account that never changed its name.
    const plain: KnownAccount = { id: ID, confirmed: answered(REGISTRY, NOW - 3600) }
    const known = advance(
      ADDED,
      plain,
      reading({ deeplol: no(nobody(REGISTRY)), opgg: yes(REGISTRY) })
    )
    expect(accountName(ADDED, known)).toEqual({})
    expect(known.gone).toBeUndefined()
    expect(known.unnamed).toBeUndefined()
  })

  it('one source’s "no" alone settles nothing while the other did not answer', () => {
    testIdentity()
    const followed: KnownAccount = {
      id: ID,
      confirmed: answered(AFTER, NOW - 3600),
      seen: carried(AFTER, NOW - 7200)
    }
    for (const told of [
      { deeplol: no(nobody(AFTER), nobody(REGISTRY)), opgg: failed() },
      { deeplol: failed(), opgg: no(nobody(AFTER), nobody(REGISTRY)) },
      // The other source said so of another Riot ID only, before it failed.
      { deeplol: no(nobody(AFTER), nobody(REGISTRY)), opgg: failed(nobody(REGISTRY)) },
      { deeplol: failed(), opgg: failed() }
    ]) {
      const known = advance(ADDED, followed, reading(told))
      expect(accountName(ADDED, known)).toEqual({ account: AFTER })
      expect(knownRiotIds(ADDED, known)).toEqual([AFTER, REGISTRY])
      expect(known.unnamed).toBeUndefined()
      expect(known.gone).toBeUndefined()
    }
    // And an account that is named by nobody stays so through such readings.
    const unnamed: KnownAccount = { id: ID, unnamed: true }
    expect(advance(ADDED, unnamed, reading({ deeplol: failed(), opgg: failed() })).unnamed).toBe(
      true
    )
    // Both did say it of the Riot ID the account answered to, though one of them failed on
    // another question afterwards: that Riot ID has gone, and with it the account's name.
    const said = advance(
      ADDED,
      followed,
      reading({ deeplol: no(nobody(AFTER), nobody(REGISTRY)), opgg: failed(nobody(AFTER)) })
    )
    expect(said).toEqual({ id: ID, gone: [{ ...AFTER, at: NOW }], unnamed: true })
  })

  it('lets go of a Riot ID the account answered to once both sources know nobody under it', () => {
    testIdentity()
    const followed: KnownAccount = {
      id: ID,
      confirmed: answered(AFTER, NOW - 3600),
      seen: carried(AFTER, NOW - 7200)
    }
    // Renamed once more, not played yet: nobody goes by either Riot ID on either source.
    const told = {
      deeplol: no(nobody(AFTER), nobody(REGISTRY)),
      opgg: no(nobody(AFTER), nobody(REGISTRY))
    }
    const known = advance(ADDED, followed, reading({ ...told, seen: carried(AFTER, NOW - 7200) }))
    // It is not shown, linked or asked for any more, and the same old record does not bring it back.
    expect(known).toEqual({ id: ID, gone: [{ ...AFTER, at: NOW }], unnamed: true })
    expect(accountName(ADDED, known)).toEqual({ unnamed: true })
    expect(knownRiotIds(ADDED, known)).toEqual([REGISTRY])
    const again = advance(
      ADDED,
      known,
      reading(
        {
          seen: carried(AFTER, NOW - 7200),
          deeplol: no(nobody(REGISTRY)),
          opgg: no(nobody(REGISTRY))
        },
        NOW + 60
      )
    )
    expect(again.seen).toBeUndefined()
    expect(knownRiotIds(ADDED, again)).toEqual([REGISTRY])
  })

  it('lets go at once of a Riot ID another account answers to, unless the other source says it is the account', () => {
    testIdentity()
    const followed: KnownAccount = {
      id: ID,
      confirmed: answered(AFTER, NOW - 3600),
      seen: carried(AFTER, NOW - 7200)
    }
    // Somebody else took the Riot ID the account was followed under.
    for (const told of [
      {
        deeplol: no(stranger(AFTER), nobody(REGISTRY)),
        opgg: no(stranger(AFTER), nobody(REGISTRY))
      },
      // One source is enough for that, also when the other did not answer.
      { deeplol: no(stranger(AFTER), nobody(REGISTRY)), opgg: failed() },
      { deeplol: failed(), opgg: no(stranger(AFTER), nobody(REGISTRY)) }
    ]) {
      const known = advance(ADDED, followed, reading(told))
      expect(known.confirmed).toBeUndefined()
      expect(known.seen).toBeUndefined()
      expect(known.gone).toEqual([{ ...AFTER, at: NOW }])
      expect(knownRiotIds(ADDED, known)).toEqual([REGISTRY])
      expect(accountName(ADDED, known).account).toBeUndefined()
    }
    // A Riot ID that was only read from a record and is somebody else's by now: never shown.
    const passing = advance(
      ADDED,
      { id: ID, confirmed: answered(REGISTRY, NOW - 3600) },
      reading({
        seen: carried(THIRD, NOW - 600),
        deeplol: no(nobody(REGISTRY), stranger(THIRD)),
        opgg: no(nobody(REGISTRY), stranger(THIRD))
      })
    )
    expect(passing).toEqual({
      id: ID,
      gone: [
        { ...THIRD, at: NOW },
        { ...REGISTRY, at: NOW }
      ],
      unnamed: true
    })
  })

  it('keeps asking for a Riot ID from a record that neither source knows yet', () => {
    testIdentity()
    // Their lists of names may be behind their records: the name was never answered to, so that
    // nobody goes by it yet says nothing about whether the account left it.
    const known = advance(
      ADDED,
      { id: ID, confirmed: answered(REGISTRY, NOW - 3600) },
      reading({
        seen: carried(AFTER, NOW - 600),
        deeplol: no(nobody(REGISTRY), nobody(AFTER)),
        opgg: no(nobody(REGISTRY), nobody(AFTER))
      })
    )
    expect(known.seen).toEqual(carried(AFTER, NOW - 600))
    expect(known.gone).toEqual([{ ...REGISTRY, at: NOW }])
    expect(knownRiotIds(ADDED, known)).toEqual([AFTER, REGISTRY])
    expect(accountName(ADDED, known)).toEqual({ unnamed: true })
  })

  it('takes a Riot ID back when something newer than its going says so', () => {
    testIdentity()
    const gone: KnownAccount = { id: ID, gone: [{ ...AFTER, at: NOW - 600 }], unnamed: true }
    // The record that carried it when it went: older than that, not evidence.
    expect(advance(ADDED, gone, reading({ seen: carried(AFTER, NOW - 7200) })).seen).toBeUndefined()
    // A game played under it since: a name to ask for again.
    const played = advance(ADDED, gone, reading({ seen: carried(AFTER, NOW - 60) }))
    expect(played.seen).toEqual(carried(AFTER, NOW - 60))
    expect(played.gone).toBeUndefined()
    // A source answering to it with the account: its name again.
    const back = advance(ADDED, gone, reading({ deeplol: yes(AFTER), opgg: failed() }))
    expect(back).toEqual({ id: ID, confirmed: answered(AFTER, NOW) })
    expect(accountName(ADDED, back)).toEqual({ account: AFTER })
  })

  it('when the two sources answer to different Riot IDs, goes by the one on the newest record, else by the one asked for first', () => {
    testIdentity()
    // DEEPLOL still answers to the old Riot ID, OP.GG to the new one, and the newest game was
    // played under the new one.
    const lingering = advance(
      ADDED,
      { id: ID, confirmed: answered(REGISTRY, NOW - 3600) },
      reading({
        seen: carried(AFTER, NOW - 600),
        deeplol: yes(REGISTRY, nobody(AFTER)),
        opgg: yes(AFTER, nobody(REGISTRY))
      })
    )
    expect(accountName(ADDED, lingering)).toEqual({ account: AFTER })
    // Neither was refused by both, so neither is gone.
    expect(lingering.gone).toBeUndefined()
    // The other way round.
    const other = advance(
      ADDED,
      { id: ID, confirmed: answered(REGISTRY, NOW - 3600) },
      reading({
        seen: carried(AFTER, NOW - 600),
        deeplol: yes(AFTER, nobody(REGISTRY)),
        opgg: yes(REGISTRY)
      })
    )
    expect(accountName(ADDED, other)).toEqual({ account: AFTER })
    // No record says which: the one that was asked for first, which is the one held.
    const held: KnownAccount = { id: ID, confirmed: answered(AFTER, NOW - 3600) }
    const split = advance(ADDED, held, reading({ deeplol: yes(THIRD), opgg: yes(AFTER) }))
    expect(accountName(ADDED, split)).toEqual({ account: AFTER })
    expect(split.confirmed).toEqual(answered(AFTER, NOW, NOW - 3600))
  })

  it('believes no moment that lies in the future, in what it is told or in what it holds', () => {
    testIdentity()
    const later = NOW + 10 * 86400
    // A record that claims the future names nothing.
    expect(
      advance(ADDED, {}, reading({ seen: carried(AFTER, later), deeplol: yes(REGISTRY) })).seen
    ).toBeUndefined()
    // Written down while the clock ran ahead, read after it was put right: it does not outlast
    // what is found now.
    const held: KnownAccount = {
      id: ID,
      confirmed: answered(AFTER, later),
      seen: carried(AFTER, later),
      gone: [{ ...REGISTRY, at: later }]
    }
    const known = advance(
      ADDED,
      held,
      reading({ seen: carried(REGISTRY, NOW - 600), deeplol: yes(REGISTRY), opgg: yes(REGISTRY) })
    )
    expect(known).toEqual({
      id: ID,
      confirmed: answered(REGISTRY, NOW),
      seen: carried(REGISTRY, NOW - 600)
    })
  })

  it('an older record never replaces a newer one', () => {
    testIdentity()
    const known: KnownAccount = { id: ID, seen: carried(AFTER, NOW - 600) }
    // An older page of the history, read later.
    expect(advance(ADDED, known, reading({ seen: carried(REGISTRY, NOW - 9000) })).seen).toEqual(
      carried(AFTER, NOW - 600)
    )
    expect(advance(ADDED, known, reading({ seen: carried(THIRD, NOW - 60.4) })).seen).toEqual(
      carried(THIRD, NOW - 61)
    )
    // What cannot be a Riot ID is not carried by anything.
    expect(
      advance(ADDED, known, reading({ seen: carried({ gameName: 'bad#name', tagLine: 'x' }, NOW) }))
        .seen
    ).toEqual(carried(AFTER, NOW - 600))
  })
})

describe('the file that remembers the accounts', () => {
  const settled = reading({
    seen: carried(REGISTRY, NOW - 900),
    deeplol: yes(REGISTRY),
    opgg: yes(REGISTRY)
  })

  it('remembers nothing before it learnt something, and writes no file for it', async () => {
    testIdentity()
    const f = await folder()
    try {
      const memory = new AccountMemory(f.file)
      expect(await memory.known(ADDED)).toEqual({})
      await memory.learn(ADDED, reading({ id: undefined, deeplol: no(nobody(REGISTRY)) }))
      await memory.learn(ADDED, reading({ id: 'somebody-else', opgg: yes(REGISTRY) }))
      expect(await memory.known(ADDED)).toEqual({})
      expect(await readdir(f.dir)).toEqual([])
    } finally {
      await f.clean()
    }
  })

  it('keeps what it learnt across a restart, each account by itself', async () => {
    testIdentity()
    clock()
    const f = await folder()
    try {
      const memory = new AccountMemory(f.file)
      await memory.learn(ADDED, settled)
      await memory.learn(
        ADDED,
        reading(
          {
            seen: carried(AFTER, NOW - 50),
            deeplol: yes(AFTER, nobody(REGISTRY)),
            opgg: yes(AFTER, nobody(REGISTRY))
          },
          NOW + 60
        )
      )
      await memory.learn(ZED, reading({ id: idOf(ZED) }))
      const expected = {
        id: ID,
        confirmed: answered(AFTER, NOW + 60),
        seen: carried(AFTER, NOW - 50),
        gone: [{ ...REGISTRY, at: NOW + 60 }]
      }
      expect(await memory.known(ADDED)).toEqual(expected)
      const restarted = new AccountMemory(f.file)
      expect(await restarted.known(ADDED)).toEqual(expected)
      expect(await restarted.known(ZED)).toEqual({ id: idOf(ZED) })
      expect(await restarted.known(specialistFor(84)!)).toEqual({})
      // The file is keyed by the registry's pins, and holds nothing but what was learnt.
      const stored = JSON.parse(await readFile(f.file, 'utf8'))
      expect(stored.version).toBe(1)
      expect(Object.keys(stored.accounts).sort()).toEqual(
        [ADDED.identity.deeplol, ZED.identity.deeplol].sort()
      )
      expect(await readdir(f.dir)).toEqual([ACCOUNT_MEMORY_FILE])
      // "Named by nobody" is kept across a restart too.
      await restarted.learn(
        ADDED,
        reading(
          {
            deeplol: no(nobody(AFTER), nobody(REGISTRY)),
            opgg: no(nobody(AFTER), nobody(REGISTRY))
          },
          NOW + 120
        )
      )
      expect(accountName(ADDED, await new AccountMemory(f.file).known(ADDED))).toEqual({
        unnamed: true
      })
    } finally {
      await f.clean()
    }
  })

  it('reads nothing from an entry that does not hold the pinned account’s identifier, and no moment from the future', async () => {
    testIdentity()
    clock()
    const f = await folder()
    try {
      const future = NOW + 10 * 86400
      await writeFile(
        f.file,
        JSON.stringify({
          version: 1,
          accounts: {
            // Edited, damaged, or written before the source replaced its identifiers: a name
            // without the account's identifier is nobody's name.
            [ADDED.identity.deeplol]: { id: 'somebody-else', confirmed: answered(AFTER, 200) },
            [specialistFor(268)!.identity.deeplol]: {
              confirmed: answered(AFTER, 200),
              unnamed: true
            },
            [ZED.identity.deeplol]: {
              id: idOf(ZED),
              confirmed: answered({ gameName: 'bad#name', tagLine: 'x' }, 1),
              seen: carried({ gameName: 'Hide on bush', tagLine: 'KR1' }, future),
              gone: [
                { ...REGISTRY, at: future },
                { ...THIRD, at: NOW - 5 },
                'nonsense',
                { gameName: 'bad#name', tagLine: 'x', at: 5 }
              ],
              unnamed: 'yes'
            },
            ['0'.repeat(64)]: { id: 'left-the-registry' }
          }
        })
      )
      const restarted = new AccountMemory(f.file)
      expect(await restarted.known(ADDED)).toEqual({})
      expect(await restarted.known(specialistFor(268)!)).toEqual({})
      expect(await restarted.known(ZED)).toEqual({
        id: idOf(ZED),
        gone: [{ ...THIRD, at: NOW - 5 }]
      })
      // The entry of an account that left the registry goes with the next write.
      await restarted.learn(ADDED, reading({}))
      const stored = JSON.parse(await readFile(f.file, 'utf8'))
      expect(Object.keys(stored.accounts).sort()).toEqual(
        [ADDED.identity.deeplol, ZED.identity.deeplol].sort()
      )
      const text = JSON.stringify(stored)
      for (const gone of ['somebody-else', 'left-the-registry', 'Hide on bush', AFTER.gameName])
        expect(text).not.toContain(gone)
    } finally {
      await f.clean()
    }
  })

  it('writes the file when something other than a moment changed', async () => {
    testIdentity()
    clock()
    const f = await folder()
    try {
      const memory = new AccountMemory(f.file)
      await memory.learn(ADDED, settled)
      const first = await readFile(f.file, 'utf8')
      // Every reading confirms the same Riot ID at a later moment: remembered, not written.
      await memory.learn(ADDED, reading({ deeplol: yes(REGISTRY), opgg: yes(REGISTRY) }, NOW + 60))
      expect((await memory.known(ADDED)).confirmed).toEqual(answered(REGISTRY, NOW + 60, NOW))
      expect(await readFile(f.file, 'utf8')).toBe(first)
      // A newer game is written (once per game at most): its moment decides the order of asking.
      await memory.learn(ADDED, reading({ seen: carried(REGISTRY, NOW + 30) }, NOW + 120))
      const second = await readFile(f.file, 'utf8')
      expect(second).not.toBe(first)
      expect(JSON.parse(second).accounts[ADDED.identity.deeplol]).toEqual({
        id: ID,
        confirmed: answered(REGISTRY, NOW + 60, NOW),
        seen: carried(REGISTRY, NOW + 30)
      })
      // A Riot ID that goes is written. That it is refused again only moves its moment.
      const refused = { deeplol: no(nobody(REGISTRY)), opgg: no(nobody(REGISTRY)) }
      await memory.learn(ADDED, reading(refused, NOW + 180))
      const third = await readFile(f.file, 'utf8')
      expect(JSON.parse(third).accounts[ADDED.identity.deeplol]).toEqual({
        id: ID,
        gone: [{ ...REGISTRY, at: NOW + 180 }],
        unnamed: true
      })
      await memory.learn(ADDED, reading(refused, NOW + 240))
      expect((await memory.known(ADDED)).gone).toEqual([{ ...REGISTRY, at: NOW + 240 }])
      expect(await readFile(f.file, 'utf8')).toBe(third)
    } finally {
      await f.clean()
    }
  })

  it('starts empty from a file it cannot read, and goes on in memory when it cannot write', async () => {
    testIdentity()
    const f = await folder()
    try {
      for (const body of [
        '{broken',
        '[]',
        JSON.stringify({ version: 2, accounts: {} }),
        'x'.repeat(70000)
      ]) {
        await writeFile(f.file, body)
        expect(await new AccountMemory(f.file).known(ADDED)).toEqual({})
      }
      // The folder cannot be made: a file stands where it should be.
      const warn = vi.fn()
      const blocked = new AccountMemory(join(f.file, 'below', ACCOUNT_MEMORY_FILE), warn)
      await expect(blocked.learn(ADDED, reading({}))).resolves.toBeUndefined()
      expect(await blocked.known(ADDED)).toEqual({ id: ID })
      expect(warn).toHaveBeenCalledOnce()
      // What it says names no account.
      expect(warn.mock.calls[0][0]).not.toContain(ID)
    } finally {
      await f.clean()
    }
  })

  it('holds one entry per account of the registry, whatever was learnt at the same time', async () => {
    testIdentity()
    const f = await folder()
    try {
      const memory = new AccountMemory(f.file)
      await Promise.all(SPECIALISTS.map((s) => memory.learn(s, reading({ id: idOf(s) }))))
      const restarted = new AccountMemory(f.file)
      for (const specialist of SPECIALISTS)
        expect(await restarted.known(specialist)).toEqual({ id: idOf(specialist) })
      expect(await readdir(f.dir)).toEqual([ACCOUNT_MEMORY_FILE])
    } finally {
      await f.clean()
    }
  })
})

async function folder() {
  const dir = await mkdtemp(join(tmpdir(), 'akari-accounts-'))
  return {
    dir,
    file: join(dir, ACCOUNT_MEMORY_FILE),
    clean: () => rm(dir, { force: true, recursive: true })
  }
}
