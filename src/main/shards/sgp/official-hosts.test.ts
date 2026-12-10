import { describe, expect, it } from 'vitest'

import { BUILTIN_SGP_LEAGUE_SERVERS_CONFIG } from '../akari-api/builtin'
import { isOfficialSgpBaseUrl } from './official-hosts'

describe('addresses that may receive the game client tokens', () => {
  it('accepts every address of the built-in server list', () => {
    const addresses = Object.values(BUILTIN_SGP_LEAGUE_SERVERS_CONFIG.servers).flatMap((server) =>
      [server.matchHistory, server.common].filter((address): address is string => !!address)
    )

    expect(addresses.length).toBeGreaterThan(20)
    expect(addresses.filter((address) => !isOfficialSgpBaseUrl(address))).toEqual([])
  })

  it.each([
    'http://usw2-red.pp.sgp.pvp.net',
    'https://example.com',
    'https://pvp.net.example.com',
    'https://examplepvp.net',
    'https://usw2-red.pp.sgp.pvp.net@example.com',
    'https://user:secret@usw2-red.pp.sgp.pvp.net',
    'https://lol.qq.com.example.com',
    'https://127.0.0.1',
    'usw2-red.pp.sgp.pvp.net',
    ''
  ])('refuses %s', (address) => {
    expect(isOfficialSgpBaseUrl(address)).toBe(false)
  })

  it('accepts a port and a path on an official host', () => {
    expect(isOfficialSgpBaseUrl('https://usw2-red.pp.sgp.pvp.net:443/path')).toBe(true)
    expect(isOfficialSgpBaseUrl('https://HN1-K8S-SGP.LOL.QQ.COM:21019')).toBe(true)
  })
})
