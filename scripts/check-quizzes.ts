// Read-only health check: validates every quiz in the database with lib/quiz-schema.ts.
// Run before and after deploying a change to the quiz format:
//   npm run check:quizzes            (locally, with DATABASE_URL set)
//   docker compose run --rm migrate npx tsx scripts/check-quizzes.ts   (on the VPS)
// Exit code 1 if a LIVE quiz has problems (paused/draft problems are only listed).
import { PrismaClient } from '@prisma/client'
import { validateQuizSchema } from '../lib/quiz-schema'

const prisma = new PrismaClient()

async function main() {
  const quizzes = await prisma.quiz.findMany({ include: { client: { select: { slug: true } } }, orderBy: { clientId: 'asc' } })
  let liveBroken = 0
  let withProblems = 0
  for (const q of quizzes) {
    const { errors, warnings } = validateQuizSchema(q.schema)
    if (!errors.length && !warnings.length) continue
    if (errors.length) withProblems++
    if (errors.length && q.status === 'live') liveBroken++
    console.log(`\n${errors.length ? '✗' : '!'} ${q.client.slug}/${q.slug} [${q.status}] ${q.name} (${q.id})`)
    for (const e of errors) console.log(`   error:   ${e}`)
    for (const w of warnings) console.log(`   warning: ${w}`)
  }
  console.log(`\n${quizzes.length} quizzes checked: ${quizzes.length - withProblems} without errors, ${withProblems} with errors (${liveBroken} live).`)
  if (liveBroken) process.exitCode = 1
}

main().finally(() => prisma.$disconnect())
