import type { DatabaseSync } from 'node:sqlite'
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

export function summarizeComponentMeasures(
  _database: DatabaseSync,
  _input: SummarizeComponentMeasuresInput
): ComponentMeasures {
  throw new Error('NotImplemented')
}
