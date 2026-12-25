import type { Meta, StoryObj } from '@storybook/vue3-vite'

import SpecialistCard from './SpecialistCard.vue'
import { AHRI, DARIUS, GAREN, LEE_SIN, type StoryScene, storyCard } from './story-fixtures'

const meta = {
  title: 'OP.GG/Zed99 Card',
  parameters: { akariStoryPanelMaxWidth: 520 }
} satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

const story = (scene: StoryScene, width?: number): Story => ({
  ...(width ? { parameters: { akariStoryPanelMaxWidth: width } } : {}),
  render: () => ({
    components: { SpecialistCard },
    setup: () => ({ card: storyCard(scene) }),
    template: '<SpecialistCard v-bind="card" />'
  })
})

/** Mid against the enemy mid, a mid game: the card as it always was, with no lane remark. */
export const MidLane = story({ lane: 'middle', target: { id: AHRI, reason: 'assigned' } })

/** Top against Garen. He only met Garen in mid, and the card says so. */
export const TopLaneWithMidGame = story({ lane: 'top', target: { id: GAREN, reason: 'assigned' } })

/** Top against Darius. His own top game is shown before the two newer mid games. */
export const TopLaneWithTopGame = story({ lane: 'top', target: { id: DARIUS, reason: 'assigned' } })

/** Mid against Lee Sin: the only game is a jungle game. Nothing of it is imported for a lane. */
export const MidLaneWithJungleGame = story({
  lane: 'middle',
  target: { id: LEE_SIN, reason: 'manual' }
})

/** No lane from the panel or the client: the guess is made for mid and labelled as one. */
export const UnknownLane = story({
  lane: 'middle',
  assumedLane: true,
  target: { id: AHRI, reason: 'predicted' }
})

/** The enemy top seat is known but only hovering. No other enemy is shown in its place. */
export const WaitingForTopSeat = story({ lane: 'top', pendingLane: true, target: null })

/** Top against a champion he has not met in any lane. */
export const TopLaneWithoutRecord = story({
  lane: 'top',
  target: { id: 54, reason: 'assigned' },
  enemyIds: [54, LEE_SIN, AHRI]
})

/** During the game: top against Garen with the mid game's shop path and the lane remark. */
export const InGameTopLaneWithMidGame = story(
  { lane: 'top', target: { id: GAREN, reason: 'assigned' }, inGame: true },
  640
)

/** During the game with no lane known: the opponent stays unconfirmed. */
export const InGameUnknownLane = story(
  { lane: null, target: { id: AHRI, reason: 'pending' }, inGame: true },
  640
)
