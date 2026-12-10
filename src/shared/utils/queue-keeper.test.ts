import { describe, expect, it } from 'vitest'

import { QueueKeeper } from './queue-keeper'

/** A task that runs until its queue aborts it, the way a request waits for its answer. */
const untilAborted = () => {
  const started = Promise.withResolvers<void>()
  const task = ({ signal }: { signal?: AbortSignal }) =>
    new Promise<string>((_resolve, reject) => {
      started.resolve()
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  return { task, started: started.promise }
}

describe('QueueKeeper', () => {
  it('forgets a task once it has finished', async () => {
    const keeper = new QueueKeeper([{ id: 'main', options: { concurrency: 2 } }])

    await expect(
      keeper.add('main', 'load', async () => 'done', { tags: ['player'] })
    ).resolves.toBe('done')

    expect(keeper.hasTask('load')).toBe(false)
    expect(keeper.tags.has('player')).toBe(false)
  })

  it('keeps track of a task added again under the id of one that was just cancelled', async () => {
    const keeper = new QueueKeeper([{ id: 'main', options: { concurrency: 2 } }])
    const first = untilAborted()
    const cancelled = keeper.add('main', 'load', first.task, { tags: ['player'] })
    await first.started

    expect(keeper.cancelById('load')).toBe(true)
    const second = untilAborted()
    const replacement = keeper.add('main', 'load', second.task, { tags: ['player'] })

    // The cancelled task settles only now, after its replacement was registered.
    await expect(cancelled).rejects.toBeDefined()
    await second.started

    expect(keeper.hasTask('load')).toBe(true)
    // Leaving the lobby must still be able to stop it.
    expect(keeper.cancelByTags('player')).toBe(1)
    await expect(replacement).rejects.toBeDefined()
    expect(keeper.hasTask('load')).toBe(false)
    expect(keeper.tags.has('player')).toBe(false)
  })
})
