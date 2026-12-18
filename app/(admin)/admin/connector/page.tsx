import { prisma } from '@/lib/prisma'
import ConnectorKeyForm from '@/components/admin/ConnectorKeyForm'
import ConfirmButton from '@/components/admin/ConfirmButton'

export const dynamic = 'force-dynamic'

const fmt = (d: Date | null) => (d ? d.toLocaleString('en-AU', { timeZone: 'Australia/Sydney', dateStyle: 'medium', timeStyle: 'short' }) : '—')

export default async function ConnectorPage() {
  const [keys, clients] = await Promise.all([
    prisma.mcpKey.findMany({ orderBy: { createdAt: 'desc' }, include: { client: { select: { name: true } } } }),
    prisma.client.findMany({ orderBy: { name: 'asc' }, select: { id: true, name: true } }),
  ])

  return (
    <div className="max-w-4xl">
      <h1 className="text-3xl font-semibold tracking-tight text-black mb-1">Claude Connector</h1>
      <p className="text-sm text-gray-500 mb-6">
        Lets Claude build, edit and launch quizzes. Make a key, then in Claude go to Settings → Connectors → Add custom
        connector and paste the connector URL. A client key only sees that client&apos;s quizzes; an agency key sees every client.
      </p>

      <ConnectorKeyForm clients={clients} createKey={createKey} />

      <div className="bg-white rounded-xl border border-gray-100 shadow-sm overflow-hidden mt-6">
        <div className="p-6 border-b border-gray-100">
          <h2 className="text-xl font-semibold text-black">Keys</h2>
        </div>
        {keys.length === 0 ? (
          <p className="p-6 text-sm text-gray-500">No keys yet.</p>
        ) : (
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-gray-100">
                <th className="p-4 text-xs font-medium text-gray-500">Name</th>
                <th className="p-4 text-xs font-medium text-gray-500">Access</th>
                <th className="p-4 text-xs font-medium text-gray-500">Created</th>
                <th className="p-4 text-xs font-medium text-gray-500">Last used</th>
                <th className="p-4 text-xs font-medium text-gray-500 text-right"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {keys.map((k) => (
                <tr key={k.id} className={k.revokedAt ? 'opacity-50' : ''}>
                  <td className="p-4 text-sm text-black">
                    {k.name}
                    <div className="text-xs text-gray-400 font-mono">{k.keyPrefix}…</div>
                  </td>
                  <td className="p-4 text-sm text-gray-600">{k.client ? k.client.name : 'All clients (agency)'}</td>
                  <td className="p-4 text-sm text-gray-600">{fmt(k.createdAt)}</td>
                  <td className="p-4 text-sm text-gray-600">{fmt(k.lastUsedAt)}</td>
                  <td className="p-4 text-right">
                    {k.revokedAt ? (
                      <span className="text-xs text-gray-500">Revoked {fmt(k.revokedAt)}</span>
                    ) : (
                      <div className="flex justify-end">
                        <ConfirmButton
                          label="Revoke"
                          confirmLabel="Revoke"
                          message={`Revoke "${k.name}"? Claude stops working with this key at once. Quizzes are not affected.`}
                          action={revokeKey.bind(null, k.id)}
                        />
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}

async function createKey(name: string, clientId: string): Promise<{ url?: string; error?: string }> {
  'use server'
  const { prisma } = await import('@/lib/prisma')
  const { newConnectorKey } = await import('@/lib/mcp/keys')
  const { getPublicSiteUrl } = await import('@/lib/site-url')
  const { revalidatePath } = await import('next/cache')
  const cleanName = name.trim().slice(0, 80)
  if (!cleanName) return { error: 'Give the key a name, e.g. who it is for.' }
  if (clientId && !(await prisma.client.findUnique({ where: { id: clientId }, select: { id: true } }))) {
    return { error: 'That client no longer exists.' }
  }
  const { key, hash, prefix } = newConnectorKey()
  await prisma.mcpKey.create({ data: { name: cleanName, keyHash: hash, keyPrefix: prefix, clientId: clientId || null } })
  revalidatePath('/admin/connector')
  return { url: `${getPublicSiteUrl()}/api/mcp/${key}` }
}

async function revokeKey(id: string) {
  'use server'
  const { prisma } = await import('@/lib/prisma')
  const { revalidatePath } = await import('next/cache')
  await prisma.mcpKey.update({ where: { id }, data: { revokedAt: new Date() } })
  revalidatePath('/admin/connector')
}
