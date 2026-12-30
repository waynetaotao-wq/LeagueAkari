import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { ref } from 'vue'

import DraftAdviceStripView from './DraftAdviceStripView.vue'
import { createSummaryFixture } from './fixtures'

/** [lolps] 英雄数据窗口顶部的选人助手精简条。全部是模拟数据。 */
const CHAMPION_NAMES: Record<number, string> = {
  4: '卡牌大师',
  55: '不祥之刃',
  84: '离群之刺',
  103: '九尾妖狐',
  238: '影流之主',
  517: '解脱者'
}

const meta = {
  title: 'Renderer Shared/Ongoing Game/Draft Advice Strip',
  component: DraftAdviceStripView,
  // The champion-data window is about this wide.
  parameters: { akariStoryPanelMaxWidth: 530 },
  args: { championNames: CHAMPION_NAMES, collapsed: false, summary: createSummaryFixture('ban') },
  render: (args) => ({
    components: { DraftAdviceStripView },
    setup() {
      const collapsed = ref(args.collapsed)
      return { args, collapsed }
    },
    template: '<DraftAdviceStripView v-bind="args" v-model:collapsed="collapsed" />'
  })
} satisfies Meta<typeof DraftAdviceStripView>

export default meta
type Story = StoryObj<typeof meta>
export const BanPhase: Story = {}
export const BanPhaseLoading: Story = { args: { summary: createSummaryFixture('loading') } }
export const PickPhase: Story = { args: { summary: createSummaryFixture('pick') } }
export const Locked: Story = { args: { summary: createSummaryFixture('locked') } }
export const CollapsedBan: Story = { args: { collapsed: true } }
export const CollapsedPick: Story = {
  args: { collapsed: true, summary: createSummaryFixture('pick') }
}
/** 主窗口对局页里的样子：默认只有这三行，右上角是「完整面板」。 */
export const InMainWindow: Story = {
  args: { full: true, title: '选人助手' },
  parameters: { akariStoryPanelMaxWidth: 1100 }
}
