/**
 * [lolps] What a renderer is told about a running League client: enough to show it and to say
 * which one is meant. Nothing in here lets anyone talk to the client.
 */
export interface UxClientInfo {
  port: number
  pid: number
  region: string
  rsoPlatformId: string
}

/**
 * The command line of a running client, with its two passwords (`authToken` for the League
 * client, `riotClientAuthToken` for the Riot client).
 *
 * [lolps] Main process only: it is never synced to a renderer and never sent back by one.
 * A renderer names a client with a {@link UxClientSelector} and the main process looks the
 * passwords up in the command lines it read itself.
 */
export interface UxCommandLine extends UxClientInfo {
  authToken: string
  certificate: string
  riotClientPort: number
  riotClientAuthToken: string
}

/** [lolps] How a renderer names the client it means: by the process id shown in its list. */
export interface UxClientSelector {
  pid: number
}

/** [lolps] The part of a command line that may be shown: copied field by field, nothing else. */
export function toUxClientInfo(client: UxClientInfo): UxClientInfo {
  const { port, pid, region, rsoPlatformId } = client
  return { port, pid, region, rsoPlatformId }
}
