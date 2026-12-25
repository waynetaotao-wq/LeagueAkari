import { type ImportOutcome, slots } from './import-rules'
import type { ImportDisplay } from './use-import'

type Translate = (key: string, values?: Record<string, string>) => string
const AUTO = 'opgg.specialist.auto.'

/**
 * What each switched-on slot has to say, as a key under `opgg.specialist.auto`. A slot handed
 * back to the general auto-config says only that, whatever stopped the import.
 */
export function statusLines(display: ImportDisplay) {
  const { reason, report, handedBack, enabled, choices } = display
  return slots
    .filter((slot) => enabled.includes(slot))
    .flatMap((slot) => {
      const given = handedBack[slot]
      const outcome = given ? undefined : report[slot]
      const key = given
        ? 'handBack.' + given
        : (reason ?? (outcome === 'noRoom' && choices?.length ? 'full' : outcome))
      return key ? [{ slot, given: !!given, outcome, key }] : []
    })
}

/** The one status line of the import: a single phrase when the slots agree, else one per slot. */
export function statusText(display: ImportDisplay, t: Translate) {
  const rows = statusLines(display)
  if (!rows.length) return display.reason ? t(AUTO + display.reason) : ''
  if (rows.every((row) => row.key === rows[0].key)) return t(AUTO + rows[0].key)
  if (rows.every((row) => row.outcome === 'same' || row.outcome === 'applied'))
    return t(AUTO + 'applied')
  return rows
    .map((row) =>
      t(AUTO + 'result', {
        name: t(AUTO + (row.slot === 'spells' ? 'shortSpells' : row.slot)),
        status: t(AUTO + row.key)
      })
    )
    .join(' · ')
}

// States that are expected and need no attention.
const CALM: readonly ImportOutcome[] = [
  'pending',
  'resources',
  'personal',
  'applied',
  'same',
  'otherLane'
]

/** Green once everything asked for is in the client, amber for a problem, grey for a state. */
export function statusTone(display: ImportDisplay): 'accent' | 'caution' | 'muted' {
  const rows = statusLines(display)
  const given = rows.some((row) => row.given)
  const outcomes = rows.flatMap((row) => (row.outcome ? [row.outcome] : []))
  if (!given && outcomes.length && outcomes.every((v) => v === 'same' || v === 'applied'))
    return 'accent'
  if ((display.reason === 'conflict' && !given) || outcomes.some((v) => !CALM.includes(v)))
    return 'caution'
  return 'muted'
}
