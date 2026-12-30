/**
 * One look for every tag on a player card. A tag is a small tinted chip; its colour says how to
 * read it, not which tag it is:
 *
 * - `neutral`: a plain fact about the player (solo kills, damage share, vision score ...)
 * - `good` / `bad`: the player's own form in that respect, whichever team they are on
 * - `notable`: worth a second look regardless of form (met before, tagged, unusual Flash key)
 * - `self`: the local player's own card, the only chip without a tint
 *
 * Premade-group tags keep their own colours: they repeat the colour of the card border.
 */
export type PlayerCardTagTone = 'neutral' | 'good' | 'bad' | 'notable' | 'self'

export const PLAYER_CARD_TAG_SHAPE = 'rounded-xs px-1 py-0.5 text-[11px] leading-[11px]'

const TONES: Record<PlayerCardTagTone, string> = {
  neutral: 'bg-black/7 text-black/70 dark:bg-white/9 dark:text-white/72',
  good: 'bg-emerald-600/14 text-emerald-800 dark:bg-emerald-400/14 dark:text-emerald-300',
  bad: 'bg-red-600/12 text-red-800 dark:bg-red-400/16 dark:text-red-300',
  notable: 'bg-amber-600/16 text-amber-900 dark:bg-amber-300/14 dark:text-amber-200',
  self: 'bg-black/75 text-white dark:bg-white/85 dark:text-black'
}

export function playerCardTagClass(tone: PlayerCardTagTone, ...extra: string[]) {
  return [PLAYER_CARD_TAG_SHAPE, TONES[tone], ...extra]
}
