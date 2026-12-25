import type { Meta, StoryObj } from '@storybook/vue3-vite'

import BlindDraftAdviceDemo from './BlindDraftAdviceDemo.vue'

/** [lolps] 单双排位 / 灵活排位（对手身份不可见）的选人助手预览。 */
const meta = {
  title: 'Renderer Shared/Ongoing Game/Blind Draft Advisor',
  component: BlindDraftAdviceDemo,
  parameters: { akariStoryPanelMaxWidth: 1550 }
} satisfies Meta<typeof BlindDraftAdviceDemo>

export default meta
type Story = StoryObj<typeof meta>
export const BanPhase: Story = {}
export const BanHover: Story = { args: { initialScenario: 'banHover' } }
export const BanAllyIntent: Story = { args: { initialScenario: 'banAllyIntent' } }
export const FirstPick: Story = { args: { initialScenario: 'firstPick' } }
export const OpponentLocked: Story = { args: { initialScenario: 'opponentLocked' } }
export const OpponentUnclear: Story = { args: { initialScenario: 'opponentUnclear' } }
export const SelfLocked: Story = { args: { initialScenario: 'selfLocked' } }
export const OffRole: Story = { args: { initialScenario: 'offRole' } }
export const OffRoleMastery: Story = { args: { initialScenario: 'offRoleMastery' } }
export const OldMain: Story = { args: { initialScenario: 'oldMain' } }
export const NoHistory: Story = { args: { initialScenario: 'noHistory' } }
export const NoStatistics: Story = { args: { initialScenario: 'noStatistics' } }
export const NewPatch: Story = { args: { initialScenario: 'newPatch' } }
export const Loading: Story = { args: { initialScenario: 'loading' } }
export const FlexBan: Story = { args: { initialScenario: 'flexBan' } }
export const LinkedAccounts: Story = { args: { initialScenario: 'linkedAccounts' } }
export const LinkedMasteryOnly: Story = { args: { initialScenario: 'linkedMasteryOnly' } }
export const Scoreboard: Story = { args: { initialScenario: 'scoreboard' } }
export const ScoreboardOpen: Story = { args: { initialScenario: 'scoreboardOpen' } }
export const ScoreboardFew: Story = { args: { initialScenario: 'scoreboardFew' } }
export const ScoreboardEmpty: Story = { args: { initialScenario: 'scoreboardEmpty' } }
