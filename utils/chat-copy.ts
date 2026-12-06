export interface ClipboardCitation {
  sourceTitle: string
  sourceFile?: string
  articleRefs: string[]
}

export interface ClipboardDeadlineItem {
  label: string
  deadline: string
  articleRef: string
}

export interface ClipboardAnswerComponent {
  kind: 'clarification' | 'deadlines'
  items?: ClipboardDeadlineItem[]
}

export interface ClipboardAssistantResponse {
  text: string
  citations: ClipboardCitation[]
  components?: ClipboardAnswerComponent[]
}

export interface ClipboardWriter {
  writeText(text: string): Promise<void>
}

export function formatAssistantResponseForClipboard(response: ClipboardAssistantResponse): string {
  const answer = response.text.trim()
  const deadlines = (response.components ?? [])
    .flatMap((component) => component.kind === 'deadlines' ? component.items ?? [] : [])
    .map((item) => `- ${item.label}: ${item.deadline} (${item.articleRef})`)
  const citations = response.citations
    .map(formatCitationForClipboard)
    .filter((citation) => citation.length > 0)

  return [
    answer,
    ...(deadlines.length > 0 ? ['', 'Prazos:', ...deadlines] : []),
    ...(citations.length > 0 ? ['', 'Fontes:', ...citations] : [])
  ].join('\n')
}

export async function copyTextToClipboard(
  text: string,
  clipboard: ClipboardWriter | undefined = globalThis.navigator?.clipboard
): Promise<void> {
  if (!clipboard) {
    throw new Error('Clipboard API unavailable.')
  }

  await clipboard.writeText(text)
}

function formatCitationForClipboard(citation: ClipboardCitation, index: number): string {
  const title = citation.sourceTitle.trim()
  if (!title) return ''

  const lines = [`${index + 1}. ${title}`]
  const articleRefs = citation.articleRefs.map((articleRef) => articleRef.trim()).filter(Boolean)

  if (articleRefs.length > 0) {
    lines.push(`   Referências: ${articleRefs.join(', ')}`)
  }

  return lines.join('\n')
}
