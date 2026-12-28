import type { Meta, StoryObj } from '@storybook/vue3-vite'

import SpecialistCard from './SpecialistCard.vue'
import {
  AHRI,
  DARIUS,
  GAREN,
  LEE_SIN,
  STRONGER,
  SYNDRA,
  type StoryScene,
  storyCard
} from './story-fixtures'

// The card of the specialist games ("绝活实战"): one fixed public account per champion. The
// first stories are Zed99's; the last ones show the same card for another champion's specialist.
const meta = {
  title: 'OP.GG/Specialist Card',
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

/** Another champion's specialist: Orianna mid against Ahri. Its own label, account and games. */
export const AnotherSpecialistMidLane = story({
  specialist: STRONGER,
  lane: 'middle',
  target: { id: AHRI, reason: 'assigned' }
})

/** That specialist played the top-lane opponent in mid only: the remark names this account. */
export const AnotherSpecialistTopLaneWithMidGame = story({
  specialist: STRONGER,
  lane: 'top',
  target: { id: SYNDRA, reason: 'predicted' }
})

/** That specialist has not met the opponent: its own champion is named, nobody else's games. */
export const AnotherSpecialistWithoutRecord = story({
  specialist: STRONGER,
  lane: 'middle',
  target: { id: LEE_SIN, reason: 'manual' }
})

/** During the game as that champion: its specialist's shop path. */
export const AnotherSpecialistInGame = story(
  { specialist: STRONGER, lane: 'middle', target: { id: AHRI, reason: 'assigned' }, inGame: true },
  640
)

/**
 * That account changed its Riot ID (a made-up one here) and is followed. The card keeps its
 * title. Open the details: the header names the account as it is called now, a line says what
 * it was called, and the two links lead to the new name.
 */
export const RenamedAccountFollowed = story({
  specialist: STRONGER,
  lane: 'middle',
  target: { id: AHRI, reason: 'assigned' },
  renamedTo: { gameName: 'New Name', tagLine: 'KR2' }
})

/**
 * That account left its registered Riot ID and has not played since: its games are still read,
 * but nothing says what it is called now. Open the details: the header shows the card's title
 * in place of a Riot ID, a line says why, and there are no profile links.
 */
export const RenamedAccountNotNamedYet = story({
  specialist: STRONGER,
  lane: 'middle',
  target: { id: AHRI, reason: 'assigned' },
  unnamed: true
})

/** The account changed its Riot ID before it was ever read here: the card says what helps. */
export const RenamedAccountLost = story({
  specialist: STRONGER,
  lane: 'middle',
  target: { id: AHRI, reason: 'assigned' },
  lost: true
})
