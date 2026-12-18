import type { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { encrypt } from '@/lib/crypto'
import { slugify } from '@/lib/slugify'
import { getPublicSiteUrl } from '@/lib/site-url'
import { formatAnswersForWebhook, type QuizSchema } from '@/lib/quiz-logic'
import {
  answerKeys,
  checkChange,
  fillMissingIds,
  isHttpUrl,
  validateQuizSchema,
  validateTheme,
  QUIZ_KEYS,
  STEP_TYPES,
  THEME_KEYS,
} from '@/lib/quiz-schema'
import type { Caller } from './keys'

// The Claude connector's tools. Every tool:
// - only sees the caller's own client when the key belongs to a client (lib/mcp/keys.ts),
// - validates with lib/quiz-schema.ts before writing, blocking only problems the change introduces,
// - saves the quiz's previous state as a QuizRevision before changing it (restore_quiz_version),
// - never deletes anything and never reveals webhook URLs or secrets.

export class ToolError extends Error {}

type Args = Record<string, unknown>
type JsonSchema = Record<string, unknown>
export type Tool = {
  name: string
  title: string
  description: string
  inputSchema: JsonSchema
  readOnly: boolean
  /** Only agency keys (not tied to one client) get this tool. */
  agencyOnly?: boolean
  run: (args: Args, caller: Caller) => Promise<unknown>
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------
function str(args: Args, key: string, required: true): string
function str(args: Args, key: string, required?: false): string | undefined
function str(args: Args, key: string, required = false): string | undefined {
  const v = args[key]
  if (v === undefined || v === null || v === '') {
    if (required) throw new ToolError(`"${key}" is required.`)
    return undefined
  }
  if (typeof v !== 'string') throw new ToolError(`"${key}" must be text.`)
  return v
}
const bool = (args: Args, key: string) => args[key] === true
function obj(args: Args, key: string, required = false): Record<string, unknown> | undefined {
  const v = args[key]
  if (v === undefined || v === null) {
    if (required) throw new ToolError(`"${key}" is required.`)
    return undefined
  }
  if (typeof v !== 'object' || Array.isArray(v)) throw new ToolError(`"${key}" must be a JSON object.`)
  return v as Record<string, unknown>
}

const site = () => getPublicSiteUrl()
const publicUrl = (clientSlug: string, quizSlug: string) => `${site()}/q/${clientSlug}/${quizSlug}`
const embedCode = (clientSlug: string, quizSlug: string) =>
  `<div data-quiz="${clientSlug}/${quizSlug}"></div>\n<script src="${site()}/embed.js" defer></script>`
const builderUrl = (clientId: string, quizId: string) => `${site()}/admin/clients/${clientId}/quizzes/${quizId}`
const sourceLabel = (caller: Caller, tool: string) => `Claude (${caller.keyName} key): ${tool}`

async function invalidateCache() {
  try {
    const { invalidatePublicQuizCache } = await import('@/lib/quiz-cache')
    invalidatePublicQuizCache()
  } catch (e) {
    // Outside a Next.js request (scripts/tests) there is no cache to clear; public pages
    // pick the change up within 60s anyway (lib/quiz-cache.ts).
    if (process.env.NODE_ENV !== 'test') console.warn('[mcp] cache invalidation skipped:', (e as Error).message)
  }
}

/** A client the caller may use. Client keys default to their own client and can't see others. */
async function clientFor(caller: Caller, clientId: string | undefined) {
  const id = clientId ?? caller.clientId
  if (!id) throw new ToolError('"clientId" is required (use list_clients to find it).')
  if (caller.clientId && id !== caller.clientId) throw new ToolError('Client not found.')
  const client = await prisma.client.findUnique({ where: { id } })
  if (!client) throw new ToolError('Client not found.')
  return client
}

async function quizFor(caller: Caller, quizId: string) {
  const quiz = await prisma.quiz.findUnique({ where: { id: quizId }, include: { client: true } })
  if (!quiz || (caller.clientId && quiz.clientId !== caller.clientId)) throw new ToolError('Quiz not found.')
  return quiz
}
type QuizWithClient = Awaited<ReturnType<typeof quizFor>>

function requireVersion(quiz: QuizWithClient, args: Args) {
  const version = str(args, 'version', true)
  if (version !== quiz.updatedAt.toISOString()) {
    throw new ToolError(
      `This quiz changed since you read it (your version ${version}, current ${quiz.updatedAt.toISOString()}) — someone may have edited it in the builder. Call get_quiz again and re-apply your change to the current version.`
    )
  }
}

async function uniqueQuizSlug(clientId: string, wanted: string, exceptQuizId?: string) {
  const base = slugify(wanted) || `quiz-${Date.now()}`
  const taken = new Set(
    (await prisma.quiz.findMany({ where: { clientId, NOT: exceptQuizId ? { id: exceptQuizId } : undefined }, select: { slug: true } })).map(
      (q) => q.slug
    )
  )
  let slug = base
  for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`
  return slug
}

/**
 * Writes a quiz change atomically: saves the current state as a revision, then updates — but only
 * if nobody else saved in between (optimistic lock on updatedAt).
 */
async function writeQuiz(quiz: QuizWithClient, caller: Caller, tool: string, data: Prisma.QuizUpdateManyMutationInput) {
  const updated = await prisma.$transaction(async (tx) => {
    const res = await tx.quiz.updateMany({ where: { id: quiz.id, updatedAt: quiz.updatedAt }, data })
    if (res.count === 0) throw new ToolError('This quiz was changed by someone else a moment ago. Call get_quiz again and retry.')
    await tx.quizRevision.create({
      data: {
        quizId: quiz.id,
        name: quiz.name,
        slug: quiz.slug,
        status: quiz.status,
        schema: quiz.schema as Prisma.InputJsonValue,
        source: sourceLabel(caller, tool),
      },
    })
    return tx.quiz.findUniqueOrThrow({ where: { id: quiz.id } })
  })
  await invalidateCache()
  return updated
}

const nameFrom = (schema: unknown) => {
  const h = (schema as { headline?: unknown })?.headline
  return (typeof h === 'string' && h.trim()) || 'Untitled Quiz'
}

function quizSummary(q: { id: string; name: string; slug: string; status: string; updatedAt: Date; clientId: string }, clientSlug: string) {
  return {
    quizId: q.id,
    name: q.name,
    slug: q.slug,
    status: q.status,
    updatedAt: q.updatedAt.toISOString(),
    publicUrl: publicUrl(clientSlug, q.slug),
    builderUrl: builderUrl(q.clientId, q.id),
  }
}

function leadStatus(s: { disqualified: boolean; disqualifyMsg: string | null }) {
  if (!s.disqualified) return 'qualified'
  return s.disqualifyMsg?.startsWith('soft:') ? 'soft_disqualified' : 'disqualified'
}

const DEFAULT_SCHEMA = {
  headline: 'Untitled Quiz',
  steps: [
    {
      id: 'q1',
      type: 'single_select',
      question: 'Your first question',
      options: [
        { label: 'Option A', value: 'option_a' },
        { label: 'Option B', value: 'option_b' },
      ],
    },
    {
      id: 'contact',
      type: 'contact_fields',
      fields: [
        { name: 'fullName', label: 'Full name', type: 'text', required: true },
        { name: 'email', label: 'Email', type: 'email', required: true },
      ],
    },
  ],
  endScreen: { heading: 'Thanks!' },
}

// ---------------------------------------------------------------------------------------------
// The quiz format guide (built from the same lists the validator uses, so it never drifts).
// ---------------------------------------------------------------------------------------------
export const FORMAT_GUIDE = `# Quiz OS quiz format

A quiz is one JSON object. Top-level settings: ${QUIZ_KEYS.join(', ')}.

- headline (required text): big title above the card; also becomes the quiz's name in the admin.
- subheadline (text), trustLine (text: part before the first comma shows bold), showHeadline / showQuestionNumber (true/false, default true).
- steps (required list): shown one at a time, in order. Step types: ${STEP_TYPES.join(', ')}.
  - single_select: { id, type, question, options } — picking an option moves on automatically.
  - multi_select: { id, type, question, options, buttonText? } — pick any, then Continue.
  - text_input: { id, type, question, inputType: "text"|"email"|"tel", required?, buttonText? }.
  - contact_fields: { id, type, heading?, buttonText?, fields: [{ name, label, type: "text"|"email"|"tel", required? }] }.
    Exactly one, and it must be the LAST step: its button is what submits the lead.
  - option: { label, value, description?, icon? (an emoji), disqualify? }.
    disqualify: true = hard (visitor is stopped at once, lead never sent); "soft" = visitor finishes, the lead is sent with leadStatus "soft_disqualified", then they see the disqualify outcome.
  - You may leave out step ids, option values and field names: they are generated. Once a quiz is live, keep
    existing ids/values/names unchanged — leads arrive keyed by them (answers.q1, answers.email) and the client's
    n8n/CRM mappings depend on them.
- disqualifyAction: { mode: "message", message? } or { mode: "redirect", redirectUrl } (full https URL). One outcome for the whole quiz.
- endScreen (required): { heading, subheading?, redirectUrl?, redirectParams? }.
  redirectUrl can hold {{answerKey}} or {{utm_source}} placeholders. redirectParams: [{ key, source: "field"|"fixed", value }]
  (value = an answer key for "field", literal text for "fixed").
- themeOverride: per-quiz colours on top of the client's brand. Keys: ${THEME_KEYS.join(', ')}.
  Colours as CSS colours ("#0f766e"); radius/fontSize/fieldBorderWidth/buttonBorderWidth as pixel numbers in text ("16"); cardShadow "on"/"off"; blank = use the client's value.
- trackingCode: HTML (pixel / GTM scripts) put in the public page's <head>. Agency keys only.

Statuses: draft (not public), live (public at its URL and embeds), paused (not public). New quizzes start as draft.

Example:
{
  "headline": "See if you qualify for a free roof inspection",
  "steps": [
    { "type": "single_select", "question": "What type of property?", "options": [
      { "label": "House", "icon": "🏠" }, { "label": "Apartment", "icon": "🏢", "disqualify": true } ] },
    { "type": "multi_select", "question": "What problems are you seeing?", "options": [
      { "label": "Leaks" }, { "label": "Cracked tiles" }, { "label": "Rust" } ] },
    { "type": "contact_fields", "heading": "Where should we send your quote?", "buttonText": "Get my quote", "fields": [
      { "name": "fullName", "label": "Full name", "type": "text", "required": true },
      { "name": "phone", "label": "Mobile", "type": "tel", "required": true },
      { "name": "email", "label": "Email", "type": "email", "required": true } ] }
  ],
  "disqualifyAction": { "mode": "message", "message": "Sorry, we only work on houses." },
  "endScreen": { "heading": "Thanks! We'll call you within 24 hours." }
}`

// ---------------------------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------------------------
const quizIdProp = { quizId: { type: 'string', description: 'The quiz id (from list_quizzes / get_client).' } }
const versionProp = {
  version: { type: 'string', description: 'The quiz "version" from your latest get_quiz. Protects against overwriting edits made meanwhile.' },
}
const liveProp = {
  allow_live_edit: {
    type: 'boolean',
    description: 'Required true to change a LIVE quiz (visitors see it at once). Only after the person has said yes to changing the live quiz.',
  },
}

export const TOOLS: Tool[] = [
  {
    name: 'quiz_format_guide',
    title: 'Quiz format guide',
    description: 'How a Quiz OS quiz is structured: step types, options, disqualify rules, end screen, theme keys, with an example. Read before creating or restructuring a quiz.',
    inputSchema: { type: 'object', properties: {} },
    readOnly: true,
    run: async () => FORMAT_GUIDE,
  },
  {
    name: 'list_clients',
    title: 'List clients',
    description: 'Clients this connector can work on, with their quizzes count. A client key only sees its own client.',
    inputSchema: { type: 'object', properties: {} },
    readOnly: true,
    run: async (_args, caller) => {
      const clients = await prisma.client.findMany({
        where: caller.clientId ? { id: caller.clientId } : {},
        orderBy: { name: 'asc' },
        include: { _count: { select: { quizzes: true } } },
      })
      return clients.map((c) => ({ clientId: c.id, name: c.name, slug: c.slug, active: c.isActive, quizzes: c._count.quizzes }))
    },
  },
  {
    name: 'get_client',
    title: 'Get client',
    description: "A client's brand theme and all its quizzes with status, links and lead counts.",
    inputSchema: { type: 'object', properties: { clientId: { type: 'string', description: 'Optional for a client key.' } } },
    readOnly: true,
    run: async (args, caller) => {
      const client = await clientFor(caller, str(args, 'clientId'))
      const quizzes = await prisma.quiz.findMany({
        where: { clientId: client.id },
        orderBy: { createdAt: 'asc' },
        include: { _count: { select: { submissions: true } } },
      })
      return {
        clientId: client.id,
        name: client.name,
        slug: client.slug,
        description: client.description,
        active: client.isActive,
        theme: client.theme,
        quizzes: quizzes.map((q) => ({ ...quizSummary(q, client.slug), leads: q._count.submissions })),
      }
    },
  },
  {
    name: 'list_quizzes',
    title: 'List quizzes',
    description: 'Quizzes for one client (or every client, for an agency key with no clientId), with status and links.',
    inputSchema: { type: 'object', properties: { clientId: { type: 'string' } } },
    readOnly: true,
    run: async (args, caller) => {
      const clientId = str(args, 'clientId') ?? caller.clientId ?? undefined
      if (clientId) await clientFor(caller, clientId)
      const quizzes = await prisma.quiz.findMany({
        where: clientId ? { clientId } : {},
        orderBy: [{ clientId: 'asc' }, { createdAt: 'asc' }],
        include: { client: { select: { slug: true, name: true } } },
      })
      return quizzes.map((q) => ({ client: q.client.name, ...quizSummary(q, q.client.slug) }))
    },
  },
  {
    name: 'get_quiz',
    title: 'Get quiz',
    description: 'One quiz in full: its schema JSON, status, public link, embed code, answer keys, and the "version" to pass back when changing it.',
    inputSchema: { type: 'object', properties: quizIdProp, required: ['quizId'] },
    readOnly: true,
    run: async (args, caller) => {
      const quiz = await quizFor(caller, str(args, 'quizId', true))
      const issues = validateQuizSchema(quiz.schema)
      return {
        ...quizSummary(quiz, quiz.client.slug),
        client: { clientId: quiz.client.id, name: quiz.client.name, slug: quiz.client.slug },
        version: quiz.updatedAt.toISOString(),
        embedCode: embedCode(quiz.client.slug, quiz.slug),
        hasOwnWebhook: quiz.webhookUrl !== null,
        answerKeys: answerKeys(quiz.schema),
        schema: quiz.schema,
        problems: issues.errors,
        warnings: issues.warnings,
      }
    },
  },
  {
    name: 'create_quiz',
    title: 'Create quiz',
    description:
      'Create a new quiz for a client. Always created as a draft (not public) — use set_quiz_status to go live once the person is happy. Leave schema out for a starter quiz. Set dry_run to only check the schema.',
    inputSchema: {
      type: 'object',
      properties: {
        clientId: { type: 'string', description: 'Optional for a client key.' },
        schema: { type: 'object', description: 'The full quiz JSON (see quiz_format_guide).' },
        slug: { type: 'string', description: 'URL part, e.g. "roof-inspection". Defaults to one made from the headline.' },
        dry_run: { type: 'boolean' },
      },
    },
    readOnly: false,
    run: async (args, caller) => {
      const client = await clientFor(caller, str(args, 'clientId'))
      const given = obj(args, 'schema')
      if (given && 'trackingCode' in given && caller.clientId) throw new ToolError('trackingCode can only be set with an agency key.')
      const { schema, notes } = fillMissingIds(given ?? DEFAULT_SCHEMA)
      const issues = checkChange(null, schema)
      if (issues.errors.length) return { saved: false, errors: issues.errors, warnings: issues.warnings }
      if (bool(args, 'dry_run')) return { saved: false, dryRun: true, ok: true, warnings: issues.warnings, generated: notes, schema }
      const slug = await uniqueQuizSlug(client.id, str(args, 'slug') ?? nameFrom(schema))
      const quiz = await prisma.quiz.create({
        data: { clientId: client.id, name: nameFrom(schema), slug, status: 'draft', schema: schema as Prisma.InputJsonValue },
      })
      return {
        saved: true,
        ...quizSummary(quiz, client.slug),
        version: quiz.updatedAt.toISOString(),
        warnings: issues.warnings,
        generated: notes,
        next: 'It is a draft: preview it in the builder (builderUrl), then set_quiz_status "live" when the person approves.',
      }
    },
  },
  {
    name: 'update_quiz',
    title: 'Update quiz',
    description:
      'Change a quiz. "changes" holds only the top-level settings to replace (e.g. {"headline": "..."} or the whole "steps" list); settings you leave out stay as they are; null removes one. Saves the previous version first (restore_quiz_version undoes it). Set dry_run to preview the result without saving.',
    inputSchema: {
      type: 'object',
      properties: {
        ...quizIdProp,
        ...versionProp,
        changes: { type: 'object', description: `Top-level settings to set. Allowed: ${QUIZ_KEYS.join(', ')}.` },
        ...liveProp,
        dry_run: { type: 'boolean' },
      },
      required: ['quizId', 'version', 'changes'],
    },
    readOnly: false,
    run: async (args, caller) => {
      const quiz = await quizFor(caller, str(args, 'quizId', true))
      requireVersion(quiz, args)
      const changes = obj(args, 'changes', true)!
      const old = (quiz.schema ?? {}) as Record<string, unknown>
      const merged: Record<string, unknown> = { ...old }
      for (const [k, v] of Object.entries(changes)) {
        if (v === null) delete merged[k]
        else merged[k] = v
      }
      if (caller.clientId && JSON.stringify(merged.trackingCode) !== JSON.stringify(old.trackingCode)) {
        throw new ToolError('trackingCode can only be changed with an agency key.')
      }
      const { schema, notes } = fillMissingIds(merged)
      if (JSON.stringify(schema) === JSON.stringify(old)) return { saved: false, message: 'No change — the quiz already looks like that.' }

      const issues = checkChange(old, schema)
      const lost = answerKeys(old).filter((k) => !answerKeys(schema).includes(k))
      if (lost.length) {
        issues.warnings.push(
          `Leads will no longer include ${lost.map((k) => `answers.${k}`).join(', ')} — anything in n8n/CRM mapped to them will be empty.`
        )
      }
      if (issues.errors.length) return { saved: false, errors: issues.errors, warnings: issues.warnings }
      if (bool(args, 'dry_run')) return { saved: false, dryRun: true, ok: true, warnings: issues.warnings, generated: notes, schema }
      if (quiz.status === 'live' && !bool(args, 'allow_live_edit')) {
        return {
          saved: false,
          needsConfirmation: true,
          message:
            'This quiz is LIVE — visitors would see the change straight away. Ask the person to confirm, then call again with allow_live_edit: true. For a bigger rework, duplicate_quiz and edit the draft copy instead.',
          warnings: issues.warnings,
        }
      }
      const updated = await writeQuiz(quiz, caller, 'update_quiz', { schema: schema as Prisma.InputJsonValue, name: nameFrom(schema) })
      return {
        saved: true,
        ...quizSummary(updated, quiz.client.slug),
        version: updated.updatedAt.toISOString(),
        changed: Object.keys(changes),
        warnings: issues.warnings,
        generated: notes,
      }
    },
  },
  {
    name: 'set_quiz_status',
    title: 'Set quiz status',
    description: 'Make a quiz live (public), paused or draft. Going live is blocked while the quiz has problems. Pausing is how to take a quiz down — nothing is ever deleted.',
    inputSchema: {
      type: 'object',
      properties: { ...quizIdProp, status: { type: 'string', enum: ['draft', 'live', 'paused'] } },
      required: ['quizId', 'status'],
    },
    readOnly: false,
    run: async (args, caller) => {
      const quiz = await quizFor(caller, str(args, 'quizId', true))
      const status = str(args, 'status', true)
      if (!['draft', 'live', 'paused'].includes(status)) throw new ToolError('status must be draft, live or paused.')
      if (status === quiz.status) return { saved: false, message: `Already ${status}.`, ...quizSummary(quiz, quiz.client.slug) }
      if (status === 'live') {
        const issues = validateQuizSchema(quiz.schema)
        if (issues.errors.length) return { saved: false, message: 'Fix these before going live.', errors: issues.errors }
        if (!quiz.client.isActive) issues.warnings.push('The client is switched off, so the quiz will not show until the client is active again.')
      }
      const updated = await writeQuiz(quiz, caller, 'set_quiz_status', { status })
      return { saved: true, ...quizSummary(updated, quiz.client.slug), version: updated.updatedAt.toISOString() }
    },
  },
  {
    name: 'duplicate_quiz',
    title: 'Duplicate quiz',
    description: 'Copy a quiz as a new draft (same questions, theme and webhook). The safe way to rework a live quiz or make a variant for an A/B test.',
    inputSchema: {
      type: 'object',
      properties: { ...quizIdProp, headline: { type: 'string', description: 'Optional new headline for the copy.' }, slug: { type: 'string' } },
      required: ['quizId'],
    },
    readOnly: false,
    run: async (args, caller) => {
      const source = await quizFor(caller, str(args, 'quizId', true))
      const schema = structuredClone(source.schema) as Record<string, unknown>
      const headline = str(args, 'headline')
      if (headline) schema.headline = headline
      const name = headline ?? `${source.name} (Copy)`
      const slug = await uniqueQuizSlug(source.clientId, str(args, 'slug') ?? `${source.slug}-copy`)
      const copy = await prisma.quiz.create({
        data: { clientId: source.clientId, name, slug, status: 'draft', schema: schema as Prisma.InputJsonValue, webhookUrl: source.webhookUrl },
      })
      return { saved: true, ...quizSummary(copy, source.client.slug), version: copy.updatedAt.toISOString() }
    },
  },
  {
    name: 'set_quiz_slug',
    title: 'Set quiz URL slug',
    description: "Change the quiz's URL part (/q/<client>/<slug>). Not allowed while live: it would break every link and embed already out there.",
    inputSchema: { type: 'object', properties: { ...quizIdProp, slug: { type: 'string' } }, required: ['quizId', 'slug'] },
    readOnly: false,
    run: async (args, caller) => {
      const quiz = await quizFor(caller, str(args, 'quizId', true))
      if (quiz.status === 'live') throw new ToolError('The quiz is live — changing its slug would break existing links and embeds. Pause it first, or duplicate it with a new slug.')
      const wanted = slugify(str(args, 'slug', true))
      if (!wanted) throw new ToolError('That slug is empty once cleaned up — use letters, numbers and hyphens.')
      const slug = await uniqueQuizSlug(quiz.clientId, wanted, quiz.id)
      if (slug === quiz.slug) return { saved: false, message: 'Slug unchanged.' }
      const updated = await writeQuiz(quiz, caller, 'set_quiz_slug', { slug })
      return { saved: true, ...quizSummary(updated, quiz.client.slug), note: slug !== wanted ? `"${wanted}" was taken, used "${slug}".` : undefined }
    },
  },
  {
    name: 'list_quiz_versions',
    title: 'List quiz versions',
    description: 'Earlier versions of a quiz saved before each connector change (newest first), for restore_quiz_version.',
    inputSchema: { type: 'object', properties: quizIdProp, required: ['quizId'] },
    readOnly: true,
    run: async (args, caller) => {
      const quiz = await quizFor(caller, str(args, 'quizId', true))
      const revs = await prisma.quizRevision.findMany({ where: { quizId: quiz.id }, orderBy: { createdAt: 'desc' }, take: 30 })
      return revs.map((r) => ({
        versionId: r.id,
        savedAt: r.createdAt.toISOString(),
        replacedBy: r.source,
        headline: nameFrom(r.schema),
        status: r.status,
        slug: r.slug,
        steps: Array.isArray((r.schema as { steps?: unknown[] })?.steps) ? (r.schema as { steps: unknown[] }).steps.length : 0,
      }))
    },
  },
  {
    name: 'restore_quiz_version',
    title: 'Restore quiz version',
    description: "Put a quiz's questions and settings back to an earlier version (status and slug stay as they are now). The current version is saved first, so this can be undone too.",
    inputSchema: {
      type: 'object',
      properties: { ...quizIdProp, versionId: { type: 'string' }, ...versionProp, ...liveProp },
      required: ['quizId', 'versionId', 'version'],
    },
    readOnly: false,
    run: async (args, caller) => {
      const quiz = await quizFor(caller, str(args, 'quizId', true))
      requireVersion(quiz, args)
      const rev = await prisma.quizRevision.findFirst({ where: { id: str(args, 'versionId', true), quizId: quiz.id } })
      if (!rev) throw new ToolError('Version not found for this quiz.')
      if (quiz.status === 'live' && !bool(args, 'allow_live_edit')) {
        return { saved: false, needsConfirmation: true, message: 'This quiz is LIVE. Confirm with the person, then call again with allow_live_edit: true.' }
      }
      const updated = await writeQuiz(quiz, caller, 'restore_quiz_version', { schema: rev.schema as Prisma.InputJsonValue, name: rev.name })
      return { saved: true, restoredFrom: rev.createdAt.toISOString(), ...quizSummary(updated, quiz.client.slug), version: updated.updatedAt.toISOString() }
    },
  },
  {
    name: 'quiz_results',
    title: 'Quiz results',
    description: 'How a quiz is performing over the last N days: leads, qualified vs disqualified, webhook delivery, and how often each answer option was picked.',
    inputSchema: { type: 'object', properties: { ...quizIdProp, days: { type: 'number', description: 'Default 30.' } }, required: ['quizId'] },
    readOnly: true,
    run: async (args, caller) => {
      const quiz = await quizFor(caller, str(args, 'quizId', true))
      const days = Math.min(Math.max(Number(args.days) || 30, 1), 365)
      const since = new Date(Date.now() - days * 864e5)
      const subs = await prisma.submission.findMany({
        where: { quizId: quiz.id, createdAt: { gte: since } },
        select: { answers: true, disqualified: true, disqualifyMsg: true, webhookStatus: true },
        take: 10_000,
      })
      const count = (f: (s: (typeof subs)[number]) => boolean) => subs.filter(f).length
      const schema = quiz.schema as unknown as QuizSchema
      const answerBreakdown = (Array.isArray(schema.steps) ? schema.steps : [])
        .filter((s) => s.type === 'single_select' || s.type === 'multi_select')
        .map((s) => {
          const opts = (s as { options: { label: string; value: string }[] }).options
          return {
            question: (s as { question: string }).question,
            options: opts.map((o) => ({
              label: o.label,
              picked: count((sub) => {
                const a = (sub.answers as Record<string, unknown>)?.[s.id]
                return Array.isArray(a) ? a.includes(o.value) : a === o.value
              }),
            })),
          }
        })
      return {
        quiz: quiz.name,
        status: quiz.status,
        days,
        leads: subs.length,
        qualified: count((s) => !s.disqualified),
        softDisqualified: count((s) => leadStatus(s) === 'soft_disqualified'),
        disqualified: count((s) => leadStatus(s) === 'disqualified'),
        webhook: { sent: count((s) => s.webhookStatus === 'sent'), failed: count((s) => s.webhookStatus === 'failed'), pending: count((s) => s.webhookStatus === 'pending') },
        answerBreakdown,
      }
    },
  },
  {
    name: 'list_leads',
    title: 'List leads',
    description: "Recent submissions for a quiz, newest first, with readable answers, tracking params and whether the lead reached the client's webhook. Contains personal details: use only for the person's own follow-up.",
    inputSchema: {
      type: 'object',
      properties: { ...quizIdProp, limit: { type: 'number', description: 'Default 20, max 100.' }, include_disqualified: { type: 'boolean' } },
      required: ['quizId'],
    },
    readOnly: true,
    run: async (args, caller) => {
      const quiz = await quizFor(caller, str(args, 'quizId', true))
      const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100)
      const subs = await prisma.submission.findMany({
        where: { quizId: quiz.id, ...(bool(args, 'include_disqualified') ? {} : { OR: [{ disqualified: false }, { disqualifyMsg: { startsWith: 'soft:' } }] }) },
        orderBy: { createdAt: 'desc' },
        take: limit,
      })
      const schema = quiz.schema as unknown as QuizSchema
      return subs.map((s) => ({
        leadId: s.id,
        submittedAt: s.createdAt.toISOString(),
        leadStatus: leadStatus(s),
        webhook: s.webhookStatus,
        answers: formatAnswersForWebhook(schema, (s.answers ?? {}) as Record<string, string | string[]>),
        tracking: s.utm,
      }))
    },
  },
  {
    name: 'update_client_brand',
    title: 'Update client brand',
    description:
      "Change a client's default brand theme (colours, font, logo, radius…). This changes EVERY quiz of that client that doesn't override the setting — to restyle one quiz, use update_quiz with themeOverride instead. Only the keys you pass change.",
    inputSchema: {
      type: 'object',
      properties: {
        clientId: { type: 'string', description: 'Optional for a client key.' },
        theme: { type: 'object', description: `Keys to change: ${THEME_KEYS.join(', ')}. "" resets one to default.` },
        confirm_affects_all_quizzes: { type: 'boolean', description: "Must be true, after the person agreed it changes all the client's quizzes." },
      },
      required: ['theme', 'confirm_affects_all_quizzes'],
    },
    readOnly: false,
    run: async (args, caller) => {
      const client = await clientFor(caller, str(args, 'clientId'))
      const changes = obj(args, 'theme', true)!
      if (!bool(args, 'confirm_affects_all_quizzes')) {
        return { saved: false, needsConfirmation: true, message: "This restyles every quiz of the client. Ask the person, then call again with confirm_affects_all_quizzes: true." }
      }
      const previous = client.theme as Record<string, unknown>
      const next: Record<string, unknown> = { ...previous }
      for (const [k, v] of Object.entries(changes)) {
        if (v === '' || v === null) delete next[k]
        else next[k] = v
      }
      const issues = validateTheme(changes, 'theme', false)
      const full = validateTheme(next, 'theme', true)
      const errors = [...new Set([...issues.errors, ...full.errors])]
      if (errors.length) return { saved: false, errors }
      await prisma.client.update({ where: { id: client.id }, data: { theme: next as Prisma.InputJsonValue } })
      await invalidateCache()
      return { saved: true, theme: next, previousTheme: previous, note: 'To undo, call again with the previousTheme values.' }
    },
  },
  {
    name: 'create_client',
    title: 'Create client',
    description: 'Add a new client (agency keys only). Leads from its quizzes go to webhookUrl, stored encrypted and never shown again.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        slug: { type: 'string', description: 'URL part, e.g. "sydney-gutters". Defaults from the name.' },
        description: { type: 'string' },
        webhookUrl: { type: 'string', description: 'Where leads are POSTed (e.g. an n8n webhook).' },
        webhookSecret: { type: 'string', description: 'Optional, used to sign payloads (X-QuizOS-Signature).' },
        primary: { type: 'string', description: 'Main brand colour, e.g. "#0f766e".' },
        secondary: { type: 'string', description: 'Second brand colour.' },
        logoUrl: { type: 'string' },
      },
      required: ['name', 'webhookUrl', 'primary', 'secondary'],
    },
    readOnly: false,
    agencyOnly: true,
    run: async (args, caller) => {
      if (caller.clientId) throw new ToolError('Only an agency key can create clients.')
      const name = str(args, 'name', true)
      const webhookUrl = str(args, 'webhookUrl', true)
      if (!isHttpUrl(webhookUrl) || webhookUrl.startsWith('http:')) throw new ToolError('webhookUrl must be a full https URL.')
      const slug = slugify(str(args, 'slug') ?? name)
      if (!slug) throw new ToolError('slug is empty once cleaned up.')
      const theme: Record<string, string> = { primary: str(args, 'primary', true), secondary: str(args, 'secondary', true) }
      const logoUrl = str(args, 'logoUrl')
      if (logoUrl) theme.logoUrl = logoUrl
      const t = validateTheme(theme, 'theme', true)
      if (t.errors.length) return { saved: false, errors: t.errors }
      try {
        const client = await prisma.client.create({
          data: { name, slug, description: str(args, 'description') ?? null, webhookUrl: encrypt(webhookUrl), webhookSecret: str(args, 'webhookSecret') ?? null, theme },
        })
        return { saved: true, clientId: client.id, name: client.name, slug: client.slug, adminUrl: `${site()}/admin/clients/${client.id}` }
      } catch (e) {
        if ((e as { code?: string }).code === 'P2002') throw new ToolError(`The slug "${slug}" is already taken by another client.`)
        throw e
      }
    },
  },
]

export const toolsFor = (caller: Caller) => TOOLS.filter((t) => !(t.agencyOnly && caller.clientId))
