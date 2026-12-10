import { describe, expect, it, vi } from 'vitest'

import { registerDraftgapService } from './service'

const MASTERY_URL = '/lol-champion-mastery/v1/local-player/champion-mastery'

function createHarness() {
  /** 当前登录的账号，以及客户端会为它返回的熟练度 */
  const client = {
    puuid: 'made-up-puuid-a' as string | null,
    masteries: [{ championId: 1, championPoints: 52_000 }]
  }
  const handlers = new Map<string, (...args: any[]) => any>()
  const request = vi.fn(async ({ url }: { url: string }) => {
    if (url !== MASTERY_URL) {
      throw new Error(`unexpected request ${url}`)
    }
    return { data: client.masteries }
  })

  registerDraftgapService({
    ipc: {
      onCall: (_namespace: string, name: string, handler: (...args: any[]) => any) => {
        handlers.set(name, handler)
      }
    } as any,
    namespace: 'window-manager-main/draftgap-window',
    leagueClient: {
      data: {
        summoner: {
          get me() {
            return client.puuid ? { puuid: client.puuid } : null
          }
        }
      },
      request
    } as any,
    logger: { info: vi.fn(), warn: vi.fn() } as any
  })

  return { client, getMasteries: () => handlers.get('getMasteries')!({}), request }
}

describe('draftgap champion mastery', () => {
  it('asks the client once per account and reuses the answer', async () => {
    const { getMasteries, request } = createHarness()

    expect(await getMasteries()).toEqual({ 1: 52_000 })
    expect(await getMasteries()).toEqual({ 1: 52_000 })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('does not carry the mastery of one account over to the next account', async () => {
    const { client, getMasteries, request } = createHarness()
    expect(await getMasteries()).toEqual({ 1: 52_000 })

    // 换了一个账号登录
    client.puuid = 'made-up-puuid-b'
    client.masteries = [{ championId: 2, championPoints: 900 }]

    expect(await getMasteries()).toEqual({ 2: 900 })
    expect(await getMasteries()).toEqual({ 2: 900 })
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('keeps asking while the client has no answer yet', async () => {
    const { client, getMasteries, request } = createHarness()
    client.masteries = []

    expect(await getMasteries()).toEqual({})
    client.masteries = [{ championId: 1, championPoints: 52_000 }]
    expect(await getMasteries()).toEqual({ 1: 52_000 })
    expect(request).toHaveBeenCalledTimes(2)
  })
})
