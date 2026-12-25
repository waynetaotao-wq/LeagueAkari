import 'reflect-metadata'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { MobxUtilsMain } from '../mobx-utils'
import { LeagueClientUxMain } from './index'

/** The League clients running on this computer, by process id, as their command lines. */
const machine = vi.hoisted(() => ({ commandLines: {} as Record<number, string> }))

vi.mock('@main/native', () => ({
  isElevated: true,
  getPidsByName: vi.fn(async () => Object.keys(machine.commandLines).map(Number)),
  getCommandLine: vi.fn(async (pid: number) => machine.commandLines[pid])
}))
vi.mock('@resources/elevate.exe?asset&asarUnpack', () => ({ default: 'elevate.exe' }))
vi.mock('@resources/rebuild_WMI.bat?asset&asarUnpack', () => ({ default: 'rebuild_WMI.bat' }))
vi.mock('../ipc', () => ({ AkariIpcMain: class {} }))
vi.mock('../logger-factory', () => ({ AkariLogger: class {}, LoggerFactoryMain: class {} }))
vi.mock('../setting-factory', () => ({ SettingFactoryMain: class {} }))

// Every value is made up.
const commandLine = (client: { pid: number; port: number; password: string; riotToken: string }) =>
  `"C:/Riot Games/League of Legends/LeagueClientUx.exe" "--riotclient-auth-token=${client.riotToken}" "--riotclient-app-port=${client.port + 1}" "--region=NA" "--rso_platform_id=NA1" "--remoting-auth-token=${client.password}" "--app-port=${client.port}" "--app-pid=${client.pid}"`
const FIRST = {
  pid: 4321,
  port: 51234,
  password: 'made-up-lcu-password',
  riotToken: 'made-up-riot'
}
const SECOND = { pid: 8765, port: 52345, password: 'made-up-second-one', riotToken: 'made-up-rc2' }
/** Nothing of this may reach a renderer. */
const SECRETS = /made-up|authToken|riotClientAuthToken|certificate|BEGIN CERTIFICATE/

const cleanups: Array<() => void | Promise<void>> = []

async function createLeagueClientUx() {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  /** Everything pushed to renderer windows, as the arguments of each event. */
  const pushed: unknown[][] = []
  const ipc = {
    onCall: vi.fn(),
    sendEvent: vi.fn(),
    sendEventToWebContents: (...args: unknown[]) => void pushed.push(args)
  }
  const mobxUtils = new MobxUtilsMain(ipc as any)
  const leagueClientUx = new LeagueClientUxMain(
    ipc as any,
    { create: () => logger } as any,
    { register: () => ({ applyToState: vi.fn(async () => {}) }) } as any,
    mobxUtils
  )
  cleanups.push(() => leagueClientUx.onDispose())
  await leagueClientUx.onInit()
  await vi.waitFor(() =>
    expect(leagueClientUx.state.launchedClients).toHaveLength(
      Object.keys(machine.commandLines).length
    )
  )

  /** A renderer window starts following the state and is handed what there is so far. */
  const openWindow = () =>
    mobxUtils.subscribeAndGetInitialState(
      { id: 7, on: vi.fn() } as any,
      LeagueClientUxMain.id,
      'state'
    )
  return { leagueClientUx, openWindow, pushed }
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  machine.commandLines = {}
})

describe('what renderers are told about the running League clients', () => {
  it('names each client by port, process id, region and platform, without its passwords', async () => {
    machine.commandLines = { [FIRST.pid]: commandLine(FIRST) }
    const { leagueClientUx, openWindow, pushed } = await createLeagueClientUx()

    const initial = openWindow()
    expect(initial.launchedClients.value).toEqual([
      { port: 51234, pid: 4321, region: 'NA', rsoPlatformId: 'NA1' }
    ])
    expect(JSON.stringify(initial)).not.toMatch(SECRETS)

    // A second client is started: the windows that follow the state are told the same way.
    machine.commandLines[SECOND.pid] = commandLine(SECOND)
    await leagueClientUx.update()

    expect(pushed.at(-1)?.slice(3)).toEqual([
      'launchedClients',
      [
        { port: 51234, pid: 4321, region: 'NA', rsoPlatformId: 'NA1' },
        { port: 52345, pid: 8765, region: 'NA', rsoPlatformId: 'NA1' }
      ],
      { action: 'update', raw: true }
    ])
    expect(JSON.stringify(pushed)).not.toMatch(SECRETS)
  })

  it('keeps the passwords in the main process, where connecting needs them', async () => {
    machine.commandLines = { [FIRST.pid]: commandLine(FIRST) }
    const { leagueClientUx } = await createLeagueClientUx()

    expect(leagueClientUx.state.launchedClients).toEqual([
      expect.objectContaining({
        pid: 4321,
        port: 51234,
        authToken: 'made-up-lcu-password',
        riotClientPort: 51235,
        riotClientAuthToken: 'made-up-riot'
      })
    ])
  })

  it('does not push the list again when nothing about it changed', async () => {
    machine.commandLines = { [FIRST.pid]: commandLine(FIRST) }
    const { leagueClientUx, openWindow, pushed } = await createLeagueClientUx()
    openWindow()

    await leagueClientUx.update()
    await leagueClientUx.update()

    expect(pushed).toEqual([])
  })
})
