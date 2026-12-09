import { normalizeConsultedWikiDocumentPath } from '../pi/file-policy'
import { createUjimuPiSession } from '../pi/session'
import { normalizeAnswerComponent } from './answer-components'
import type { ChatCitation, ChatEngineRunner, ChatRunnerInput, ChatRunnerStreamEvent } from './types'
import type { WikiExcerpts } from './wiki-excerpts'

const SERVICE_UNAVAILABLE_MESSAGE =
  'O serviço de resposta está temporariamente indisponível. Tente novamente dentro de alguns minutos.'
// Observed narration is one short sentence; answers pass this within about a second of streaming.
const NARRATION_HOLD_CHARS = 200

export function isPiChatEnabled(option: boolean | undefined): boolean {
  return option ?? process.env.UJIMU_PI_CHAT_ENABLED === 'true'
}

export function createDefaultChatRunner(piChatEnabled: boolean): ChatEngineRunner {
  return piChatEnabled ? createPiChatRunner() : createUnavailableChatRunner()
}

export function createUnavailableChatRunner(message = SERVICE_UNAVAILABLE_MESSAGE): ChatEngineRunner {
  return {
    async run() {
      return {
        grounded: false,
        citations: [],
        deltas: toAsyncDeltas([message])
      }
    }
  }
}

export function createPiChatRunner(): ChatEngineRunner {
  return {
    async run(input) {
      return {
        grounded: false,
        citations: [],
        deltas: toAsyncDeltas([]),
        events: runPiChatStream(input)
      }
    }
  }
}

async function* runPiChatStream(input: ChatRunnerInput): AsyncIterable<ChatRunnerStreamEvent> {
  yield { type: 'status', message: 'A consultar as fontes desta especialidade…' }

  const cwd = input.specialist.paths.root
  const { session } = await createUjimuPiSession({
    cwd,
    task: 'chat',
    ...(input.blockedWikiPaths?.length ? { blockedWikiPaths: input.blockedWikiPaths } : {}),
    ...(input.piSessionManager ? { sessionManager: input.piSessionManager } : {})
  })

  const queue = new AsyncEventQueue<ChatRunnerStreamEvent>()
  let rawAssistantText = ''
  let finalAssistantText = ''
  let finalTotalTokens: number | undefined
  let promptFinished = false
  let sawTerminalEvent = false
  let emittedAssistantOutput = false
  let assistantFailure: Error | undefined
  let pendingDoneEvent: Extract<ChatRunnerStreamEvent, { type: 'done' }> | undefined
  const readPathsByToolCall = new Map<string, string>()
  const successfulReadPaths = new Set<string>()

  const parser = createPiOutputParser({ answerComponents: input.answerComponents === true }, (event) => {
    if (event.type === 'done') {
      sawTerminalEvent = true
      pendingDoneEvent = event
      return
    }

    if (event.type === 'delta') emittedAssistantOutput = true
    queue.push(event)
  })

  // Text in a message that goes on to call a tool is narration ("I'll start by reading…"),
  // not the answer. Hold each message's opening text until it is long enough to be the
  // answer or the message ends without a tool call; drop it when a tool call follows.
  let heldText = ''
  let messageStreaming = false
  let messageCallsTool = false
  const emitText = (text: string) => {
    rawAssistantText += text
    parser.push(text)
  }
  const releaseHeldText = () => {
    if (heldText) emitText(heldText)
    heldText = ''
  }

  const unsubscribe = session.subscribe((event: any) => {
    if (event?.type === 'message_start' && event.message?.role === 'assistant') {
      heldText = ''
      messageStreaming = false
      messageCallsTool = false
      return
    }

    if (event?.type === 'message_update' && event.assistantMessageEvent?.type === 'toolcall_start') {
      messageCallsTool = true
      heldText = ''
      return
    }

    if (event?.type === 'tool_execution_start' && event.toolName === 'read') {
      const path = event.args?.path
      if (typeof event.toolCallId === 'string' && typeof path === 'string') {
        readPathsByToolCall.set(event.toolCallId, path)
      }
      return
    }

    if (event?.type === 'tool_execution_end' && event.toolName === 'read') {
      const path = readPathsByToolCall.get(event.toolCallId)
      readPathsByToolCall.delete(event.toolCallId)
      if (!event.isError && path) successfulReadPaths.add(path)
      return
    }

    if (event?.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta') {
      const delta = typeof event.assistantMessageEvent.delta === 'string' ? event.assistantMessageEvent.delta : ''
      if (messageCallsTool) return
      if (messageStreaming) {
        emitText(delta)
        return
      }
      heldText += delta
      if (heldText.length >= NARRATION_HOLD_CHARS) {
        messageStreaming = true
        releaseHeldText()
      }
      return
    }

    if (event?.type === 'message_update' && event.assistantMessageEvent?.type === 'text_end') {
      if (typeof event.assistantMessageEvent.content === 'string') {
        finalAssistantText = event.assistantMessageEvent.content
      }
      return
    }

    if (event?.type === 'message_update' && event.assistantMessageEvent?.type === 'done') {
      finalTotalTokens = extractTotalTokens(event.assistantMessageEvent.message) ?? finalTotalTokens
      return
    }

    if (event?.type === 'message_end') {
      if (event.message?.role !== 'assistant') return
      const content = event.message?.content
      if (!messageCallsTool && !(Array.isArray(content) && content.some((part: any) => part?.type === 'toolCall'))) {
        releaseHeldText()
      }
      heldText = ''
      assistantFailure = extractAssistantFailure(event.message)
      finalAssistantText = extractAssistantText(event.message) || finalAssistantText
      finalTotalTokens = extractTotalTokens(event.message) ?? finalTotalTokens
      return
    }

    if (event?.type === 'agent_end') {
      assistantFailure = extractLatestAssistantFailure(event.messages)
      finalAssistantText = extractLatestAssistantText(event.messages) || finalAssistantText
      finalTotalTokens = extractLatestAssistantTotalTokens(event.messages) ?? finalTotalTokens
    }
  })

  void session.prompt(buildChatPrompt(input))
    .then(async () => {
      if (assistantFailure) throw assistantFailure

      releaseHeldText()
      if (!rawAssistantText && finalAssistantText) {
        parser.push(finalAssistantText)
      }
      parser.flush()

      const assistantText = finalAssistantText || rawAssistantText
      const fallbackText = withoutEventLines(assistantText)
      if (!emittedAssistantOutput && fallbackText.trim().length > 0) {
        queue.push({ type: 'delta', text: fallbackText })
        emittedAssistantOutput = true
      }

      if (finalTotalTokens) {
        queue.push({ type: 'metrics', totalTokens: finalTotalTokens })
      }

      const readDocuments = await normalizeConsultedDocuments(cwd, successfulReadPaths)
      const excerptDocuments = input.wikiExcerpts
        ? await normalizeConsultedDocuments(cwd, new Set(input.wikiExcerpts.results.map(({ path }) => path)))
        : []
      const consultedDocuments = [...new Set([...excerptDocuments, ...readDocuments])].sort()
      // Without excerpts both lists are the reads, so the done event keeps its single list.
      const documents = consultedDocuments.length === 0
        ? {}
        : input.wikiExcerpts ? { consultedDocuments, readDocuments } : { consultedDocuments }
      const invalidComponents = parser.getInvalidComponents()
      const componentDiagnostics = invalidComponents > 0 ? { invalidComponents } : {}
      if (pendingDoneEvent) {
        queue.push({ ...pendingDoneEvent, ...documents, ...componentDiagnostics })
      } else if (!sawTerminalEvent) {
        queue.push({
          type: 'done',
          grounded: emittedAssistantOutput,
          ...(emittedAssistantOutput ? { outcome: 'answered' as const } : {}),
          ...documents,
          ...componentDiagnostics
        })
      }
      queue.close()
    })
    .catch((error: unknown) => {
      queue.fail(error instanceof Error ? error : new Error('Pi chat failed.'))
    })
    .finally(() => {
      promptFinished = true
    })

  try {
    yield* queue
  } finally {
    unsubscribe?.()
    if (!promptFinished) {
      await session.abort().catch(() => undefined)
    }
    session.dispose()
  }
}

async function normalizeConsultedDocuments(cwd: string, paths: Set<string>): Promise<string[]> {
  const normalized = await Promise.all(
    [...paths].map((path) => normalizeConsultedWikiDocumentPath(cwd, path))
  )
  return [...new Set(normalized.filter((path): path is string => Boolean(path)))].sort()
}

class AsyncEventQueue<T> implements AsyncIterable<T> {
  private readonly values: T[] = []
  private readonly waiters: Array<{
    resolve: (value: IteratorResult<T>) => void
    reject: (error: unknown) => void
  }> = []
  private closed = false
  private error: unknown

  push(value: T): void {
    if (this.closed) return
    const waiter = this.waiters.shift()
    if (waiter) {
      waiter.resolve({ value, done: false })
      return
    }
    this.values.push(value)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    while (this.waiters.length > 0) {
      this.waiters.shift()?.resolve({ value: undefined, done: true })
    }
  }

  fail(error: unknown): void {
    if (this.closed) return
    this.error = error
    this.closed = true
    while (this.waiters.length > 0) {
      this.waiters.shift()?.reject(error)
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => this.next(),
      return: async () => {
        this.close()
        return { value: undefined, done: true }
      }
    }
  }

  private next(): Promise<IteratorResult<T>> {
    if (this.values.length > 0) {
      return Promise.resolve({ value: this.values.shift()!, done: false })
    }
    if (this.error) {
      return Promise.reject(this.error)
    }
    if (this.closed) {
      return Promise.resolve({ value: undefined, done: true })
    }
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject })
    })
  }
}

const CITATION_FENCE = /^```(?:json)?$/u

function createPiOutputParser(options: PiOutputOptions, enqueue: (event: ChatRunnerStreamEvent) => void): {
  push(chunk: string): void
  flush(): void
  getInvalidComponents(): number
} {
  let buffer = ''
  let textMode: 'plain' | 'structured' | undefined
  let primaryText = ''
  let deferredText = ''
  let invalidComponents = 0
  const recordInvalidComponent = () => {
    invalidComponents += 1
  }

  const enqueueText = (mode: 'plain' | 'structured', text: string) => {
    if (!textMode) {
      if (!text.trim()) return
      textMode = mode
    }

    if (mode === textMode) {
      primaryText += text
      enqueue({ type: 'delta', text })
      return
    }

    deferredText += text
  }

  // A ``` or ```json fence is held until its content shows whether it only wrapped citation/event lines;
  // such a fence is dropped with its closing marker instead of reaching the answer empty.
  let heldFence: { text: string; consumedLines: boolean } | undefined
  let inCodeBlock = false
  const handleLine = (line: string, hadTrailingNewline: boolean) => {
    const raw = hadTrailingNewline ? `${line}\n` : line
    const isFence = CITATION_FENCE.test(line.trim())
    if (!heldFence) {
      if (isFence && !inCodeBlock) {
        heldFence = { text: raw, consumedLines: false }
        return
      }
      if (line.trim().startsWith('```')) inCodeBlock = !inCodeBlock
      parsePiOutputLine(line, hadTrailingNewline, options, enqueue, enqueueText, recordInvalidComponent)
      return
    }
    if (isFence) {
      if (!heldFence.consumedLines) enqueueText('plain', `${heldFence.text}${raw}`)
      heldFence = undefined
      return
    }
    if (!line.trim()) {
      heldFence.text += raw
      return
    }
    let emittedText = false
    parsePiOutputLine(line, hadTrailingNewline, options, enqueue, (mode, text) => {
      if (heldFence) {
        enqueueText('plain', heldFence.text)
        heldFence = undefined
        inCodeBlock = true
      }
      emittedText = true
      enqueueText(mode, text)
    }, recordInvalidComponent)
    if (!emittedText && heldFence) heldFence.consumedLines = true
  }

  return {
    push(chunk: string) {
      buffer += chunk
      const lines = buffer.split(/\r?\n/u)
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        handleLine(line, true)
      }
    },
    flush() {
      if (buffer.length > 0) {
        handleLine(buffer, false)
      }
      if (heldFence && !heldFence.consumedLines) enqueueText('plain', heldFence.text)
      heldFence = undefined
      if (
        deferredText.trim() &&
        normalizeOutputText(deferredText) !== normalizeOutputText(primaryText)
      ) {
        enqueue({ type: 'delta', text: deferredText })
      }
      buffer = ''
    },
    getInvalidComponents() {
      return invalidComponents
    }
  }
}

interface PiOutputOptions {
  answerComponents: boolean
}

// The fallback answer drops the event lines the parser consumed, and any fence they leave empty.
function withoutEventLines(text: string): string {
  return text
    .split(/\r?\n/u)
    .filter((line) => typeof parseJsonLine(line.trim())?.type !== 'string')
    .join('\n')
    .replace(/^```(?:json)?[ \t]*\n```[ \t]*(?:\n|$)/gmu, '')
}

function parsePiOutputLine(
  line: string,
  hadTrailingNewline: boolean,
  options: PiOutputOptions,
  enqueue: (event: ChatRunnerStreamEvent) => void,
  enqueueText: (mode: 'plain' | 'structured', text: string) => void,
  recordInvalidComponent: () => void
): void {
  const trimmed = line.trim()
  if (!trimmed) {
    if (hadTrailingNewline || line.length > 0) enqueueText('plain', hadTrailingNewline ? `${line}\n` : line)
    return
  }

  const event = parseJsonLine(trimmed)
  if (!event || typeof event !== 'object') {
    if (options.answerComponents && trimmed.startsWith('{') && /"type"\s*:\s*"component"/.test(trimmed)) {
      recordInvalidComponent()
      console.warn('[ujimu] answer component dropped', { code: 'ANSWER_COMPONENT_INVALID' })
      return
    }
    if (/^[\[{]/u.test(trimmed)) return
    enqueueText('plain', hadTrailingNewline ? `${line}\n` : line)
    return
  }

  if (event.type === 'citations' && Array.isArray(event.citations)) {
    for (const citation of event.citations.filter(isCitationLike)) {
      enqueue({ type: 'citation', citation })
    }
    return
  }

  if (event.type === 'citation' && isCitationLike(event.citation)) {
    enqueue({ type: 'citation', citation: event.citation })
    return
  }

  if (event.type === 'component') {
    if (!options.answerComponents) return
    const component = normalizeAnswerComponent(event)
    if (component) enqueue({ type: 'component', component })
    else {
      recordInvalidComponent()
      console.warn('[ujimu] answer component dropped', { code: 'ANSWER_COMPONENT_INVALID' })
    }
    return
  }

  if (event.type === 'delta' && typeof event.text === 'string') {
    enqueueText('structured', event.text)
    return
  }

  if (event.type === 'metrics') {
    const totalTokens = typeof event.totalTokens === 'number' && Number.isFinite(event.totalTokens) && event.totalTokens > 0
      ? Math.trunc(event.totalTokens)
      : undefined
    if (totalTokens) {
      enqueue({ type: 'metrics', totalTokens })
    }
    return
  }

  if (event.type === 'title' && typeof event.title === 'string') {
    enqueue({ type: 'title', title: event.title })
    return
  }

  if (event.type === 'done') {
    const outcome = event.outcome === 'answered' || event.outcome === 'insufficient_context'
      ? event.outcome
      : event.grounded === false
        ? 'insufficient_context'
        : 'answered'
    enqueue({ type: 'done', grounded: outcome === 'answered', outcome })
  }
}

function normalizeOutputText(text: string): string {
  return text.trim().replace(/\s+/gu, ' ')
}

const EXCERPT_WORKFLOW = [
  'Wiki excerpts retrieved for this question are included below. If they fully support the answer and its citations, answer from them directly without reading the schema, wiki/index.md or other files.',
  'Read files only when the excerpts are insufficient, ambiguous or conflicting.',
  'When the excerpts are insufficient, read the local schema and wiki/index.md and continue with the standard workflow.',
  'When the answer is a list of cases (for example, every situation that requires notice), treat the excerpts as incomplete unless they plainly cover every case, and continue with the standard workflow from wiki/index.md, reading the pages of the excerpts first.'
].join(' ')

const ANSWER_COMPONENT_RULES = `
Answer components: after the answer text and before the citation JSON lines, you may add components that the Ujimu interface renders.
- Clarification: when the wiki gives different answers depending on a fact the user did not state (for example the contract type, the length of service, the VAT regime or the vehicle type), or when the current context is insufficient and one fact would let you answer. Give one short question and 2 to 4 options; each option is a complete follow-up question in European Portuguese that the user can send as is. Still answer whatever the wiki already supports first.
- Deadlines: only when the answer states deadlines or obligations supported by the wiki; each item has a short label, the deadline and the legal article.
Every fact in a component must also appear in the answer text and be supported by the wiki. Omit components when they do not apply; most answers need none. Components never replace the citations.
Emit each component as one JSON line, on its own line, outside any code fence:
{"type":"component","component":"clarification","question":"...","options":["...","..."]}
{"type":"component","component":"deadlines","title":"...","items":[{"label":"...","deadline":"...","articleRef":"Artigo ..."}]}
`

export function buildChatPrompt(input: ChatRunnerInput): string {
  return `Answer the user question using this specialist workspace.

Follow the llm-wiki Query workflow, including derived-first retrieval. ${input.wikiExcerpts ? EXCERPT_WORKFLOW : 'Read the local schema and wiki/index.md before candidate pages.'}
The current working directory is the specialist root. Use the available tools normally.
If you include machine-readable citations, emit them as JSON lines in one of these optional shapes:
{"type":"citations","citations":[{"sourceTitle":"...","sourceFile":"raw/...","articleRefs":["Artigo ..."]}]}
{"type":"citation","citation":{"sourceTitle":"...","sourceFile":"raw/...","articleRefs":["Artigo ..."]}}
Also emit one concise conversation title that specifically summarizes the user's question, at most 80 characters, as a separate JSON line:
{"type":"title","title":"Prazo legal para férias"}
Never use a generic label such as "Título gerado", "Título pendente", or "Nova conversa".
Finish with exactly one terminal JSON line. Use answered only when the specialist wiki supports the substantive answer; otherwise explain the limitation and use insufficient_context:
{"type":"done","outcome":"answered"}
{"type":"done","outcome":"insufficient_context"}
Otherwise answer in plain text; missing or malformed citations will simply be omitted by Ujimu. Missing or malformed title metadata will also be omitted.
${input.answerComponents ? ANSWER_COMPONENT_RULES : ''}
${input.wikiExcerpts ? formatWikiExcerpts(input.wikiExcerpts) : formatRetrievalHintBlock(input.retrievalHints)}

Known citation metadata, if useful:
${formatCitationEvidence(input.citationEvidence)}

User question:
${input.question}

Conversation context:
${formatConversationContext(input.conversationContext)}
`
}

function formatRetrievalHintBlock(hints: ChatRunnerInput['retrievalHints']): string {
  return `Candidate wiki paths from a recent matching consultation, if any:
${hints?.wikiPaths.length ? hints.wikiPaths.join('\n') : '(none)'}
These paths are hints only. Re-read them and verify the current question; they never override an applicable derived page. If that derived page fully supports the answer and its citations, do not read other pages merely to reconfirm it.`
}

// Mirrors the text output of the llm-wiki `wiki_index.py search` command.
function formatWikiExcerpts(excerpts: WikiExcerpts): string {
  const blocks = excerpts.results.map((result, index) => [
    `[${index + 1}] ${result.path} | ${result.title} (score ${result.score.toFixed(3)})`,
    ...(result.heading ? [`## ${result.heading}`] : []),
    result.text,
    ...(result.citations ? [`Page citations: ${result.citations.split(/\s+/u).filter(Boolean).join(' ')}`] : [])
  ].join('\n'))
  const sources = excerpts.sources.length > 0
    ? `\n\nSources (use these exact values for sourceTitle and sourceFile):\n${excerpts.sources
        .map((source) => `- ${source.page} -> sourceTitle: ${JSON.stringify(source.sourceTitle)}, sourceFile: ${JSON.stringify(source.sourceFile)}`)
        .join('\n')}`
    : ''
  return `Retrieved wiki excerpts (semantic search over this specialist wiki, best first):\n${blocks.join('\n\n')}${sources}`
}

function formatCitationEvidence(citations: ChatRunnerInput['citationEvidence']): string {
  if (citations.length === 0) {
    return '(none)'
  }

  return citations.map((citation) => JSON.stringify(citation)).join('\n')
}

function formatConversationContext(context: ChatRunnerInput['conversationContext']): string {
  if (!context || context.length === 0) {
    return '(none)'
  }

  return context
    .map((message) => `${message.role.toUpperCase()}: ${message.content}`)
    .join('\n')
}

function parseJsonLine(line: string): any | undefined {
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

function extractAssistantText(message: unknown): string {
  const content = (message as { content?: unknown })?.content
  if (!Array.isArray(content)) return ''

  return content
    .map((part) => {
      if (!part || typeof part !== 'object') return ''
      const text = (part as { text?: unknown }).text
      return typeof text === 'string' ? text : ''
    })
    .filter(Boolean)
    .join('\n')
}

function extractLatestAssistantText(messages: unknown): string {
  if (!Array.isArray(messages)) return ''

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if ((message as { role?: unknown })?.role === 'assistant') {
      const text = extractAssistantText(message)
      if (text) return text
    }
  }

  return ''
}

function extractAssistantFailure(message: unknown): Error | undefined {
  const assistant = message as { role?: unknown; stopReason?: unknown; errorMessage?: unknown }
  if (assistant?.role !== 'assistant' || assistant.stopReason !== 'error') return undefined
  return new Error(typeof assistant.errorMessage === 'string' ? assistant.errorMessage : 'Pi assistant failed.')
}

function extractLatestAssistantFailure(messages: unknown): Error | undefined {
  if (!Array.isArray(messages)) return undefined

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if ((messages[index] as { role?: unknown })?.role === 'assistant') {
      return extractAssistantFailure(messages[index])
    }
  }

  return undefined
}

function extractTotalTokens(message: unknown): number | undefined {
  const totalTokens = (message as { usage?: { totalTokens?: unknown } })?.usage?.totalTokens
  if (typeof totalTokens !== 'number' || !Number.isFinite(totalTokens) || totalTokens <= 0) return undefined
  return Math.trunc(totalTokens)
}

function extractLatestAssistantTotalTokens(messages: unknown): number | undefined {
  if (!Array.isArray(messages)) return undefined

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if ((message as { role?: unknown })?.role === 'assistant') {
      const totalTokens = extractTotalTokens(message)
      if (totalTokens) return totalTokens
    }
  }

  return undefined
}

function isCitationLike(value: unknown): value is ChatCitation {
  if (!value || typeof value !== 'object') return false
  const citation = value as ChatCitation
  return (
    typeof citation.sourceTitle === 'string' &&
    (citation.sourceFile === undefined || typeof citation.sourceFile === 'string') &&
    Array.isArray(citation.articleRefs)
  )
}

async function* toAsyncDeltas(deltas: string[]): AsyncIterable<string> {
  for (const delta of deltas) {
    yield delta
  }
}
