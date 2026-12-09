import type { DatabaseSync } from 'node:sqlite'
import { isAdminUser } from '../admin/guards'
import type { ChatQuestionOrigin } from '../chat/request'
import type { SourceExcerptFailureReason } from '../chat/source-excerpts'

export type SourceExcerptFailureCategory =
  | 'unsupported_ref'
  | 'not_found'
  | 'ambiguous'
  | 'structure_unknown'
  | 'source_unavailable'

export const SOURCE_EXCERPT_FAILURE_REASON_MAP: Record<SourceExcerptFailureReason, SourceExcerptFailureCategory> = {
  unsupported_ref: 'unsupported_ref',
  not_found: 'not_found',
  ambiguous: 'ambiguous',
  structure_unknown: 'structure_unknown',
  source_not_usable: 'source_unavailable',
  converted_missing: 'source_unavailable',
  path_outside: 'source_unavailable',
  too_large: 'source_unavailable',
  read_failed: 'source_unavailable',
  state_failed: 'source_unavailable'
}

export interface RecordSourceExcerptOpenInput {
  specialistId: string
  sourceFile: string
  articleKey: string
  now?: Date
}

export interface RecordSourceExcerptFailureInput {
  specialistId: string
  reason: SourceExcerptFailureReason
  now?: Date
}

export interface SummarizeComponentMeasuresInput {
  specialistId: string
  now?: Date
  env?: Record<string, string | undefined>
}

export interface ComponentMeasuresWindow {
  since: string
  until: string
  questions: number
  unrecorded: number
  componentsOff: number
  typedQuestions: number
  clarificationQuestions: number
  answered: number
  answeredMeasured: number
  answeredWithClarification: number
  insufficientContext: number
  insufficientMeasured: number
  insufficientWithClarification: number
  clarificationsShown: number
  clarificationsClicked: number
  pairedClicks: number
  unpairedClicks: number
  deadEndsResolved: number
  clarificationDeadEnds: number
  answersWithDeadlines: number
  receivedComponents: number
  invalidComponents: number
  excerptOpens: number
  excerptFailures: Record<string, number>
}

export interface ComponentMeasures {
  windowDays: 30
  current: ComponentMeasuresWindow
  previous: ComponentMeasuresWindow
}

function utcDay(now?: Date): string {
  return (now ?? new Date()).toISOString().slice(0, 10)
}

export function recordSourceExcerptOpen(
  database: DatabaseSync,
  input: RecordSourceExcerptOpenInput
): void {
  database
    .prepare(
      `INSERT INTO source_excerpt_daily_opens (specialist_id, source_file, article_key, day, opens)
       VALUES (?, ?, ?, ?, 1)
       ON CONFLICT (specialist_id, source_file, article_key, day)
       DO UPDATE SET opens = opens + 1`
    )
    .run(input.specialistId, input.sourceFile, input.articleKey, utcDay(input.now))
}

export function recordSourceExcerptFailure(
  database: DatabaseSync,
  input: RecordSourceExcerptFailureInput
): void {
  const category = SOURCE_EXCERPT_FAILURE_REASON_MAP[input.reason]
  database
    .prepare(
      `INSERT INTO source_excerpt_daily_failures (specialist_id, reason, day, failures)
       VALUES (?, ?, ?, 1)
       ON CONFLICT (specialist_id, reason, day)
       DO UPDATE SET failures = failures + 1`
    )
    .run(input.specialistId, category, utcDay(input.now))
}

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000
const THIRTY_MINUTES_MS = 30 * 60 * 1000

interface QuestionMeasureRow {
  outcome: 'answered' | 'insufficient_context'
  occurred_at: string
  visitor_id: string | null
  user_id: string | null
  conversation_id: string | null
  origin: ChatQuestionOrigin | null
  shown_clarification: number | null
  shown_deadlines: number | null
  received_components: number | null
  invalid_components: number | null
}

function createEmptyWindow(since: string, until: string): ComponentMeasuresWindow {
  return {
    since,
    until,
    questions: 0,
    unrecorded: 0,
    componentsOff: 0,
    typedQuestions: 0,
    clarificationQuestions: 0,
    answered: 0,
    answeredMeasured: 0,
    answeredWithClarification: 0,
    insufficientContext: 0,
    insufficientMeasured: 0,
    insufficientWithClarification: 0,
    clarificationsShown: 0,
    clarificationsClicked: 0,
    pairedClicks: 0,
    unpairedClicks: 0,
    deadEndsResolved: 0,
    clarificationDeadEnds: 0,
    answersWithDeadlines: 0,
    receivedComponents: 0,
    invalidComponents: 0,
    excerptOpens: 0,
    excerptFailures: {}
  }
}

function within30Min(earlier: QuestionMeasureRow, later: QuestionMeasureRow): boolean {
  const delta = Date.parse(later.occurred_at) - Date.parse(earlier.occurred_at)
  return delta >= 0 && delta <= THIRTY_MINUTES_MS
}

export function summarizeComponentMeasures(
  database: DatabaseSync,
  input: SummarizeComponentMeasuresInput
): ComponentMeasures {
  const now = input.now ?? new Date()
  const env = input.env ?? process.env
  const currentUntil = now.toISOString()
  const currentSince = new Date(now.getTime() - THIRTY_DAYS_MS).toISOString()
  const previousUntil = currentSince
  const previousSince = new Date(now.getTime() - 2 * THIRTY_DAYS_MS).toISOString()
  const scanSince = new Date(now.getTime() - 2 * THIRTY_DAYS_MS - THIRTY_MINUTES_MS).toISOString()

  const current = createEmptyWindow(currentSince, currentUntil)
  const previous = createEmptyWindow(previousSince, previousUntil)

  const allRows = database
    .prepare(
      `SELECT outcome, occurred_at, visitor_id, user_id, conversation_id,
         origin, shown_clarification, shown_deadlines, received_components, invalid_components
       FROM question_analytics_events
       WHERE specialist_id = ? AND occurred_at >= ?
       ORDER BY occurred_at ASC, rowid ASC`
    )
    .all(input.specialistId, scanSince) as unknown as QuestionMeasureRow[]

  const adminCache = new Map<string, boolean>()
  const eligibleRows = allRows.filter((row) => {
    if (!row.user_id) return true
    let admin = adminCache.get(row.user_id)
    if (admin === undefined) {
      admin = isAdminUser(database, row.user_id, env)
      adminCache.set(row.user_id, admin)
    }
    return !admin
  })

  const linkGroups = new Map<string, QuestionMeasureRow[]>()
  for (const row of eligibleRows) {
    if (row.origin === null) continue
    const linkKey = row.conversation_id
      ? `c:${row.conversation_id}`
      : row.visitor_id
        ? `v:${row.visitor_id}`
        : null
    if (!linkKey) continue
    let group = linkGroups.get(linkKey)
    if (!group) {
      group = []
      linkGroups.set(linkKey, group)
    }
    group.push(row)
  }

  const prevByRow = new Map<QuestionMeasureRow, QuestionMeasureRow>()
  const nextByRow = new Map<QuestionMeasureRow, QuestionMeasureRow>()
  for (const group of linkGroups.values()) {
    for (let i = 0; i < group.length; i++) {
      const row = group[i]!
      if (i > 0) prevByRow.set(row, group[i - 1]!)
      if (i + 1 < group.length) nextByRow.set(row, group[i + 1]!)
    }
  }

  for (const row of eligibleRows) {
    let target: ComponentMeasuresWindow | null = null
    if (row.occurred_at >= currentSince && row.occurred_at < currentUntil) {
      target = current
    } else if (row.occurred_at >= previousSince && row.occurred_at < previousUntil) {
      target = previous
    }
    if (!target) continue

    target.questions += 1
    if (row.origin === null) {
      target.unrecorded += 1
    } else if (row.shown_clarification === null) {
      target.componentsOff += 1
    }
    if (row.origin === 'typed') target.typedQuestions += 1
    if (row.origin === 'clarification') target.clarificationQuestions += 1
    if (row.outcome === 'answered') target.answered += 1
    if (row.outcome === 'insufficient_context') target.insufficientContext += 1

    const measured = row.origin !== null && row.shown_clarification !== null
    if (measured) {
      if (row.outcome === 'answered') {
        target.answeredMeasured += 1
        if (row.shown_clarification === 1) target.answeredWithClarification += 1
        if (row.shown_deadlines === 1) target.answersWithDeadlines += 1
      } else if (row.outcome === 'insufficient_context') {
        target.insufficientMeasured += 1
        if (row.shown_clarification === 1) target.insufficientWithClarification += 1
      }
      if (row.shown_clarification === 1) target.clarificationsShown += 1
      target.receivedComponents += row.received_components ?? 0
      target.invalidComponents += row.invalid_components ?? 0
    }

    if (row.origin !== null) {
      const next = nextByRow.get(row)
      if (measured && row.shown_clarification === 1 && next && next.origin === 'clarification' && within30Min(row, next)) {
        target.clarificationsClicked += 1
        if (row.outcome === 'insufficient_context' && next.outcome === 'answered') {
          target.deadEndsResolved += 1
        }
      }

      if (row.origin === 'clarification') {
        const prev = prevByRow.get(row)
        const paired = Boolean(prev && prev.shown_clarification === 1 && within30Min(prev, row))
        if (paired) {
          target.pairedClicks += 1
          if (row.outcome === 'insufficient_context') {
            target.clarificationDeadEnds += 1
          }
        } else {
          target.unpairedClicks += 1
        }
      }
    }
  }

  const currentSinceDay = currentSince.slice(0, 10)
  const currentUntilDay = currentUntil.slice(0, 10)
  const previousSinceDay = previousSince.slice(0, 10)

  const openRows = database
    .prepare(
      `SELECT day, opens
       FROM source_excerpt_daily_opens
       WHERE specialist_id = ? AND day >= ? AND day <= ?`
    )
    .all(input.specialistId, previousSinceDay, currentUntilDay) as Array<{ day: string; opens: number }>

  for (const row of openRows) {
    if (row.day >= currentSinceDay && row.day <= currentUntilDay) {
      current.excerptOpens += row.opens
    } else if (row.day >= previousSinceDay && row.day < currentSinceDay) {
      previous.excerptOpens += row.opens
    }
  }

  const failureRows = database
    .prepare(
      `SELECT reason, day, failures
       FROM source_excerpt_daily_failures
       WHERE specialist_id = ? AND day >= ? AND day <= ?`
    )
    .all(input.specialistId, previousSinceDay, currentUntilDay) as Array<{ reason: string; day: string; failures: number }>

  for (const row of failureRows) {
    if (row.failures <= 0) continue
    if (row.day >= currentSinceDay && row.day <= currentUntilDay) {
      current.excerptFailures[row.reason] = (current.excerptFailures[row.reason] ?? 0) + row.failures
    } else if (row.day >= previousSinceDay && row.day < currentSinceDay) {
      previous.excerptFailures[row.reason] = (previous.excerptFailures[row.reason] ?? 0) + row.failures
    }
  }

  return {
    windowDays: 30,
    current,
    previous
  }
}
