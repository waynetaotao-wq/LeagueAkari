import SpecialistCard from '@renderer-shared/components/specialist-builds/SpecialistCard.vue'
import {
  AHRI,
  DARIUS,
  GAREN,
  LEE_SIN,
  type StoryScene,
  storyCard
} from '@renderer-shared/components/specialist-builds/story-fixtures'
import type { Meta, StoryObj } from '@storybook/vue3-vite'

import ImportStatus from './ImportStatus.vue'
import type { ImportDisplay } from './use-import'

// The status line of the Zed99 import, inside the card it belongs to (where its colours come
// from). Each story is one state of the two slots; nothing is read from or written to a client.
const meta = {
  title: 'OP.GG/Zed99 Import Status',
  parameters: { akariStoryPanelMaxWidth: 520 }
} satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

const both = { enabled: ['runes', 'spells'], retry: false } as const
const story = (
  scene: StoryScene,
  display: Partial<ImportDisplay>,
  card: Partial<ReturnType<typeof storyCard>> = {}
): Story => ({
  render: () => ({
    components: { SpecialistCard, ImportStatus },
    setup: () => ({
      card: { ...storyCard(scene), ...card },
      display: { report: {}, handedBack: {}, ...both, ...display }
    }),
    template: `<SpecialistCard v-bind="card">
      <div class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
        <ImportStatus :display="display" />
      </div>
    </SpecialistCard>`
  })
})
const top = (id: number, reason: 'assigned' | 'predicted' = 'assigned'): StoryScene => ({
  lane: 'top',
  target: { id, reason }
})

/** Zed99 still holds both slots: the opponent is only a guess so far. */
export const WaitingForTheOpponent = story(top(DARIUS, 'predicted'), { reason: 'prediction' })

/** Both slots imported and read back. */
export const Imported = story(top(DARIUS), { report: { runes: 'applied', spells: 'applied' } })

/** The fifth enemy locked and the opponent never became certain: both slots handed back. */
export const HandedBackWithoutACertainOpponent = story(top(DARIUS, 'predicted'), {
  reason: 'prediction',
  handedBack: { runes: 'prediction', spells: 'prediction' }
})

/** No game against the lane opponent: both slots handed back. */
export const HandedBackWithoutAGame = story(top(54), {
  reason: 'noSample',
  handedBack: { runes: 'noSample', spells: 'noSample' }
})

/** The only game is a jungle game: nothing of it is imported for a lane. */
export const HandedBackAcrossTheJungle = story(
  { lane: 'middle', target: { id: LEE_SIN, reason: 'assigned' } },
  {
    report: { runes: 'otherLane', spells: 'otherLane' },
    handedBack: { runes: 'otherLane', spells: 'otherLane' }
  }
)

/** The runes are in the client; the recorded spells are not valid here and were handed back. */
export const RunesImportedSpellsHandedBack = story(top(GAREN), {
  report: { runes: 'applied', spells: 'invalid' },
  handedBack: { spells: 'invalid' },
  retry: true
})

/** The game is from a patch that may not be used. */
export const HandedBackForAnotherPatch = story(top(GAREN), {
  report: { runes: 'wrongPatch', spells: 'wrongPatch' },
  handedBack: { runes: 'wrongPatch', spells: 'wrongPatch' },
  retry: true
})

/** No lane is known: nothing is imported, the general auto-config takes both slots. */
export const HandedBackForAnUnknownLane = story(
  { lane: 'middle', assumedLane: true, target: { id: DARIUS, reason: 'predicted' } },
  { reason: 'lane', handedBack: { runes: 'lane', spells: 'lane' } }
)

/** Another enemy was still being previewed when the picks ended: both slots handed back. */
export const HandedBackForAPreviewLeftOn = story(
  { lane: 'top', target: { id: AHRI, reason: 'preview' } },
  { reason: 'preview', handedBack: { runes: 'preview', spells: 'preview' } },
  { manual: AHRI }
)

/** The runes hold an earlier game. A newer one came before the spells were in: handed back. */
export const SpellsHandedBackForANewerGame = story(top(DARIUS), {
  report: { runes: 'newer', spells: 'newer' },
  handedBack: { spells: 'newer' },
  retry: true
})
