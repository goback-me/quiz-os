import { prisma } from '@/lib/prisma'
import type { Caller } from './keys'
import { ToolError, toolsFor } from './tools'

// Quiz OS as a Claude connector: MCP over Streamable HTTP, stateless JSON (same design as the
// Hive Brain connector). Someone adds https://<site>/api/mcp/<key> as a custom connector in
// Claude, and their Claude builds and edits quizzes through the tools in ./tools.ts.

const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05']

export type Rpc = { jsonrpc: '2.0'; id?: string | number | null; method: string; params?: Record<string, unknown> }
export type RpcResult = { jsonrpc: '2.0'; id: string | number | null; result?: unknown; error?: { code: number; message: string } }

async function instructions(caller: Caller) {
  const scope = caller.clientId
    ? `This connector belongs to one client, ${(await prisma.client.findUnique({ where: { id: caller.clientId }, select: { name: true } }))?.name ?? 'unknown'}: you can only see and change that client's quizzes.`
    : 'This is an agency connector: you can work on every client.'
  return `You are connected to Quiz OS, Hive Social's quiz and lead-form builder. ${scope}

How to work:
- Read quiz_format_guide before creating or restructuring a quiz.
- New quizzes start as drafts. Show the person what you made (the builderUrl previews it) and only use set_quiz_status "live" when they say so.
- To change a quiz: get_quiz, then update_quiz with only the settings that change and the "version" from get_quiz. Use dry_run to check a big change first.
- A LIVE quiz is on real ads and client sites. Ask before changing one (allow_live_edit), keep existing step ids, option values and field names (leads are keyed by them), and prefer duplicate_quiz for bigger reworks or A/B variants.
- update_client_brand restyles every quiz of the client; for one quiz use themeOverride in update_quiz.
- Every change keeps the previous version: list_quiz_versions / restore_quiz_version undo it. Nothing can be deleted here; pause a quiz to take it down.
- When a tool returns errors, fix them and try again; tell the person about any warnings that matter.`
}

export async function handleRpc(msg: Rpc, caller: Caller): Promise<RpcResult | null> {
  const id = msg.id ?? null
  const ok = (result: unknown): RpcResult => ({ jsonrpc: '2.0', id, result })
  const fail = (code: number, message: string): RpcResult => ({ jsonrpc: '2.0', id, error: { code, message } })
  if (msg.id === undefined) return null // notifications get no reply

  switch (msg.method) {
    case 'initialize': {
      const asked = String(msg.params?.protocolVersion ?? '')
      return ok({
        protocolVersion: SUPPORTED.includes(asked) ? asked : SUPPORTED[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'quiz-os', title: 'Quiz OS', version: '1.0.0' },
        instructions: await instructions(caller),
      })
    }
    case 'ping':
      return ok({})
    case 'tools/list':
      return ok({
        tools: toolsFor(caller).map((t) => ({
          name: t.name,
          title: t.title,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: { title: t.title, readOnlyHint: t.readOnly, destructiveHint: false, openWorldHint: false },
        })),
      })
    case 'tools/call': {
      const name = String(msg.params?.name ?? '')
      const tool = toolsFor(caller).find((t) => t.name === name)
      if (!tool) return fail(-32602, `Unknown tool: ${name}`)
      const args = msg.params?.arguments
      try {
        const out = await tool.run(args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {}, caller)
        const text = typeof out === 'string' ? out : JSON.stringify(out, null, 2)
        const isError = typeof out === 'object' && out !== null && 'errors' in out
        return ok({ content: [{ type: 'text', text }], isError })
      } catch (e) {
        if (e instanceof ToolError) return ok({ content: [{ type: 'text', text: e.message }], isError: true })
        console.error('[mcp]', name, e)
        return ok({ content: [{ type: 'text', text: 'Quiz OS hit an unexpected error running that. Nothing was half-saved; try again.' }], isError: true })
      }
    }
    case 'resources/list':
      return ok({ resources: [] })
    case 'resources/templates/list':
      return ok({ resourceTemplates: [] })
    case 'prompts/list':
      return ok({ prompts: [] })
    default:
      return fail(-32601, `Method not found: ${msg.method}`)
  }
}
