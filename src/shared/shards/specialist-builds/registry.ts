/**
 * [lolps] The fixed public accounts whose real games are shown for a champion ("绝活实战").
 * One entry per champion: everything else in the feature is driven by the entry of the champion
 * the player holds. A champion without an entry has no card, no import and no outside request.
 *
 * To add or replace an entry, confirm the account on both public sources first and pin what each
 * of them reports (see the manual, §3.28): the Riot ID exactly as both spell it, and the SHA-256
 * of the account identifier each source returns for it.
 *
 * The pins are what says whose games these are. The Riot ID only finds the account the first
 * time: an account that changes its Riot ID keeps its identifiers, so it is followed under its
 * new name without a change here (2026-12-28). A Riot ID that somebody else took over, or one
 * that was mistyped, answers with another identifier and is never used.
 */
export interface Specialist {
  /** The champion this account is the reference for. */
  championId: number
  /** Short name on the card, in the status texts and in the log. It stays when the account renames. */
  label: string
  /** The Riot ID the account was confirmed under, exactly as OP.GG and DEEPLOL both spelt it. */
  gameName: string
  tagLine: string
  /** Only KR is read. The loaders, the queue filter and the texts ("韩服") assume it. */
  region: 'kr'
  /** SHA-256 (hex) of the account identifier each source reports. The two sources differ. */
  identity: { opgg: string; deeplol: string }
  /**
   * Read ahead shortly after the application starts. Every other history is read only while
   * its card is shown: the player shows, hovers or holds that champion, or is in game with it.
   */
  prefetch?: true
  /** The history cache below userData/specialist-builds, where its name is not derived. */
  cacheFile?: string
}

export const ZED_CHAMPION_ID = 238

export const SPECIALISTS: readonly Specialist[] = [
  {
    championId: ZED_CHAMPION_ID,
    label: 'Zed99',
    gameName: 'Zed',
    tagLine: '99KR1',
    region: 'kr',
    identity: {
      opgg: '41e50796f0c0f8dda39fcfc11f80fee130101ab32f3ebde2c5727fc34da8c697',
      deeplol: '9f2a4a5ae7c1e3f1b63bd42a5f9488123f4bcb906abbe92f3bb8c20e6ab90381'
    },
    prefetch: true,
    // The name from before there was a registry. The bundled sample belongs to this account too.
    cacheFile: 'zed-kr-v1.json'
  },
  // The five below were confirmed on both sources on 2026-12-27.
  {
    championId: 61, // Orianna
    label: 'Stronger',
    gameName: 'Stronger',
    tagLine: 'kr51',
    region: 'kr',
    identity: {
      opgg: '9781dc50f1e66f7f02dc265f151dc4c4af848097d3375562738affb244eff535',
      deeplol: '540de4a611a5f4b405cd2501b01400a2b362822b4743b6ab72d4b463cd9923f1'
    }
  },
  {
    championId: 268, // Azir
    label: '지 훈',
    gameName: '지 훈',
    tagLine: 'KJH',
    region: 'kr',
    identity: {
      opgg: 'bd79ce308839fc50077c83477f0e679223a598125019e5135599977bf1fede04',
      deeplol: '2140b61c5bdac2d689e55555565a47a95f51160c916d4dfc36050446d39538fc'
    }
  },
  {
    championId: 517, // Sylas
    label: 'Naruto',
    gameName: 'Naruto',
    tagLine: 'OnPi',
    region: 'kr',
    identity: {
      opgg: '761cca1486161841aba939d22768b3d846c05b92586965e72a41db2d764b94cb',
      deeplol: 'e3ba0cfcc9bb682073f8e1b46e4fef7e0b0ee59b2189f29ba2ab2ba906ae1a13'
    }
  },
  {
    championId: 101, // Xerath
    label: '抖音王纪超',
    gameName: '抖音王纪超',
    tagLine: '26号首秀',
    region: 'kr',
    identity: {
      opgg: '00c49332d7bfcf97c9845568999c4d51248a16ce7f973f5c14df14d5381c7291',
      deeplol: 'ceb8ecb8dcefcc1d42738d9d21689298cffad3e64a8ed5324947c5fb9617fc27'
    }
  },
  {
    championId: 84, // Akali
    label: 'yanhuovo',
    gameName: 'yanhuovo',
    tagLine: 'akali',
    region: 'kr',
    identity: {
      opgg: '6e33e2f84aae3f0f3aa774e56bcac939fd3d7b14d555bbba76c57637382ece86',
      deeplol: '8788495b8ae702f7cad38ec78403dea198325e09f11144eb3c3fd0288973d76f'
    }
  }
]

const byChampion = new Map(SPECIALISTS.map((specialist) => [specialist.championId, specialist]))

/** The specialist of a champion, if it has one. Anything that is not such a champion has none. */
export function specialistFor(championId: unknown): Specialist | undefined {
  return typeof championId === 'number' ? byChampion.get(championId) : undefined
}

/** A Riot ID: the two parts around the `#`. */
export interface SpecialistRiotId {
  gameName: string
  tagLine: string
}

// Either part of a Riot ID as a source may report it: short, one line, and without the `#`
// that separates the two.
function isRiotIdPart(value: unknown): value is string {
  if (typeof value !== 'string' || !value.length || value.length > 48 || value.includes('#'))
    return false
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return false
  }
  return true
}

/** The Riot ID made of these two parts, or null when they cannot be one. */
export function riotIdOf(gameName: unknown, tagLine: unknown): SpecialistRiotId | null {
  return isRiotIdPart(gameName) && isRiotIdPart(tagLine) ? { gameName, tagLine } : null
}

/** Compared exactly as written: a Riot ID that only looks the same is another one. */
export function sameRiotId(a: SpecialistRiotId | undefined, b: SpecialistRiotId | undefined) {
  return !!a && !!b && a.gameName === b.gameName && a.tagLine === b.tagLine
}

/**
 * The Riot IDs to ask a source for, in this order: the ones the account was found under most
 * recently (`known`, newest first), then the one of the registry. Three at most.
 */
export function specialistRiotIds(
  specialist: Specialist,
  known: readonly (SpecialistRiotId | undefined)[] = []
): SpecialistRiotId[] {
  const ids: SpecialistRiotId[] = []
  for (const candidate of [...known, specialist]) {
    const id = candidate && riotIdOf(candidate.gameName, candidate.tagLine)
    if (id && !ids.some((other) => sameRiotId(other, id))) ids.push(id)
  }
  return ids.slice(0, 3)
}

/** `Zed#99KR1`. `current`: the Riot ID the account is found under now, when it changed it. */
export function specialistRiotId(specialist: Specialist, current?: SpecialistRiotId) {
  const { gameName, tagLine } = current ?? specialist
  return `${gameName}#${tagLine}`
}

/**
 * How a log line names a champion and its specialist: `champion=268 specialist="지 훈"`. The
 * label is always quoted: an account's name may hold spaces, and the lines are read as
 * key=value pairs.
 */
export function specialistLogTag(specialist: Specialist) {
  return `champion=${specialist.championId} specialist=${JSON.stringify(specialist.label)}`
}

/**
 * The file that holds one account's games. Derived from the account, so that an entry given to
 * another account starts from an empty file instead of showing the previous account's games.
 */
export function specialistCacheFile(specialist: Specialist) {
  return (
    specialist.cacheFile ??
    `${specialist.championId}-${specialist.region}-${specialist.identity.deeplol.slice(0, 8)}-v1.json`
  )
}

/**
 * The public profile pages of the account, for the links below a game's details. Both sites
 * address a profile by its Riot ID, so `current` has to be given once the account changed it.
 */
export function specialistLinks(specialist: Specialist, current?: SpecialistRiotId) {
  const { gameName, tagLine } = current ?? specialist
  const path = `${specialist.region}/${encodeURIComponent(gameName)}-${encodeURIComponent(tagLine)}`
  return {
    opgg: `https://op.gg/lol/summoners/${path}`,
    deeplol: `https://www.deeplol.gg/summoner/${path}`
  }
}

/**
 * The one rune page every specialist's import writes to and reuses (a rune book is small).
 * It is 19 characters, one fewer than the name it replaces, which the client has always accepted.
 */
export const SPECIALIST_RUNE_PAGE = '[League Akari] 绝活实战'

/**
 * Names the page carried before it was shared. A page still called so is the same dedicated
 * page: it is reused, and takes the current name the next time its runes are written.
 */
export const LEGACY_SPECIALIST_RUNE_PAGES: readonly string[] = ['[League Akari] Zed99']

/** Whether a rune page of this name is the specialists' dedicated page. */
export function isSpecialistRunePage(name: unknown) {
  return name === SPECIALIST_RUNE_PAGE || LEGACY_SPECIALIST_RUNE_PAGES.includes(name as string)
}

// What follows the label in those names. No general writer may take a page titled so, whatever
// label precedes it.
const RESERVED_TITLES = [SPECIALIST_RUNE_PAGE, ...LEGACY_SPECIALIST_RUNE_PAGES].map((name) =>
  name.slice(name.indexOf(']') + 1)
)

/** `title`: a page name without its leading `[label]`. */
export function isSpecialistRunePageTitle(title: string) {
  const wanted = title.trim().toLowerCase()
  return RESERVED_TITLES.some((reserved) => reserved.trim().toLowerCase() === wanted)
}
