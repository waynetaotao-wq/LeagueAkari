export type LatestWinsTaskStatus = 'completed' | 'skipped'

export type LatestWinsAsyncQueue = {
  enqueue: (task: () => void | Promise<void>) => Promise<LatestWinsTaskStatus>
  invalidate: () => void
  runExclusive: <T>(task: () => Promise<T>) => Promise<T>
}

/**
 * Serializes automatic loadout writes while allowing only the newest pending write to run.
 * A task that already started is allowed to finish; the newest task then runs after it so that
 * the final client state belongs to the latest matchup.
 */
export function createLatestWinsAsyncQueue(): LatestWinsAsyncQueue {
  let generation = 0
  let tail: Promise<void> = Promise.resolve()

  // The specialist import and the statistics panel own independent requests but share the same
  // LCU. An unrelated stats refresh may invalidate pending stats work, never a specialist import.
  const runExclusive = <T>(task: () => Promise<T>) => {
    const result = tail.then(task)

    // A failed write must not poison the serialization chain for the next, newer write.
    tail = result.then(
      () => undefined,
      () => undefined
    )

    return result
  }

  const enqueue: LatestWinsAsyncQueue['enqueue'] = (task) => {
    const taskGeneration = ++generation
    return runExclusive(async (): Promise<LatestWinsTaskStatus> => {
      if (taskGeneration !== generation) return 'skipped'
      await task()
      return 'completed'
    })
  }

  return {
    enqueue,
    runExclusive,
    invalidate: () => {
      generation++
    }
  }
}
