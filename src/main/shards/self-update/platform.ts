/**
 * [lolps] The customised build is delivered through its own GitHub releases. The official update
 * channel only knows official builds: once it offers a version newer than this build's, the
 * updater would download it and, on quit, unpack it over the install folder, replacing the
 * customised build with the official one. So the self-update never runs here.
 */
export const SELF_UPDATE_ENABLED_IN_THIS_BUILD = false

/** Whether the bundled updater program can run on this platform at all. */
function isUpdaterPlatform(platform: NodeJS.Platform, arch: string) {
  return platform === 'win32' && arch === 'x64'
}

export function shouldRunSelfUpdateLifecycle(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
) {
  return SELF_UPDATE_ENABLED_IN_THIS_BUILD && isUpdaterPlatform(platform, arch)
}

export function shouldDownloadUpdateArchive(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
) {
  return shouldRunSelfUpdateLifecycle(platform, arch)
}

export function shouldApplyDownloadedUpdate(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
) {
  return shouldRunSelfUpdateLifecycle(platform, arch)
}

export function shouldLaunchUpdaterOnQuit(
  isPackaged: boolean,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
) {
  return isPackaged && shouldApplyDownloadedUpdate(platform, arch)
}

/** Removing the app with the updater program is the user's own action and stays available. */
export function shouldUninstallWithUpdater(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
) {
  return isUpdaterPlatform(platform, arch)
}
