export interface ClarificationComponent {
  kind: 'clarification'
  question: string
  options: string[]
}

export interface DeadlineItem {
  label: string
  deadline: string
  articleRef: string
}

export interface DeadlinesComponent {
  kind: 'deadlines'
  title: string
  items: DeadlineItem[]
}

export type ChatAnswerComponent = ClarificationComponent | DeadlinesComponent

const QUESTION_MAX = 300
const OPTION_MAX = 200
const FIELD_MAX = 300
const MAX_DEADLINES = 12

/**
 * A valid answer component from a model line (`component: 'clarification' | 'deadlines'`)
 * or a stored one (`kind`), trimmed and within the limits, or undefined.
 */
export function normalizeAnswerComponent(value: unknown): ChatAnswerComponent | undefined {
  if (!value || typeof value !== 'object') return undefined
  const input = value as Record<string, unknown>
  const kind = input.kind ?? input.component

  if (kind === 'clarification') {
    const question = text(input.question, QUESTION_MAX)
    const options = Array.isArray(input.options) ? input.options.map((option) => text(option, OPTION_MAX)) : []
    if (!question || options.length < 2 || options.length > 4 || !options.every(Boolean)) return undefined
    return { kind, question, options: options as string[] }
  }

  if (kind === 'deadlines') {
    const title = text(input.title, FIELD_MAX)
    const items = Array.isArray(input.items) ? input.items.map(deadlineItem) : []
    if (!title || items.length < 1 || items.length > MAX_DEADLINES || !items.every(Boolean)) return undefined
    return { kind, title, items: items as DeadlineItem[] }
  }

  return undefined
}

function deadlineItem(value: unknown): DeadlineItem | undefined {
  if (!value || typeof value !== 'object') return undefined
  const input = value as Record<string, unknown>
  const label = text(input.label, FIELD_MAX)
  const deadline = text(input.deadline, FIELD_MAX)
  const articleRef = text(input.articleRef, FIELD_MAX)
  return label && deadline && articleRef ? { label, deadline, articleRef } : undefined
}

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed && trimmed.length <= max ? trimmed : undefined
}
