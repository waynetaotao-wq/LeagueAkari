import type { Meta, StoryObj } from '@storybook/vue3-vite'

import MatchupPopulationNote from './MatchupPopulationNote.vue'

// The note that says which population the matchup data describes when it is not the selected one.
const meta = {
  title: 'OP.GG/Matchup Population Note',
  component: MatchupPopulationNote,
  parameters: { akariStoryPanelMaxWidth: 560 },
  args: {
    selected: { region: 'kr', tier: 'emerald_plus', version: '16.24' },
    population: { region: 'global', tier: 'emerald_plus', version: '16.23' }
  }
} satisfies Meta<typeof MatchupPopulationNote>
export default meta
type Story = StoryObj<typeof meta>

/** Refused matchup (too few games on the selected patch): the same rank worldwide, previous patch. */
export const PanelPreviousPatch: Story = {}
/** Refused matchup: the selected region and rank on the previous patch (the first rung). */
export const PanelRefusedOwnPreviousPatch: Story = {
  args: { population: { region: 'kr', tier: 'emerald_plus', version: '16.23' } }
}
/**
 * The selected population has a verified build without all six sections (the usual case while a
 * patch is running): its own previous patch has them.
 */
export const PanelIncomplete: Story = {
  args: {
    reason: 'incomplete',
    population: { region: 'kr', tier: 'emerald_plus', version: '16.23' }
  }
}
/** Incomplete, and the complete build comes from the same rank worldwide. */
export const PanelIncompleteWorldwide: Story = { args: { reason: 'incomplete' } }
export const PanelIncompleteNarrow: Story = {
  args: {
    reason: 'incomplete',
    population: { region: 'kr', tier: 'emerald_plus', version: '16.23' }
  },
  parameters: { akariStoryPanelMaxWidth: 300 }
}
/** A population on the selected patch (no rung of today's ladder is): the patch is left out. */
export const PanelSamePatch: Story = {
  args: { population: { region: 'global', tier: 'emerald_plus', version: '16.24' } }
}
/** The selected region is already worldwide: only the patch differs. */
export const PanelWorldwideSelected: Story = {
  args: {
    selected: { region: 'global', tier: 'master_plus', version: '16.24' },
    population: { region: 'global', tier: 'master_plus', version: '16.23' }
  }
}
export const PanelNarrow: Story = { parameters: { akariStoryPanelMaxWidth: 300 } }
/** The previous-patch build names a rune or an item the client no longer has: shown, not written. */
export const PanelUnchecked: Story = { args: { check: 'unknown' } }
export const PanelUncheckedNarrow: Story = {
  args: { check: 'unknown' },
  parameters: { akariStoryPanelMaxWidth: 300 }
}
export const PanelItemUnavailable: Story = { args: { check: 'itemUnavailable' } }
export const PanelPatchComparison: Story = {
  args: {
    reason: 'incomplete',
    population: { region: 'kr', tier: 'emerald_plus', version: '16.23' },
    expanded: true,
    choiceName: () => '召唤：艾黎 + 坚决',
    comparison: {
      version: '16.24',
      changed: [{ section: 'runes', ids: [8214, 8400], pickRate: 0.3729, runnerUpRate: 0.3591 }],
      same: ['boots']
    }
  },
  parameters: { akariStoryPanelMaxWidth: 300 }
}
/** Next to the win rate and the game count of the champion card. */
export const Header: Story = { args: { variant: 'header' } }
/** Too narrow for one line: it wraps between region, rank and patch; nothing is cut off. */
export const HeaderNarrow: Story = {
  args: { variant: 'header' },
  parameters: { akariStoryPanelMaxWidth: 180 }
}
/** Narrower than a single piece: that piece breaks rather than overflow or disappear. */
export const HeaderTiny: Story = {
  args: { variant: 'header' },
  parameters: { akariStoryPanelMaxWidth: 70 }
}
