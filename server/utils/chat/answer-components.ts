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

/**
 * A valid answer component from a model line (`component: 'clarification' | 'deadlines'`)
 * or a stored one (`kind`), trimmed and within the limits, or undefined.
 */
export function normalizeAnswerComponent(_value: unknown): ChatAnswerComponent | undefined {
  throw new Error('normalizeAnswerComponent is not implemented.')
}
