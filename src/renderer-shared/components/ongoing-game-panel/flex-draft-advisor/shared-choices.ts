/**
 * [lolps] 手动选择在各窗口之间保持一致。
 *
 * 选人助手里有三样可以手动改：我的位置、对位、我会玩的英雄。主窗口和独立的对局窗口各有一个
 * 选人助手；记录和英雄数据窗口里的那一条跟的是主窗口的那一个。以前在对局窗口里改了，另外
 * 几处不知道。现在每个选人助手都把自己的手动选择交给主进程，也都跟着主进程里的那一份走：
 * 在哪个窗口改，各处都一样。
 *
 * 只在本次选人内有效（按选人编号区分），选人结束主进程就清掉。对位玩家在窗口之间按座位号
 * 传递，不传任何玩家标识。
 */
import type { DraftManualChoices } from '@shared/shards/draft-journal'
import type { ChampSelectSession } from '@shared/types/league-client/champ-select'
import { computed, watch } from 'vue'

import { draftKeyOf } from './advice-journal'
import { opponentChampionId } from './blind-model'
import type { DraftContext } from './model'
import type { DraftAdvisor } from './use-draft-advisor'

/** The choices of one champion select as they travel: everything but the select they belong to. */
export type DraftChoices = Omit<DraftManualChoices, 'draftKey'>

/** How an advisor reaches the choices the main process holds. */
export interface DraftChoicesChannel {
  /** What is held right now, of whatever champion select; null when nothing is. */
  read(): DraftManualChoices | null
  write(draftKey: string, choices: DraftChoices): void
}

const NOTHING: DraftChoices = { role: null, opponent: null, pool: null }
const same = (a: DraftChoices, b: DraftChoices) => JSON.stringify(a) === JSON.stringify(b)

/** A lane opponent as it is passed on: a locked champion as it is, a player by seat. */
function passOpponent(context: DraftContext, value: string | null) {
  if (!value || opponentChampionId(value)) return value
  const enemy = context.enemies.find((player) => player.puuid === value)
  return enemy ? `cell:${enemy.cellId}` : null
}

/** The other way round: the player who sits in that seat in this window's own session. */
function takeOpponent(context: DraftContext, value: string | null) {
  const seat = /^cell:(\d+)$/.exec(value ?? '')
  if (!seat) return value
  return context.enemies.find((player) => player.cellId === Number(seat[1]))?.puuid ?? null
}

/**
 * Binds one advisor's manual choices to the shared ones, both ways, for as long as its scope
 * lives. A change made in this advisor is written to the channel; a change that arrives through
 * the channel is applied to this advisor (and is not written back).
 */
export function useSharedDraftChoices(
  advisor: DraftAdvisor,
  session: () => ChampSelectSession | null,
  channel: DraftChoicesChannel
) {
  const key = computed(() =>
    advisor.context.value ? draftKeyOf(advisor.context.value, session()) : null
  )
  /** What this advisor has, as it would be passed on. */
  const local = computed((): DraftChoices | null => {
    const context = advisor.context.value
    return context
      ? {
          role: advisor.selectedRole.value,
          opponent: passOpponent(context, advisor.selectedOpponent.value),
          pool: advisor.comfortable.value
        }
      : null
  })
  /** What is held for this very champion select; choices of another select are not ours. */
  const shared = computed((): DraftChoices | null => {
    const held = channel.read()
    return held && held.draftKey === key.value
      ? { role: held.role, opponent: held.opponent, pool: held.pool }
      : null
  })
  // What this advisor and the main process last agreed on. Only a change away from it is the
  // user's (or the advisor's own, when a chosen opponent is no longer there) and is written;
  // a choice that merely cannot be shown in this window is never written back over the others.
  let synced: DraftChoices = local.value ?? NOTHING
  let syncedKey = key.value
  let applying = false

  watch(
    shared,
    (value) => {
      const context = advisor.context.value
      if (!value || !context || !local.value) return
      if (!same(value, local.value)) {
        applying = true
        try {
          advisor.selectedRole.value = value.role
          advisor.selectedOpponent.value = takeOpponent(context, value.opponent)
          advisor.comfortable.value = value.pool
        } finally {
          applying = false
        }
      }
      synced = local.value ?? NOTHING
      syncedKey = key.value
    },
    { immediate: true, flush: 'sync' }
  )
  watch(
    local,
    (value) => {
      if (applying || !value || !key.value) return
      if (key.value !== syncedKey) {
        // Another champion select: what the advisor holds now is where that one starts.
        syncedKey = key.value
        synced = value
        return
      }
      if (same(value, synced)) return
      synced = value
      channel.write(key.value, value)
    },
    { flush: 'sync' }
  )
}
