import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { defineComponent, h } from 'vue'

import { type PlayerCardTagTone, playerCardTagClass } from './tone'

// [lolps] 2026-12-30. Every tag on a player card takes one of five tones instead of a colour of
// its own. This page shows the tones in the width of a real card, with the labels a ranked
// champion select actually produces.
const ROWS: Array<{ title: string; tags: Array<[PlayerCardTagTone, string]> }> = [
  {
    title: '一张常见的队友卡片',
    tags: [
      ['good', '难抓'],
      ['neutral', '2.2 单杀']
    ]
  },
  {
    title: '自己的卡片',
    tags: [
      ['self', '自己'],
      ['notable', '闪现异位'],
      ['neutral', '3.8 单杀']
    ]
  },
  {
    title: '状态不好的队友',
    tags: [
      ['bad', '4 连败'],
      ['bad', '好抓'],
      ['neutral', '1.6 单杀']
    ]
  },
  {
    title: '全部五种',
    tags: [
      ['self', '自己'],
      ['good', '4 连胜'],
      ['good', '极高胜率'],
      ['bad', '非常好抓'],
      ['notable', '遇到过'],
      ['notable', '已标记'],
      ['neutral', '伤害 27%'],
      ['neutral', '视野分 21'],
      ['neutral', '生涯隐藏']
    ]
  }
]

const TagTonesDemo = defineComponent({
  name: 'TagTonesDemo',
  setup() {
    return () =>
      h(
        'div',
        { class: 'flex flex-wrap gap-3' },
        ROWS.map((row) =>
          h(
            'div',
            {
              class:
                'box-border flex w-60 flex-col rounded border border-neutral-900/20 bg-neutral-100/90 p-2 dark:border-white/10 dark:bg-neutral-900/90'
            },
            [
              h('div', { class: 'mb-2 text-xs text-black/60 dark:text-white/60' }, row.title),
              h(
                'div',
                { class: 'mb-1 flex flex-wrap gap-1' },
                row.tags.map(([tone, text]) => h('div', { class: playerCardTagClass(tone) }, text))
              )
            ]
          )
        )
      )
  }
})

const meta = {
  title: 'Renderer Shared/Ongoing Game/Player Card Tags',
  component: TagTonesDemo,
  parameters: { akariStoryPanelMaxWidth: 1100 }
} satisfies Meta<typeof TagTonesDemo>

export default meta
type Story = StoryObj<typeof meta>
export const Tones: Story = {}
