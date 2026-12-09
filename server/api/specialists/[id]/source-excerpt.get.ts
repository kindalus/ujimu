import { createError, defineEventHandler, getQuery, getRouterParam, setHeader, type H3Event } from 'h3'
import { getAdminSession } from '../../../utils/admin/guards'
import { recordSourceExcerptFailure, recordSourceExcerptOpen } from '../../../utils/analytics/components'
import { initializeDatabase } from '../../../utils/db'
import { readSourceExcerpt, type SourceExcerptFailureReason } from '../../../utils/chat/source-excerpts'
import { canUseSpecialist, resolveSpecialistAccessSubject } from '../../../utils/specialists/access'
import { getSpecialistById } from '../../../utils/specialists/registry'
import { parseArticleRef } from '../../../../utils/article-refs'

const MAX_PARAMETER_LENGTH = 240
const LOG_MESSAGE = '[ujimu] source excerpt unavailable'

type LogCode =
  | 'SOURCE_EXCERPT_PATH_OUTSIDE'
  | 'SOURCE_EXCERPT_TOO_LARGE'
  | 'SOURCE_EXCERPT_ACCESS_FAILED'
  | 'SOURCE_EXCERPT_STATE_FAILED'
  | 'SOURCE_EXCERPT_READ_FAILED'

const WARN_REASONS: Partial<Record<SourceExcerptFailureReason, LogCode>> = {
  path_outside: 'SOURCE_EXCERPT_PATH_OUTSIDE',
  too_large: 'SOURCE_EXCERPT_TOO_LARGE'
}
const ERROR_REASONS: Partial<Record<SourceExcerptFailureReason, LogCode>> = {
  state_failed: 'SOURCE_EXCERPT_STATE_FAILED',
  read_failed: 'SOURCE_EXCERPT_READ_FAILED'
}

function notFound() {
  return createError({ statusCode: 404, statusMessage: 'Source excerpt not found' })
}

function invalidRequest() {
  return createError({
    statusCode: 400,
    statusMessage: 'Invalid source excerpt request',
    data: { code: 'INVALID_SOURCE_EXCERPT_REQUEST' }
  })
}

function readParameter(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > MAX_PARAMETER_LENGTH) {
    throw invalidRequest()
  }
  return value
}

// Only codes are logged: never the file, the reference, a path or content.
function logCode(level: 'warn' | 'error', code: LogCode): void {
  console[level](LOG_MESSAGE, { code })
}

async function recordCounterSafely(
  event: H3Event,
  write: (database: Awaited<ReturnType<typeof initializeDatabase>>) => void
): Promise<void> {
  try {
    const database = await initializeDatabase()
    if (getAdminSession(database, event).admin) return
    write(database)
  } catch {
    console.error('[ujimu] source excerpt counter failed', { code: 'SOURCE_EXCERPT_COUNTER_WRITE_FAILED' })
  }
}

export default defineEventHandler(async (event) => {
  const query = getQuery(event)
  const sourceFile = readParameter(query.sourceFile)
  const articleRef = readParameter(query.articleRef).trim()
  const ref = parseArticleRef(articleRef)

  let specialist
  try {
    const database = await initializeDatabase()
    const subject = resolveSpecialistAccessSubject(database, event)
    const found = await getSpecialistById(getRouterParam(event, 'id') ?? '')
    specialist = found && canUseSpecialist(found, subject) ? found : undefined
  } catch {
    logCode('error', 'SOURCE_EXCERPT_ACCESS_FAILED')
    throw notFound()
  }
  if (!specialist) throw notFound()

  let result
  try {
    result = await readSourceExcerpt(specialist, { sourceFile, articleRef, ref })
  } catch {
    logCode('error', 'SOURCE_EXCERPT_READ_FAILED')
    throw notFound()
  }

  if (!result.ok) {
    const warn = WARN_REASONS[result.reason]
    const error = ERROR_REASONS[result.reason]
    if (warn) logCode('warn', warn)
    if (error) logCode('error', error)
    await recordCounterSafely(event, (database) =>
      recordSourceExcerptFailure(database, { specialistId: specialist.id, reason: result.reason })
    )
    throw notFound()
  }

  await recordCounterSafely(event, (database) =>
    recordSourceExcerptOpen(database, {
      specialistId: specialist.id,
      sourceFile: result.sourceFile,
      articleKey: result.key
    })
  )
  setHeader(event, 'cache-control', 'private, no-store')
  return { excerpt: result.excerpt }
})
