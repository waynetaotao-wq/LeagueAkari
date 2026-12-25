/** What the main process publishes about the player's own respawn timer. */
export interface RespawnTimerInfo {
  /** Seconds until the respawn; 0 while alive. */
  timeLeft: number
  /** Length of the death being counted down, or of the last one. 0 while nothing is tracked. */
  totalTime: number
  isDead: boolean
}

/**
 * Whether a change of the timer means that the player has just respawned.
 *
 * [lolps] "No longer dead" alone is not enough: when the game ends or the timer is switched off
 * during a death, the main process stops tracking and publishes all zeros, and nobody came back
 * to life. A respawn seen in a running game still carries the length of the death it ended.
 */
export function hasRespawned(previous: RespawnTimerInfo, current: RespawnTimerInfo) {
  return previous.isDead && !current.isDead && current.totalTime > 0
}
