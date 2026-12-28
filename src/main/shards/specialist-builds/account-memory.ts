import {
  SPECIALISTS,
  type Specialist,
  type SpecialistRiotId,
  riotIdOf,
  sameRiotId,
  specialistRiotIds
} from '@shared/shards/specialist-builds'
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { z } from 'zod'

import { isSpecialist } from './records'

/** A Riot ID and a moment (Unix seconds) that belongs to it. */
export interface DatedRiotId extends SpecialistRiotId {
  at: number
}

/** A Riot ID a source was asked for that is not the account's there. */
export interface RefusedRiotId extends SpecialistRiotId {
  /** Another account answered to it. Otherwise the source knows nobody under it. */
  taken: boolean
}

/** What one source answered about the Riot IDs it was asked for in one reading. */
export interface NameAnswers {
  /** The Riot ID it answered to with the pinned account. */
  confirmed?: SpecialistRiotId
  /** The Riot IDs it was asked for that are nobody's there, or another account's. */
  refused: RefusedRiotId[]
  /**
   * It gave one of those answers for every Riot ID it was asked for: no question failed, was
   * cut off or was put off. Only then does "none of them is the account's" mean something.
   */
  complete: boolean
}

/** What one reading of the two sources found out about the account. */
export interface AccountReading {
  /** When the reading was made. */
  at: number
  /** The identifier DEEPLOL gave for the account, or the remembered one it was read by. */
  id?: string
  /** The Riot ID on the newest record this reading returned, and when that game began. */
  seen?: DatedRiotId
  deeplol: NameAnswers
  opgg: NameAnswers
}

/**
 * A Riot ID a source answered to with the account: `since` the first time in an unbroken row
 * of such answers, `at` the latest.
 */
export interface RememberedRiotId extends DatedRiotId {
  since: number
}

/** What this installation remembers about one specialist's account from earlier readings. */
export interface KnownAccount {
  /** The identifier DEEPLOL gave for the account. Kept only while it matches the pin. */
  id?: string
  /** The Riot ID a source last answered to with the account: the name it is known to go by. */
  confirmed?: RememberedRiotId
  /**
   * The Riot ID on the newest record of the account that was read. A name to ask the sources
   * for, never one to show: it says what the account was called when that game began.
   */
  seen?: DatedRiotId
  /**
   * Riot IDs that are the account's no longer, and when that was last found. One of them is
   * evidence again only through something newer: a game played under it since, or a source
   * answering to it with the account.
   */
  gone?: DatedRiotId[]
  /**
   * In the last reading that settled the question, both sources said that none of the Riot IDs
   * known for the account is its own. It is read by its identifier and nothing names it.
   */
  unnamed?: true
}

export interface AccountStore {
  known(specialist: Specialist): Promise<KnownAccount>
  /** Never rejects: what cannot be written is still remembered until the application quits. */
  learn(specialist: Specialist, reading: AccountReading): Promise<void>
}

/**
 * The Riot IDs to ask a source for: the one on the newest record and the one a source last
 * answered to, the later of the two first, then the registry's.
 *
 * "Later" compares when the newest game under the one was played with when the other first
 * answered, not when it last did: a source may go on answering to a name for a while after the
 * account left it, and then that name answers at every reading. A game played under another
 * name after the first of those answers says more than any number of them. An account's names
 * only move forward (a Riot ID can be changed once in several weeks), so a game cannot have been
 * played under a name the account has since left for the one that answers.
 */
export function knownRiotIds(specialist: Specialist, known: KnownAccount) {
  const found: { id: SpecialistRiotId; key: number }[] = []
  if (known.seen) found.push({ id: known.seen, key: known.seen.at })
  if (known.confirmed) found.push({ id: known.confirmed, key: known.confirmed.since })
  // On a tie the record's Riot ID goes first (the sort is stable).
  found.sort((a, b) => b.key - a.key)
  return specialistRiotIds(
    specialist,
    found.map((entry) => entry.id)
  )
}

/**
 * What the account is called, as far as a source has said so:
 * `account`: it answers to another Riot ID than the registry's (it changed its name and is
 * followed);
 * `unnamed`: both sources said that no Riot ID known for it is its own;
 * neither: the registry's Riot ID, as far as anything says.
 * A Riot ID that was only read from a record is never given here: nothing has confirmed that
 * the account still goes by it, and by now it may be nobody's or somebody else's.
 */
export function accountName(
  specialist: Specialist,
  known: KnownAccount
): { account?: SpecialistRiotId; unnamed?: true } {
  if (known.unnamed) return { unnamed: true }
  const current = known.confirmed && riotIdOf(known.confirmed.gameName, known.confirmed.tagLine)
  return current && !sameRiotId(current, specialist) ? { account: current } : {}
}

// A moment later than this much after "now" is not a moment something happened at: a clock that
// ran ahead when it was written down, a damaged file, or a record that claims the future.
const CLOCK_MARGIN = 86400
const MAX_GONE = 4

/**
 * What is known about the account after a reading, from what was known before it. Pure: the
 * same knowledge and the same reading always give the same result.
 *
 * The rules, each of which exists because a single source can be wrong or behind for a while:
 * - Nothing is kept without the pinned account's identifier.
 * - A source's pin-checked "this Riot ID is the account" outweighs the other source's "it is
 *   not" in the same reading.
 * - A Riot ID is the account's no longer when another account answers to it on a source, or
 *   when both sources know nobody under it although a source had answered to it before. A Riot
 *   ID that was only read from a record and that the sources do not know stays a name to ask
 *   for: their lists of names may be behind their records.
 * - The account is called what a source answers to. When the two answer to different Riot IDs,
 *   the one the newest record carries, else the one that was asked for first.
 * - It is `unnamed` when the Riot ID it answered to has gone that way, or when both sources
 *   answered for every Riot ID they were asked for and none is the account's. Any other reading
 *   in which nothing answered (a source failed, was cut off or was put off) leaves the name as
 *   it was.
 */
export function advance(
  specialist: Specialist,
  known: KnownAccount,
  reading: AccountReading
): KnownAccount {
  const now = Math.floor(reading.at)
  const happened = (at: number) => at > 0 && at <= now + CLOCK_MARGIN
  const id =
    reading.id && isSpecialist(specialist, 'deeplol', reading.id)
      ? reading.id
      : known.id && isSpecialist(specialist, 'deeplol', known.id)
        ? known.id
        : undefined
  if (!id) return {}

  // What was held, without anything that a clock that ran ahead wrote down.
  let confirmed = known.confirmed && happened(known.confirmed.at) ? known.confirmed : undefined
  let seen = known.seen && happened(known.seen.at) ? known.seen : undefined
  let gone = (known.gone ?? []).filter((left) => happened(left.at)).map((left) => ({ ...left }))
  let unnamed = !!known.unnamed
  const order = knownRiotIds(specialist, { seen, confirmed })

  const answered = [reading.deeplol.confirmed, reading.opgg.confirmed].flatMap((name) => {
    const valid = name && riotIdOf(name.gameName, name.tagLine)
    return valid ? [valid] : []
  })
  const refusedBy = (answers: NameAnswers, name: SpecialistRiotId) =>
    answers.refused.find((refused) => sameRiotId(refused, name))

  // 1. Riot IDs that are the account's no longer.
  const refused: SpecialistRiotId[] = []
  for (const candidate of [...reading.deeplol.refused, ...reading.opgg.refused]) {
    const name = riotIdOf(candidate.gameName, candidate.tagLine)
    if (name && !refused.some((other) => sameRiotId(other, name))) refused.push(name)
  }
  let unanswered = false
  for (const name of refused) {
    if (answered.some((other) => sameRiotId(other, name))) continue
    const deeplol = refusedBy(reading.deeplol, name)
    const opgg = refusedBy(reading.opgg, name)
    const taken = !!deeplol?.taken || !!opgg?.taken
    const goes = taken || (!!deeplol && !!opgg && sameRiotId(confirmed, name))
    const left = gone.find((other) => sameRiotId(other, name))
    // A Riot ID that went before and is refused again stays gone as of now.
    if (!goes && !left) continue
    if (goes) {
      if (sameRiotId(confirmed, name)) {
        confirmed = undefined
        unanswered = true
      }
      if (seen && sameRiotId(seen, name) && seen.at <= now) seen = undefined
    }
    if (left) left.at = Math.max(left.at, now)
    else gone.unshift({ ...name, at: now })
  }

  // 2. The newest record: a name to ask for, unless it is older than what made that name go.
  const record = reading.seen && riotIdOf(reading.seen.gameName, reading.seen.tagLine)
  if (reading.seen && record && happened(reading.seen.at)) {
    const at = Math.floor(reading.seen.at)
    const left = gone.find((other) => sameRiotId(other, record))
    if (!(left && left.at >= at) && !(seen && at < seen.at)) {
      seen = { ...record, at }
      if (left) gone = gone.filter((other) => other !== left)
    }
  }

  // 3. What the account is called.
  if (answered.length) {
    const current =
      answered.find((name) => sameRiotId(name, seen)) ??
      order.find((name) => answered.some((other) => sameRiotId(other, name))) ??
      answered[0]
    confirmed =
      confirmed && sameRiotId(confirmed, current)
        ? { ...confirmed, at: now }
        : { ...current, since: now, at: now }
    gone = gone.filter((left) => !sameRiotId(left, current))
    unnamed = false
  } else if (unanswered || (reading.deeplol.complete && reading.opgg.complete)) {
    // The Riot ID it answered to has just gone, or both sources answered for every Riot ID
    // they were asked for and none is the account's: nothing names it.
    unnamed = true
  }

  gone = gone.slice(0, MAX_GONE)
  return {
    id,
    ...(confirmed ? { confirmed } : {}),
    ...(seen ? { seen } : {}),
    ...(gone.length ? { gone } : {}),
    ...(unnamed ? { unnamed: true as const } : {})
  }
}

export const ACCOUNT_MEMORY_FILE = 'accounts-v1.json'

const moment = z.int().positive()
const riotIdShape = { gameName: z.string(), tagLine: z.string() }
const isRiotId = (id: { gameName: string; tagLine: string }) => !!riotIdOf(id.gameName, id.tagLine)
const remembered = z
  .object({ ...riotIdShape, since: moment, at: moment })
  .refine((id) => isRiotId(id) && id.since <= id.at)
const dated = z.object({ ...riotIdShape, at: moment }).refine(isRiotId)
const entry = z.object({
  id: z.string().min(1).max(160),
  confirmed: remembered.optional().catch(undefined),
  seen: dated.optional().catch(undefined),
  gone: z
    .array(z.unknown())
    .max(MAX_GONE * 4)
    .optional()
    .catch(undefined),
  unnamed: z.literal(true).optional().catch(undefined)
})
const stored = z.object({
  version: z.literal(1),
  accounts: z.record(z.string(), z.unknown())
})

// What makes a file worth writing: everything but the moments that move on at every reading.
const lasting = (known: KnownAccount) =>
  JSON.stringify([
    known.id,
    known.confirmed && [known.confirmed.gameName, known.confirmed.tagLine, known.confirmed.since],
    known.seen && [known.seen.gameName, known.seen.tagLine, known.seen.at],
    (known.gone ?? []).map((left) => [left.gameName, left.tagLine]),
    !!known.unnamed
  ])

/**
 * [lolps] One small file below userData that lets a specialist's account be followed when it
 * changes its Riot ID: for each account, the identifier DEEPLOL reports for it and the Riot IDs
 * it was found under or is known to have left. An entry is kept under the registry's pin of that
 * identifier and counts only while the identifier it holds still matches the pin, so nothing in
 * the file can make another account's games appear: every Riot ID in it is only a name to ask
 * for, and whoever answers is checked against the pins again. The file never leaves the machine,
 * and neither an identifier nor a Riot ID from it is written to a log.
 *
 * `file`: null keeps everything in memory only (tests, and a history made without a folder).
 */
export class AccountMemory implements AccountStore {
  private _accounts: Map<string, KnownAccount> | null = null
  private _loading: Promise<Map<string, KnownAccount>> | null = null
  private _writing: Promise<void> = Promise.resolve()

  constructor(
    private readonly _file: string | null,
    private readonly _warn: (message: string) => void = () => {}
  ) {}

  async known(specialist: Specialist): Promise<KnownAccount> {
    const accounts = await this._load()
    const held = accounts.get(specialist.identity.deeplol)
    return held
      ? { ...held, ...(held.gone ? { gone: held.gone.map((id) => ({ ...id })) } : {}) }
      : {}
  }

  async learn(specialist: Specialist, reading: AccountReading) {
    const accounts = await this._load()
    const key = specialist.identity.deeplol
    const before = accounts.get(key) ?? {}
    const after = advance(specialist, before, reading)
    if (after.id) accounts.set(key, after)
    else accounts.delete(key)
    if (lasting(after) !== lasting(before)) await this._save(accounts)
  }

  private _load() {
    if (this._accounts) return Promise.resolve(this._accounts)
    return (this._loading ??= this._read().then((accounts) => (this._accounts = accounts)))
  }

  private async _read() {
    const accounts = new Map<string, KnownAccount>()
    if (!this._file) return accounts
    try {
      if ((await stat(this._file)).size > 64 * 1024) return accounts
      const parsed = stored.parse(JSON.parse(await readFile(this._file, 'utf8')))
      const now = Math.floor(Date.now() / 1000)
      const happened = (id?: { at: number }) => !!id && id.at <= now + CLOCK_MARGIN
      for (const specialist of SPECIALISTS) {
        const row = entry.safeParse(parsed.accounts[specialist.identity.deeplol])
        // An entry without the pinned account's identifier is not about this account: one
        // that was edited or damaged, or whose identifier the source has since replaced.
        if (!row.success || !isSpecialist(specialist, 'deeplol', row.data.id)) continue
        const { id, confirmed, seen, unnamed } = row.data
        const gone = (row.data.gone ?? [])
          .map((value) => dated.safeParse(value))
          .flatMap((value) => (value.success && happened(value.data) ? [value.data] : []))
          .slice(0, MAX_GONE)
        accounts.set(specialist.identity.deeplol, {
          id,
          ...(happened(confirmed) ? { confirmed } : {}),
          ...(happened(seen) ? { seen } : {}),
          ...(gone.length ? { gone } : {}),
          ...(unnamed ? { unnamed } : {})
        })
      }
    } catch {
      // No file yet, or one this build cannot read: start empty. The Riot IDs are learnt again
      // at the next reading. The identifier is too, unless the account has changed its name
      // since: then it is found again only once a release names it.
    }
    return accounts
  }

  // One write at a time, each of the whole file as it stands when its turn comes.
  private _save(accounts: Map<string, KnownAccount>) {
    const file = this._file
    if (!file) return Promise.resolve()
    const write = async () => {
      const pins = new Set(SPECIALISTS.map((specialist) => specialist.identity.deeplol))
      const body = JSON.stringify({
        version: 1,
        // An account that left the registry is forgotten with the next write.
        accounts: Object.fromEntries([...accounts].filter(([pin]) => pins.has(pin)))
      })
      const tmp = file + '.tmp'
      try {
        await mkdir(dirname(file), { recursive: true })
        await writeFile(tmp, body, 'utf8')
        await rename(tmp, file)
      } catch {
        this._warn('绝活实战：账号记录未能写入本机，本次运行内仍然有效。')
      } finally {
        await unlink(tmp).catch(() => {})
      }
    }
    return (this._writing = this._writing.then(write, write))
  }
}
