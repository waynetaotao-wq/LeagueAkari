import { describe, expect, test } from 'vitest'

import {
  SELF_UPDATE_ENABLED_IN_THIS_BUILD,
  shouldApplyDownloadedUpdate,
  shouldDownloadUpdateArchive,
  shouldLaunchUpdaterOnQuit,
  shouldRunSelfUpdateLifecycle,
  shouldUninstallWithUpdater
} from './platform'

describe('self-update platform guards', () => {
  // [lolps] The official channel would replace the customised build with the official one.
  test('never downloads or applies an official update in the customised build', () => {
    expect(SELF_UPDATE_ENABLED_IN_THIS_BUILD).toBe(false)

    for (const [platform, arch] of [
      ['win32', 'x64'],
      ['win32', 'arm64'],
      ['darwin', 'x64'],
      ['darwin', 'arm64'],
      ['linux', 'x64']
    ] as const) {
      expect(shouldRunSelfUpdateLifecycle(platform, arch)).toBe(false)
      expect(shouldDownloadUpdateArchive(platform, arch)).toBe(false)
      expect(shouldApplyDownloadedUpdate(platform, arch)).toBe(false)
      expect(shouldLaunchUpdaterOnQuit(true, platform, arch)).toBe(false)
      expect(shouldLaunchUpdaterOnQuit(false, platform, arch)).toBe(false)
    }
  })

  test('keeps uninstalling with the updater on Windows x64 only', () => {
    expect(shouldUninstallWithUpdater('win32', 'x64')).toBe(true)
    expect(shouldUninstallWithUpdater('win32', 'arm64')).toBe(false)
    expect(shouldUninstallWithUpdater('darwin', 'x64')).toBe(false)
    expect(shouldUninstallWithUpdater('linux', 'x64')).toBe(false)
  })
})
