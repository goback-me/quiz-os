import { callerForKey } from '@/lib/mcp/keys'
import { handleRpc, type Rpc } from '@/lib/mcp/server'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// MCP Streamable HTTP endpoint, stateless: every POST carries JSON-RPC and gets JSON back.
// The key in the address says who is calling (made on the admin's Claude Connector page).
// Not behind Clerk (middleware.ts only matches /admin and /api/admin) — the key is the auth.
export async function POST(req: Request, { params }: { params: { key: string } }) {
  const caller = await callerForKey(params.key)
  if (!caller) {
    return Response.json(
      { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unknown or revoked Quiz OS connector key. Make a new one on the Claude Connector page in the Quiz OS admin.' } },
      { status: 401 }
    )
  }

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, { status: 400 })
  }
  const batch = Array.isArray(body)
  const msgs = (batch ? body : [body]) as Rpc[]
  const replies = []
  for (const m of msgs) {
    if (!m || typeof m !== 'object' || typeof m.method !== 'string') continue // a response to us, or junk
    const r = await handleRpc(m, caller)
    if (r) replies.push(r)
  }
  if (!replies.length) return new Response(null, { status: 202 })
  return Response.json(batch ? replies : replies[0])
}

// No server-to-client stream.
export async function GET() {
  return new Response('Method Not Allowed', { status: 405, headers: { allow: 'POST' } })
}

export async function DELETE() {
  return new Response(null, { status: 204 })
}
