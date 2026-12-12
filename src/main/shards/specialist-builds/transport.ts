export type SpecialistFetch = (url: string, init: RequestInit) => Promise<Response>

export class SourceError extends Error {
  constructor(public readonly limited = false) {
    super(limited ? 'rate-limited' : 'invalid-response')
  }
}

/** Public endpoints only. Do not forward cookies, follow redirects or surface response bodies in logs. */
export async function request(
  fetcher: SpecialistFetch,
  url: string,
  signal: AbortSignal,
  init: RequestInit = {},
  maxBytes = 512 * 1024
) {
  const response = await fetcher(url, {
    ...init,
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.any([signal, AbortSignal.timeout(12000)])
  })
  if (!response.ok || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel().catch(() => {})
    throw new SourceError(response.status === 429)
  }
  let body = ''
  if (response.body) {
    const reader = response.body.getReader()
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let size = 0
    try {
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        size += chunk.value.byteLength
        if (size > maxBytes) throw new SourceError()
        body += decoder.decode(chunk.value, { stream: true })
      }
      body += decoder.decode()
    } finally {
      await reader.cancel().catch(() => {})
    }
  }
  return { body, headers: response.headers }
}
