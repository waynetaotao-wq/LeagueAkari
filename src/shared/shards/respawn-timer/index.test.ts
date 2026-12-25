import { describe, expect, it } from 'vitest'

import { type RespawnTimerInfo, hasRespawned } from '.'

const dead = (timeLeft: number, totalTime: number): RespawnTimerInfo => ({
  isDead: true,
  timeLeft,
  totalTime
})
const alive = (totalTime: number): RespawnTimerInfo => ({ isDead: false, timeLeft: 0, totalTime })
/** What the main process publishes while it tracks nothing: no game, or switched off. */
const idle = alive(0)

describe('hasRespawned', () => {
  it('is true when a death that was being counted down ends', () => {
    expect(hasRespawned(dead(0.4, 31.5), alive(31.5))).toBe(true)
  })

  it('is false when the timer merely stops being tracked during a death', () => {
    // The game ended, or the timer was switched off: nobody came back to life.
    expect(hasRespawned(dead(12, 31.5), idle)).toBe(false)
  })

  it('is false for every change that does not end a death', () => {
    expect(hasRespawned(idle, dead(31.5, 31.5))).toBe(false)
    expect(hasRespawned(dead(31.5, 31.5), dead(30.5, 31.5))).toBe(false)
    expect(hasRespawned(alive(31.5), alive(31.5))).toBe(false)
    expect(hasRespawned(alive(31.5), idle)).toBe(false)
    expect(hasRespawned(idle, idle)).toBe(false)
  })
})
