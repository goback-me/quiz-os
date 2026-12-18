import { createHash, randomBytes } from 'node:crypto'
import { prisma } from '@/lib/prisma'

// Server-only. Connector keys: "qos_" + 32 random bytes. Only the SHA-256 hash is stored, so a
// database leak doesn't hand out working connector URLs.

export const hashKey = (key: string) => createHash('sha256').update(key).digest('hex')

export function newConnectorKey() {
  const key = 'qos_' + randomBytes(32).toString('base64url')
  return { key, hash: hashKey(key), prefix: key.slice(0, 10) }
}

/** Who is calling: an agency key (every client) or one client's key. */
export type Caller = { keyId: string; keyName: string; clientId: string | null }

export async function callerForKey(key: string): Promise<Caller | null> {
  if (!/^qos_[A-Za-z0-9_-]{30,}$/.test(key)) return null
  const row = await prisma.mcpKey.findUnique({ where: { keyHash: hashKey(key) } })
  if (!row || row.revokedAt) return null
  // Touch lastUsedAt at most once a minute — enough for the admin list, no write per tool call.
  if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > 60_000) {
    await prisma.mcpKey.update({ where: { id: row.id }, data: { lastUsedAt: new Date() } }).catch(() => undefined)
  }
  return { keyId: row.id, keyName: row.name, clientId: row.clientId }
}
