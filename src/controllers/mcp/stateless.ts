// The part of MCP 2026-07-28 every request carries: the version it speaks and
// the client's capabilities, both required, under reserved _meta keys
// (modelcontextprotocol.io/specification/2026-07-28/basic, read 2026-12-27).

import { isRecord } from '../../system/contract/event'

/** The versions served without a handshake, newest first. */
export const STATELESS_VERSIONS = ['2026-07-28'] as const

const VERSION_KEY = 'io.modelcontextprotocol/protocolVersion'
const CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities'

function metaOf(params: unknown): Record<string, unknown> {
  return isRecord(params) && isRecord(params._meta) ? params._meta : {}
}

/**
 * Whether the request is on a version without a handshake. Older clients put
 * other things in _meta (a progress token), so only the two required keys
 * count; server/discover exists in no older version.
 */
export function isStateless(method: string, params: unknown): boolean {
  if (method === 'initialize') return false
  const meta = metaOf(params)
  return method === 'server/discover' || VERSION_KEY in meta || CAPABILITIES_KEY in meta
}

export type MetaCheck = { kind: 'ok' } | { kind: 'malformed'; message: string } | { kind: 'unsupported'; requested: string }

export function checkMeta(params: unknown): MetaCheck {
  const meta = metaOf(params)
  const version = meta[VERSION_KEY]
  if (typeof version !== 'string') return { kind: 'malformed', message: `params._meta needs ${VERSION_KEY}, a string` }
  if (!STATELESS_VERSIONS.some((supported) => supported === version)) return { kind: 'unsupported', requested: version }
  if (!isRecord(meta[CAPABILITIES_KEY])) return { kind: 'malformed', message: `params._meta needs ${CAPABILITIES_KEY}, an object` }
  return { kind: 'ok' }
}
