import type { Meta, StoryObj } from '@storybook/vue3-vite'

import PostGameDemo from './PostGameDemo.vue'

/** [lolps] 赛后小结弹窗（440×780）各状态的预览。对局、胜点和基线数字全是编的。 */
const meta = {
  title: 'Post Game Window/Summary',
  component: PostGameDemo,
  parameters: { akariStoryPanelMaxWidth: 520 }
} satisfies Meta<typeof PostGameDemo>

export default meta
type Story = StoryObj<typeof meta>

/** 排位胜利：胜点上涨、今天净胜点、连胜，以及和平时比的一句话。 */
export const Win: Story = {}
/** 排位失败：胜点下跌、连败；基线不足 10 局时只说数字，不标好坏。 */
export const Loss: Story = { args: { initialScenario: 'loss' } }
/** 晋级，以及至少 20 局才出现的「明显」。 */
export const Promotion: Story = { args: { initialScenario: 'promotion' } }
/** 最占地方的组合（看英文时一句话占两行）：十个人仍要全部看得见，段位和胜点不能被截断。 */
export const Fullest: Story = { args: { initialScenario: 'fullest' } }
/** 上分日志还没把胜点记到这一局头上：「胜点结算中」，没有基线。 */
export const LpPending: Story = { args: { initialScenario: 'lpPending' } }
/** 只有客户端自己的数据（暂评）：SGP 的完整数据还没到。 */
export const Provisional: Story = { args: { initialScenario: 'provisional' } }
/** 重开：没有胜负、评分、名次和成就，也没有胜点。 */
export const Remake: Story = { args: { initialScenario: 'remake' } }
/** 暂不支持的模式（斗魂竞技场）：一句说明加关闭。 */
export const UnsupportedMode: Story = { args: { initialScenario: 'unsupportedMode' } }
/** 人机：五个电脑各有自己的评分和名次，没有名字的显示成「英雄（电脑）」。 */
export const BotGame: Story = { args: { initialScenario: 'botGame' } }
/** 匹配：没有胜点一行，只有和平时比的一句话。 */
export const NormalGame: Story = { args: { initialScenario: 'normalGame' } }
/** 正在取数据。 */
export const Loading: Story = { args: { initialScenario: 'loading' } }
/** 两个来源都没取到。 */
export const NotStored: Story = { args: { initialScenario: 'notStored' } }
