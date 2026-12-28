import { z } from 'zod'

import { SourceError } from './transport'

/** The OP.GG MCP server can return compact, typed records. Parse data only, never evaluate code. */
export function decodeRecords(text: string): unknown {
  const payload = text.trim().replace(/\r\n/g, '\n').split('\nOP.GG page:')[0].trim()
  if (payload.startsWith('{')) return JSON.parse(payload)
  const parts = payload.split('\n\n')
  if (parts.length !== 2) throw new SourceError()
  const definitions = new Map<string, string[]>()
  const names = /^[A-Za-z][A-Za-z0-9_]*$/
  for (const line of parts[0].split('\n')) {
    const match = /^class (\w+): (.+)$/.exec(line)
    if (!match || !names.test(match[1]) || definitions.has(match[1]) || definitions.size >= 32)
      throw new SourceError()
    const keys = match[2].split(',').map((field) => field.trim())
    if (
      keys.length > 64 ||
      keys.some((k) => !names.test(k) || k === 'constructor' || k === 'prototype') ||
      new Set(keys).size !== keys.length
    )
      throw new SourceError()
    definitions.set(match[1], keys)
  }

  const data = parts[1]
  const token =
    /\s*(?:("(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?|true|false|null)|(\[)|(\w+)\()/y
  let offset = 0
  let count = 0
  function read(depth: number): unknown {
    if (depth > 24 || ++count > 12000) throw new SourceError()
    token.lastIndex = offset
    const found = token.exec(data)
    if (!found) throw new SourceError()
    offset = token.lastIndex
    if (found[1]) return JSON.parse(found[1])
    const end = found[2] ? ']' : ')'
    const values: unknown[] = []
    if (data[offset] !== end) {
      for (;;) {
        values.push(read(depth + 1))
        if (data[offset] === end) break
        if (data[offset++] !== ',') throw new SourceError()
      }
    }
    offset++
    if (found[2]) return values
    const fields = definitions.get(found[3])
    if (!fields || fields.length !== values.length) throw new SourceError()
    return Object.fromEntries(fields.map((field, i) => [field, values[i]]))
  }
  const result = read(0)
  if (offset !== data.length) throw new SourceError()
  return result
}

const toolResult = z.object({
  isError: z.literal(false).optional(),
  structuredContent: z.record(z.string(), z.unknown()).nullish(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })).max(16)
})

export function readToolResult(value: unknown) {
  const result = toolResult.parse(value)
  if (result.structuredContent?.data) return result.structuredContent
  const record = result.content.find((part) => part.type === 'text')?.text
  if (!record) throw new SourceError()
  return decodeRecords(record)
}

export function readRpcResult(body: string, id: number): unknown {
  const frames = body.trimStart().startsWith('{')
    ? [body]
    : body
        .split(/\r?\n\r?\n/)
        .map((frame) =>
          frame
            .split(/\r?\n/)
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart())
            .join('\n')
        )
        .filter(Boolean)
  for (const frame of frames) {
    const envelope = JSON.parse(frame)
    if (envelope?.jsonrpc !== '2.0' || envelope.id !== id) continue
    if (!envelope.error && envelope.result) return envelope.result
    // The one refusal that is an answer: the server knows nobody under the Riot ID it was asked
    // for. Its text is compared, never shown or logged. ("Method not found" and the like are not
    // that answer.)
    const message: unknown = envelope.error?.message
    if (typeof message === 'string' && /\bsummoner not found\b/i.test(message))
      throw new SourceError(false, undefined, true)
  }
  throw new SourceError()
}
