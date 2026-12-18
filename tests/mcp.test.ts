// Regression tests for the Claude connector (lib/mcp) and the quiz schema checks (lib/quiz-schema).
// Needs a database: DATABASE_URL (schema applied with `npx prisma db push`) and
// WEBHOOK_ENCRYPTION_KEY. Makes its own clients and removes them afterwards.
//   npm run test:mcp
// Run it after adding any quiz feature: it checks that existing quizzes stay untouched by edits to
// other quizzes, that every write keeps an undo version, and that client keys stay inside their client.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { PrismaClient } from '@prisma/client'
import { handleRpc } from '../lib/mcp/server'
import { callerForKey, newConnectorKey, type Caller } from '../lib/mcp/keys'
import { validateQuizSchema, checkChange, fillMissingIds } from '../lib/quiz-schema'

;(process.env as Record<string, string>).NODE_ENV = 'test'
const prisma = new PrismaClient()
const run = `t${Date.now()}`

let agency: Caller
let clientA: Caller
let clientAId = ''
let clientBId = ''
let quizBId = ''
let otherAQuizId = ''
const keyIds: string[] = []

const goodSchema = () => ({
  headline: 'Roof check',
  steps: [
    { id: 'q1', type: 'single_select', question: 'Property?', options: [{ label: 'House', value: 'house' }, { label: 'Unit', value: 'unit', disqualify: true }] },
    { id: 'contact', type: 'contact_fields', fields: [{ name: 'email', label: 'Email', type: 'email', required: true }] },
  ],
  endScreen: { heading: 'Thanks' },
})

let rpcId = 0
async function call(caller: Caller, name: string, args: Record<string, unknown> = {}) {
  const r = await handleRpc({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }, caller)
  const res = r!.result as { content: { text: string }[]; isError: boolean }
  let data: any = res.content[0].text
  try {
    data = JSON.parse(data)
  } catch {
    /* plain-text result (errors, the guide) */
  }
  return { data, isError: res.isError }
}

async function makeKey(clientId: string | null) {
  const { key, hash, prefix } = newConnectorKey()
  const row = await prisma.mcpKey.create({ data: { name: `${run}-${clientId ?? 'agency'}`, keyHash: hash, keyPrefix: prefix, clientId } })
  keyIds.push(row.id)
  return { key, caller: (await callerForKey(key))! }
}

before(async () => {
  const theme = { primary: '#111111', secondary: '#222222' }
  const a = await prisma.client.create({ data: { name: 'Test A', slug: `${run}-a`, theme, webhookUrl: 'x' } })
  const b = await prisma.client.create({ data: { name: 'Test B', slug: `${run}-b`, theme, webhookUrl: 'x' } })
  clientAId = a.id
  clientBId = b.id
  quizBId = (await prisma.quiz.create({ data: { clientId: b.id, name: 'B quiz', slug: 'b-quiz', status: 'live', schema: goodSchema() } })).id
  otherAQuizId = (await prisma.quiz.create({ data: { clientId: a.id, name: 'A other', slug: 'a-other', status: 'live', schema: goodSchema() } })).id
  agency = (await makeKey(null)).caller
  clientA = (await makeKey(a.id)).caller
})

after(async () => {
  await prisma.mcpKey.deleteMany({ where: { id: { in: keyIds } } })
  await prisma.client.deleteMany({ where: { id: { in: [clientAId, clientBId] } } }) // quizzes + revisions cascade
  await prisma.$disconnect()
})

test('schema checks accept the builder default and seed shapes', () => {
  assert.deepEqual(validateQuizSchema(goodSchema()).errors, [])
})

test('schema checks reject what would break the public quiz', () => {
  const noContact = { ...goodSchema(), steps: [goodSchema().steps[0]] }
  assert.ok(validateQuizSchema(noContact).errors.some((e) => e.includes('contact_fields')))
  const contactFirst = { ...goodSchema(), steps: [...goodSchema().steps].reverse() }
  assert.ok(validateQuizSchema(contactFirst).errors.some((e) => e.includes('must be the last step')))
  const jsRedirect = { ...goodSchema(), disqualifyAction: { mode: 'redirect', redirectUrl: 'javascript:alert(1)' } }
  assert.ok(validateQuizSchema(jsRedirect).errors.some((e) => e.includes('redirectUrl')))
  const dupKey = goodSchema()
  ;(dupKey.steps[1] as any).fields.push({ name: 'q1', label: 'Clash', type: 'text' })
  assert.ok(validateQuizSchema(dupKey).errors.some((e) => e.includes('overwrite')))
  assert.ok(checkChange(null, { ...goodSchema(), headlne: 'typo' }).errors.some((e) => e.includes('unknown setting')))
  assert.ok(checkChange(goodSchema(), { ...goodSchema(), headlne: 'typo' }).errors.some((e) => e.includes('unknown setting')))
})

test('settings left over from older Quiz OS versions never block a quiz', () => {
  const legacy = { ...goodSchema(), disqualify: [] }
  assert.deepEqual(validateQuizSchema(legacy).errors, [])
  assert.ok(validateQuizSchema(legacy).warnings.some((w) => w.includes('quiz.disqualify')))
  assert.deepEqual(checkChange(legacy, { ...legacy, headline: 'Edited' }).errors, [])
})

test('problems a quiz already had never block editing it', () => {
  const legacy = { ...goodSchema(), steps: [...goodSchema().steps].reverse() }
  const edited = { ...legacy, headline: 'New headline' }
  const r = checkChange(legacy, edited)
  assert.deepEqual(r.errors, [])
  assert.ok(r.warnings.some((w) => w.includes('already in this quiz')))
})

test('missing ids, values and field names are generated', () => {
  const { schema } = fillMissingIds({
    headline: 'x',
    steps: [
      { type: 'single_select', question: 'Q', options: [{ label: 'Yes please' }, { label: 'Yes please' }] },
      { type: 'contact_fields', fields: [{ label: 'Phone number', type: 'tel' }] },
    ],
    endScreen: { heading: 'y' },
  }) as { schema: any }
  assert.equal(schema.steps[0].id, 'q1')
  assert.deepEqual(schema.steps[0].options.map((o: any) => o.value), ['yes_please', 'yes_please_2'])
  assert.equal(schema.steps[1].fields[0].name, 'phone_number')
  assert.deepEqual(validateQuizSchema(schema).errors, [])
})

test('a client key only sees its own client', async () => {
  const tools = (await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, clientA))!.result as { tools: { name: string }[] }
  assert.ok(!tools.tools.some((t) => t.name === 'create_client'))
  const agencyTools = (await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, agency))!.result as { tools: { name: string }[] }
  assert.ok(agencyTools.tools.some((t) => t.name === 'create_client'))

  const clients = await call(clientA, 'list_clients')
  assert.deepEqual(clients.data.map((c: any) => c.clientId), [clientAId])
  for (const [tool, args] of [
    ['get_quiz', { quizId: quizBId }],
    ['list_leads', { quizId: quizBId }],
    ['get_client', { clientId: clientBId }],
    ['set_quiz_status', { quizId: quizBId, status: 'paused' }],
  ] as const) {
    const r = await call(clientA, tool, args)
    assert.equal(r.isError, true, tool)
    assert.match(String(r.data), /not found/, tool)
  }
  assert.equal((await prisma.quiz.findUniqueOrThrow({ where: { id: quizBId } })).status, 'live')
})

test('create_quiz makes a valid draft and refuses a broken one', async () => {
  const bad = await call(clientA, 'create_quiz', { schema: { headline: 'Broken', steps: [{ type: 'text_input', question: 'Name?', inputType: 'text' }], endScreen: { heading: 'x' } } })
  assert.equal(bad.data.saved, false)
  assert.ok(bad.data.errors.length > 0)

  const before = await prisma.quiz.count({ where: { clientId: clientAId } })
  const ok = await call(clientA, 'create_quiz', {
    schema: {
      headline: 'Free roof inspection',
      steps: [
        { type: 'single_select', question: 'Property type?', options: [{ label: 'House' }, { label: 'Apartment', disqualify: true }] },
        { type: 'contact_fields', fields: [{ label: 'Email', type: 'email', required: true }] },
      ],
      endScreen: { heading: 'Thanks!' },
    },
  })
  assert.equal(ok.data.saved, true, JSON.stringify(ok.data))
  assert.equal(ok.data.status, 'draft')
  assert.equal(ok.data.slug, 'free-roof-inspection')
  assert.equal(await prisma.quiz.count({ where: { clientId: clientAId } }), before + 1)

  const again = await call(clientA, 'create_quiz', { schema: { ...goodSchema(), headline: 'Free roof inspection' } })
  assert.equal(again.data.slug, 'free-roof-inspection-2')
})

test('editing one quiz leaves every other quiz untouched, keeps an undo, and respects live/versions', async () => {
  const snapshot = async () =>
    (await prisma.quiz.findMany({ where: { id: { in: [quizBId, otherAQuizId] } }, orderBy: { id: 'asc' } })).map((q) => JSON.stringify([q.schema, q.status, q.slug, q.updatedAt]))
  const othersBefore = await snapshot()

  const created = await call(clientA, 'create_quiz', { schema: goodSchema(), slug: 'edit-me' })
  const quizId = created.data.quizId
  await call(clientA, 'set_quiz_status', { quizId, status: 'live' })
  const q = await call(clientA, 'get_quiz', { quizId })
  assert.equal(q.data.status, 'live')

  // stale version is refused
  const stale = await call(clientA, 'update_quiz', { quizId, version: '2000-01-01T00:00:00.000Z', changes: { headline: 'x' } })
  assert.equal(stale.isError, true)

  // live quiz needs explicit OK, and nothing is written without it
  const unconfirmed = await call(clientA, 'update_quiz', { quizId, version: q.data.version, changes: { headline: 'New' } })
  assert.equal(unconfirmed.data.needsConfirmation, true)
  assert.equal(nameOf(await prisma.quiz.findUniqueOrThrow({ where: { id: quizId } })), 'Roof check')

  // dry run doesn't save
  const dry = await call(clientA, 'update_quiz', { quizId, version: q.data.version, changes: { headline: 'New' }, dry_run: true })
  assert.equal(dry.data.dryRun, true)

  const saved = await call(clientA, 'update_quiz', {
    quizId,
    version: q.data.version,
    changes: { headline: 'New', steps: [goodSchema().steps[1]] },
    allow_live_edit: true,
  })
  assert.equal(saved.data.saved, true, JSON.stringify(saved.data))
  assert.equal(saved.data.name, 'New')
  assert.ok(saved.data.warnings.some((w: string) => w.includes('answers.q1')), 'warns that leads lose answers.q1')

  // trackingCode is agency-only
  const tc = await call(clientA, 'update_quiz', { quizId, version: saved.data.version, changes: { trackingCode: '<script></script>' }, allow_live_edit: true })
  assert.equal(tc.isError, true)

  // slug can't change while live
  assert.equal((await call(clientA, 'set_quiz_slug', { quizId, slug: 'other' })).isError, true)

  // undo
  const versions = await call(clientA, 'list_quiz_versions', { quizId })
  const beforeEdit = versions.data.find((v: any) => v.replacedBy.includes('update_quiz'))
  assert.ok(beforeEdit)
  const restored = await call(clientA, 'restore_quiz_version', { quizId, versionId: beforeEdit.versionId, version: saved.data.version, allow_live_edit: true })
  assert.equal(restored.data.saved, true)
  const now = await prisma.quiz.findUniqueOrThrow({ where: { id: quizId } })
  assert.deepEqual(now.schema, goodSchema())
  assert.equal(now.status, 'live')

  assert.deepEqual(await snapshot(), othersBefore, 'other quizzes changed!')
})

test('cannot go live with a broken quiz; duplicate makes a draft copy', async () => {
  const broken = await prisma.quiz.create({
    data: { clientId: clientAId, name: 'legacy', slug: `legacy-${run}`, status: 'draft', schema: { headline: 'x', steps: [], endScreen: { heading: 'y' } } },
  })
  const r = await call(clientA, 'set_quiz_status', { quizId: broken.id, status: 'live' })
  assert.equal(r.data.saved, false)
  assert.equal((await prisma.quiz.findUniqueOrThrow({ where: { id: broken.id } })).status, 'draft')

  const dup = await call(clientA, 'duplicate_quiz', { quizId: otherAQuizId, headline: 'Variant B' })
  assert.equal(dup.data.status, 'draft')
  assert.equal(dup.data.slug, 'a-other-copy')
})

test('brand changes need confirmation and valid values', async () => {
  const unconfirmed = await call(clientA, 'update_client_brand', { theme: { primary: '#ff0000' } })
  assert.equal(unconfirmed.data.needsConfirmation, true)
  const bad = await call(clientA, 'update_client_brand', { theme: { radius: 'big', logoUrl: 'javascript:x' }, confirm_affects_all_quizzes: true })
  assert.equal(bad.data.saved, false)
  assert.equal(bad.data.errors.length, 2)
  const ok = await call(clientA, 'update_client_brand', { theme: { primary: '#ff0000', radius: '12' }, confirm_affects_all_quizzes: true })
  assert.equal(ok.data.saved, true)
  assert.deepEqual(ok.data.theme, { primary: '#ff0000', secondary: '#222222', radius: '12' })
})

test('results and leads read submissions', async () => {
  await prisma.submission.createMany({
    data: [
      { quizId: otherAQuizId, answers: { q1: 'house', email: 'a@b.co' }, webhookStatus: 'sent' },
      { quizId: otherAQuizId, answers: { q1: 'unit' }, disqualified: true, disqualifyMsg: 'no', webhookStatus: 'skipped' },
    ],
  })
  const res = await call(clientA, 'quiz_results', { quizId: otherAQuizId })
  assert.equal(res.data.leads, 2)
  assert.equal(res.data.qualified, 1)
  assert.equal(res.data.disqualified, 1)
  assert.deepEqual(res.data.answerBreakdown[0].options.map((o: any) => o.picked), [1, 1])
  const leads = await call(clientA, 'list_leads', { quizId: otherAQuizId })
  assert.equal(leads.data.length, 1)
  assert.deepEqual(leads.data[0].answers[0], { question: 'Property?', answer: 'House' })
})

test('revoked and malformed keys are refused', async () => {
  const { key } = await makeKey(clientAId)
  assert.ok(await callerForKey(key))
  await prisma.mcpKey.updateMany({ where: { keyHash: (await import('../lib/mcp/keys')).hashKey(key) }, data: { revokedAt: new Date() } })
  assert.equal(await callerForKey(key), null)
  assert.equal(await callerForKey('qos_short'), null)
  assert.equal(await callerForKey('not-a-key'), null)
})

function nameOf(q: { name: string }) {
  return q.name
}
