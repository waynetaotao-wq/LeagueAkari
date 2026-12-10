/** The domains Riot and Tencent run the game's own services on. */
const OFFICIAL_HOST_SUFFIXES = ['.pvp.net', '.lol.qq.com']

/**
 * [lolps] Whether a server address may receive the game client's tokens.
 *
 * The list of server addresses is a document fetched from the upstream project's server. A wrong
 * or tampered entry would otherwise send the player's session and entitlement tokens to whatever
 * host it names, so only https addresses on the game's own domains are accepted.
 */
export function isOfficialSgpBaseUrl(baseUrl: string) {
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    return false
  }

  if (url.protocol !== 'https:' || url.username || url.password) {
    return false
  }

  const host = url.hostname.toLowerCase()
  return OFFICIAL_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
}
