import type { DatabaseSync } from 'node:sqlite'
import type { SpecialistPathOptions } from '../specialists/paths'
import type { SpecialistRuntime } from '../specialists/schema'
import { canUseSpecialist, resolveSpecialistAccessSubjectFromUser } from '../specialists/access'
import { getSpecialistById } from '../specialists/registry'
import { scheduleDueBackgroundJobs } from '../jobs/background'
import type { QuotaSubject } from '../quota/policy'
import { assertQuotaAllowedWithFallback } from '../quota/usage'
import { enqueueDerivedAnswerVerification, readQuarantinedDerivedPaths } from '../analytics/answer-verification'
import { recordQuestionAnalyticsEvent } from '../analytics/questions'
import {
  buildConversationContext,
  getConversationSummary,
  getEditableMessagePiEntryId,
  getLastCompletedTurnForRegeneration,
  hasConversationPiEntryPair,
  listConversationMessagesForPi,
  persistCompletedHistoryTurn,
  updateConversationPiEntryMappings,
  type ConversationTitleRunner
} from '../history/repository'
import { normalizeAnswerComponent, type ChatAnswerComponent } from './answer-components'
import { normalizeChatCitation } from './citations'
import { getCitationEvidence } from './context'
import { createDefaultChatRunner, isPiChatEnabled } from './pi-runner'
import { storeRetrievalHints } from './retrieval-cache'
import { embedWithLocalModel, isSemanticRetrievalEnabled, lookupRetrievalHintsWithSemantic } from './semantic-retrieval'
import { searchWikiExcerpts, type WikiExcerptSearch } from './wiki-excerpts'
import {
  ChatConversationBusyError,
  ChatConversationExpiredError,
  ChatConversationUnauthorizedError,
  openChatSessionTurn,
  type ChatSessionTurn
} from './session-store'
import {
  ChatRequestError,
  specialistNotFound,
  validateChatRequestBody,
  type ChatQuestionOrigin,
  type ValidatedChatRequest
} from './request'
import type {
  ChatAnswerOutcome,
  ChatCitation,
  ChatConversationContextMessage,
  ChatEngineRunner,
  ChatRunnerStreamEvent,
  ChatStreamEvent
} from './types'

const STREAM_ERROR_MESSAGE =
  'Ocorreu um erro ao preparar a resposta. Tente novamente dentro de alguns minutos.'

export interface ChatQuotaOptions {
  database: DatabaseSync
  subject: QuotaSubject
  fallbackSubject?: QuotaSubject
  occurredAt?: Date
}

export interface ChatHistoryOptions {
  database: DatabaseSync
  subject: QuotaSubject
  now?: Date
  titleRunner?: ConversationTitleRunner
  titleTimeoutMs?: number
}

export interface ChatAnalyticsOptions {
  database: DatabaseSync
  visitorId?: string
  userId?: string
  now?: Date
}

export interface CreateChatEventStreamOptions extends SpecialistPathOptions {
  runner?: ChatEngineRunner
  piChatEnabled?: boolean
  /** Overrides UJIMU_ANSWER_COMPONENTS_ENABLED. */
  answerComponentsEnabled?: boolean
  quota?: ChatQuotaOptions
  history?: ChatHistoryOptions
  analytics?: ChatAnalyticsOptions
  persistentChatSessions?: boolean
  chatSessionDataDir?: string
  chatSessionSecret?: string
  chatSessionNow?: Date
  searchWikiExcerpts?: WikiExcerptSearch
}

const WIKI_EXCERPT_TIMEOUT_MS = 5_000

const defaultSearchWikiExcerpts: WikiExcerptSearch = (input) =>
  searchWikiExcerpts(input, { embed: embedWithLocalModel, timeoutMs: WIKI_EXCERPT_TIMEOUT_MS })

export async function createChatEventStreamFromBody(
  body: unknown,
  options: CreateChatEventStreamOptions = {}
): Promise<AsyncIterable<ChatStreamEvent>> {
  const input = validateChatRequestBody(body)
  return createChatEventStream(input, options)
}

export async function createChatEventStream(
  input: ValidatedChatRequest,
  options: CreateChatEventStreamOptions = {}
): Promise<AsyncIterable<ChatStreamEvent>> {
  const specialistId = resolveSpecialistIdForRequest(input, options)
  const specialist = await getSpecialistById(specialistId, options)

  if (!specialist) {
    throw specialistNotFound(specialistId)
  }

  const accessDatabase = options.history?.database ?? options.quota?.database
  const accessUserId = resolveHistoryUserId(options.history)
    ?? (options.quota?.subject.type === 'anonymous' ? undefined : options.quota?.subject.id)
  const accessSubject = resolveSpecialistAccessSubjectFromUser(accessDatabase, accessUserId, { env: process.env })
  if (!canUseSpecialist(specialist, accessSubject)) {
    throw specialistNotFound(specialistId)
  }

  return createChatEventStreamForSpecialist(specialist, input, options)
}

export async function createChatEventStreamForSpecialist(
  specialist: SpecialistRuntime,
  input: ValidatedChatRequest,
  options: CreateChatEventStreamOptions = {}
): Promise<AsyncIterable<ChatStreamEvent>> {
  const historyUserId = resolveHistoryUserId(options.history)
  const qualityDatabase = options.analytics?.database ?? options.history?.database ?? options.quota?.database
  const piChatEnabled = isPiChatEnabled(options.piChatEnabled)
  const persistentChatSessions = options.persistentChatSessions ?? !options.runner
  const regeneration = input.regenerateLast && historyUserId
    ? resolveRegisteredRegeneration(options.history!.database, {
        userId: historyUserId,
        conversationId: input.conversationId!,
        question: input.question
      })
    : undefined
  const replacementMessageId = regeneration?.userMessageId ?? input.replaceFromMessageId
  const chatSession = persistentChatSessions && piChatEnabled
    ? await preparePersistentChatSession(specialist, input, options, historyUserId, replacementMessageId)
    : undefined

  if (input.regenerateLast && !chatSession) {
    throw new ChatRequestError(409, 'CONVERSATION_BUSY', 'Regeneration requires a persistent chat session.')
  }

  try {
    if (options.quota) {
      assertQuotaAllowedWithFallback(options.quota.database, {
        primary: {
          subject: options.quota.subject,
          specialistId: specialist.id,
          userTimezone: input.clientTimezone,
          occurredAt: options.quota.occurredAt
        },
        fallback: options.quota.fallbackSubject
          ? {
              subject: options.quota.fallbackSubject,
              specialistId: specialist.id,
              userTimezone: input.clientTimezone,
              occurredAt: options.quota.occurredAt
            }
          : undefined
      })
    }

    if (chatSession && historyUserId && chatSession.rehydratedMappings.length > 0) {
      updateConversationPiEntryMappings(options.history!.database, {
        userId: historyUserId,
        conversationId: chatSession.internalConversationId,
        mappings: chatSession.rehydratedMappings
      })
    }

    const conversationContext = !chatSession && historyUserId
      ? buildRunnerConversationContext(options.history?.database, {
          userId: historyUserId,
          conversationId: input.conversationId,
          beforeMessageId: replacementMessageId
        })
      : undefined
    const historyPersistence = historyUserId
      ? {
          database: options.history!.database,
          userId: historyUserId,
          specialistId: specialist.id,
          specialistName: specialist.name,
          conversationId: chatSession?.internalConversationId ?? input.conversationId,
          createConversationIfMissing: Boolean(chatSession && !input.conversationId),
          replaceFromMessageId: replacementMessageId,
          question: input.question,
          titleRunner: options.history!.titleRunner,
          titleTimeoutMs: options.history!.titleTimeoutMs,
          now: options.history!.now
        }
      : undefined

    const citationEvidence = await getCitationEvidence(specialist)
    const blockedWikiPaths = qualityDatabase
      ? readQuarantinedDerivedPathsSafely(qualityDatabase, specialist.id)
      : []
    const foundExcerpts = isSemanticRetrievalEnabled()
      ? await (options.searchWikiExcerpts ?? defaultSearchWikiExcerpts)({
          specialistRoot: specialist.paths.root,
          question: input.question,
          blockedWikiPaths
        })
      : undefined
    const wikiExcerpts = foundExcerpts?.results.length ? foundExcerpts : undefined
    const retrievalHints = options.analytics && !wikiExcerpts
      ? await lookupRetrievalHintsSafely(options.analytics, specialist.id, input.question, blockedWikiPaths)
      : undefined
    await chatSession?.beginTurn()

    const runner = options.runner ?? createDefaultChatRunner(piChatEnabled)
    const answerComponents = options.answerComponentsEnabled ?? process.env.UJIMU_ANSWER_COMPONENTS_ENABLED === 'true'
    const runnerInput = {
      specialist,
      question: input.question,
      ...(input.clientTimezone ? { clientTimezone: input.clientTimezone } : {}),
      citationEvidence,
      ...(retrievalHints ? { retrievalHints } : {}),
      ...(wikiExcerpts ? { wikiExcerpts } : {}),
      ...(blockedWikiPaths.length > 0 ? { blockedWikiPaths } : {}),
      ...(conversationContext && conversationContext.length > 0 ? { conversationContext } : {}),
      ...(chatSession ? { piSessionManager: chatSession.manager } : {}),
      ...(answerComponents ? { answerComponents } : {})
    }

    return streamChatWithRunner({
      runner,
      runnerInput,
      history: historyPersistence,
      chatSession,
      analytics: buildAnalyticsPersistence(conversationContext, answerComponents)
    })
  } catch (error) {
    await chatSession?.rollback().catch(() => undefined)
    chatSession?.release()
    throw error
  }

  function buildAnalyticsPersistence(
    conversationContext: ChatConversationContextMessage[] | undefined,
    answerComponents: boolean
  ): StreamAnalyticsPersistence | undefined {
    if (!options.analytics) return undefined

    return {
      database: options.analytics.database,
      specialistId: specialist.id,
      specialistRoot: specialist.paths.root,
      question: input.question,
      origin: input.origin ?? 'typed',
      answerComponents,
      conversationContext: conversationContext ?? [],
      userTimezone: input.clientTimezone,
      visitorId: options.analytics.visitorId,
      userId: options.analytics.userId,
      now: options.analytics.now
    }
  }
}

async function preparePersistentChatSession(
  specialist: SpecialistRuntime,
  input: ValidatedChatRequest,
  options: CreateChatEventStreamOptions,
  historyUserId: string | undefined,
  replacementMessageId: string | undefined
): Promise<ChatSessionTurn> {
  const database = options.history?.database
  const replaceFromPiEntryId = historyUserId && database && input.conversationId && replacementMessageId
    ? getEditableMessagePiEntryId(database, {
        userId: historyUserId,
        conversationId: input.conversationId,
        messageId: replacementMessageId
      })
    : undefined

  try {
    return await openChatSessionTurn({
      cwd: specialist.paths.root,
      ...(options.chatSessionDataDir ? { dataDir: options.chatSessionDataDir } : {}),
      ...(options.chatSessionSecret ? { secret: options.chatSessionSecret } : {}),
      ...(options.chatSessionNow ? { now: options.chatSessionNow } : {}),
      specialistId: specialist.id,
      identity: historyUserId ? { type: 'registered', userId: historyUserId } : { type: 'anonymous' },
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(replaceFromPiEntryId ? { replaceFromPiEntryId } : {}),
      ...(replacementMessageId ? { replaceFromHistoryMessageId: replacementMessageId } : {}),
      ...(input.regenerateLast && !historyUserId ? { regenerateLastQuestion: input.question } : {}),
      ...(replacementMessageId && !replaceFromPiEntryId ? { reconstructFromHistory: true } : {}),
      ...(historyUserId && database && input.conversationId
        ? {
            loadRehydrationMessages: () => listConversationMessagesForPi(database, {
              userId: historyUserId,
              conversationId: input.conversationId!,
              beforeMessageId: replacementMessageId
            })
          }
        : {}),
      ...(historyUserId && database && input.conversationId
        ? {
            isPersistedEntryPair: (entryIds: { userPiEntryId: string; assistantPiEntryId: string }) =>
              hasConversationPiEntryPair(database, {
                userId: historyUserId,
                conversationId: input.conversationId!,
                ...entryIds
              })
          }
        : {})
    })
  } catch (error) {
    if (error instanceof ChatConversationBusyError) {
      throw new ChatRequestError(409, 'CONVERSATION_BUSY', 'Conversation already has an active request.')
    }
    if (error instanceof ChatConversationExpiredError || error instanceof ChatConversationUnauthorizedError) {
      throw new ChatRequestError(404, 'HISTORY_NOT_FOUND', 'Conversation was not found.')
    }
    throw error
  }
}

function resolveRegisteredRegeneration(
  database: DatabaseSync,
  input: { userId: string; conversationId: string; question: string }
): { userMessageId: string } {
  const turn = getLastCompletedTurnForRegeneration(database, input)
  if (!turn) throw new ChatRequestError(404, 'HISTORY_NOT_FOUND', 'Completed conversation turn was not found.')
  if (turn.question !== input.question) {
    throw new ChatRequestError(400, 'INVALID_CHAT_REQUEST', 'Regeneration question must match the latest turn.')
  }
  return { userMessageId: turn.userMessageId }
}

function resolveSpecialistIdForRequest(
  input: ValidatedChatRequest,
  options: CreateChatEventStreamOptions
): string {
  const userId = resolveHistoryUserId(options.history)
  if (!userId || !input.conversationId || !options.history) {
    return input.specialistId
  }

  const conversation = getConversationSummary(options.history.database, {
    userId,
    conversationId: input.conversationId
  })

  if (!conversation) {
    throw new ChatRequestError(404, 'HISTORY_NOT_FOUND', 'Conversation was not found.')
  }

  return conversation.specialistId
}

function resolveHistoryUserId(history: ChatHistoryOptions | undefined): string | undefined {
  if (!history || history.subject.type === 'anonymous') return undefined
  return history.subject.id
}

function buildRunnerConversationContext(
  database: DatabaseSync | undefined,
  input: { userId: string; conversationId?: string; beforeMessageId?: string }
): ChatConversationContextMessage[] | undefined {
  if (!database || !input.conversationId) return undefined

  return buildConversationContext(database, {
    userId: input.userId,
    conversationId: input.conversationId,
    beforeMessageId: input.beforeMessageId
  }).map((message) => ({ role: message.role, content: message.content }))
}

function normalizeCitations(citations: ChatCitation[]): ChatCitation[] {
  return citations
    .map(normalizeChatCitation)
    .filter((citation): citation is ChatCitation => Boolean(citation))
}

function normalizeTotalTokens(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined
  return Math.trunc(value)
}

function normalizeNonNegativeCount(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return 0
  return Math.trunc(value)
}

function streamChatWithRunner(input: {
  runner: ChatEngineRunner
  runnerInput: Parameters<ChatEngineRunner['run']>[0]
  history?: StreamHistoryPersistence
  chatSession?: ChatSessionTurn
  analytics?: StreamAnalyticsPersistence
}): AsyncIterable<ChatStreamEvent> {
  return (async function* () {
    try {
      const result = await input.runner.run(input.runnerInput)

      if (result.events) {
        yield* streamRunnerEventResult({
          events: result.events,
          answerComponents: input.runnerInput.answerComponents,
          history: input.history,
          chatSession: input.chatSession,
          analytics: input.analytics
        })
        return
      }

      const citations = normalizeCitations(result.citations)

      yield* streamRunnerResult({
        grounded: result.grounded,
        citations: result.grounded ? citations : [],
        deltas: result.deltas,
        history: input.history,
        chatSession: input.chatSession,
        analytics: input.analytics,
        analyticsOutcome: result.outcome ?? (result.grounded ? 'answered' : undefined),
        consultedDocuments: result.consultedDocuments,
        title: result.title
      })
    } finally {
      await input.chatSession?.rollback().catch(() => undefined)
      input.chatSession?.release()
    }
  })()
}

interface StreamHistoryPersistence {
  database: DatabaseSync
  userId: string
  specialistId: string
  specialistName: string
  conversationId?: string
  createConversationIfMissing?: boolean
  replaceFromMessageId?: string
  question: string
  titleRunner?: ConversationTitleRunner
  titleTimeoutMs?: number
  now?: Date
}

interface StreamAnalyticsPersistence {
  database: DatabaseSync
  specialistId: string
  specialistRoot: string
  question: string
  origin: ChatQuestionOrigin
  answerComponents: boolean
  conversationContext: ChatConversationContextMessage[]
  userTimezone?: string
  visitorId?: string
  userId?: string
  now?: Date
}

interface ComponentAnalyticsFields {
  shownClarification: boolean | null
  shownDeadlines: boolean | null
  receivedComponents: number | null
  invalidComponents: number | null
}

async function* streamRunnerEventResult(input: {
  events: AsyncIterable<ChatRunnerStreamEvent>
  answerComponents?: boolean
  history?: StreamHistoryPersistence
  chatSession?: ChatSessionTurn
  analytics?: StreamAnalyticsPersistence
}): AsyncIterable<ChatStreamEvent> {
  let answer = ''
  const receivedCitations: ChatCitation[] = []
  let citations: ChatCitation[] = []
  const receivedComponents: ChatAnswerComponent[] = []
  let sawDone = false
  let grounded = false
  let analyticsOutcome: ChatAnswerOutcome | undefined
  let consultedDocuments: string[] | undefined
  let readDocuments: string[] | undefined
  let totalTokens: number | undefined
  let title: string | undefined
  let invalidComponentsCount = 0

  try {
    for await (const event of withHeartbeat(input.events)) {
      if (event.type === 'status' || event.type === 'heartbeat') {
        yield event
        continue
      }

      if (event.type === 'citation') {
        receivedCitations.push(event.citation)
        citations = normalizeCitations(receivedCitations)
        continue
      }

      if (event.type === 'delta') {
        answer += event.text
        yield { type: 'delta', text: event.text }
        continue
      }

      if (event.type === 'metrics') {
        totalTokens = normalizeTotalTokens(event.totalTokens) ?? totalTokens
        continue
      }

      if (event.type === 'title') {
        title = event.title
        continue
      }

      if (event.type === 'component') {
        if (input.answerComponents) receivedComponents.push(event.component)
        continue
      }

      sawDone = true
      grounded = event.grounded
      analyticsOutcome = event.outcome ?? (event.grounded ? 'answered' : undefined)
      consultedDocuments = event.consultedDocuments
      readDocuments = event.readDocuments ?? event.consultedDocuments
      if (input.answerComponents) {
        invalidComponentsCount = normalizeNonNegativeCount(event.invalidComponents)
      }
      break
    }

    if (!sawDone) {
      throw new Error('Runner stream ended without a done event.')
    }

    if (!grounded) {
      citations = []
    }

    const validReceivedComponents = receivedComponents.reduce(
      (count, candidate) => count + (normalizeAnswerComponent(candidate) ? 1 : 0),
      0
    )

    yield* completeStreamResult({
      answer,
      grounded,
      citations: grounded ? citations : [],
      components: selectAnswerComponents(receivedComponents, { grounded, cited: citations.length > 0 }),
      receivedComponentsCount: validReceivedComponents,
      invalidComponentsCount,
      ...(totalTokens ? { totalTokens } : {}),
      history: input.history,
      chatSession: input.chatSession,
      analytics: input.analytics,
      analyticsOutcome,
      consultedDocuments,
      readDocuments,
      title
    })
  } catch {
    yield { type: 'error', code: 'CHAT_STREAM_FAILED', message: STREAM_ERROR_MESSAGE }
    yield { type: 'done', grounded: false }
  }
}

async function* withHeartbeat(
  events: AsyncIterable<ChatRunnerStreamEvent>,
  intervalMs = 5_000
): AsyncIterable<ChatRunnerStreamEvent | { type: 'heartbeat' }> {
  const iterator = events[Symbol.asyncIterator]()
  let next = iterator.next()

  try {
    while (true) {
      const result = await Promise.race([
        next.then((value) => ({ type: 'next' as const, value })),
        delay(intervalMs).then(() => ({ type: 'heartbeat' as const }))
      ])

      if (result.type === 'heartbeat') {
        yield { type: 'heartbeat' }
        continue
      }

      if (result.value.done) {
        break
      }

      yield result.value.value
      next = iterator.next()
    }
  } finally {
    await iterator.return?.()
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function* streamRunnerResult(input: {
  grounded: boolean
  citations: ChatCitation[]
  deltas: AsyncIterable<string>
  history?: StreamHistoryPersistence
  chatSession?: ChatSessionTurn
  analytics?: StreamAnalyticsPersistence
  analyticsOutcome?: ChatAnswerOutcome
  consultedDocuments?: string[]
  title?: string
}): AsyncIterable<ChatStreamEvent> {
  let answer = ''

  try {
    for await (const text of input.deltas) {
      if (text.length > 0) {
        answer += text
        yield { type: 'delta', text }
      }
    }

    yield* completeStreamResult({
      answer,
      grounded: input.grounded,
      citations: input.citations,
      history: input.history,
      chatSession: input.chatSession,
      analytics: input.analytics,
      analyticsOutcome: input.analyticsOutcome,
      consultedDocuments: input.consultedDocuments,
      readDocuments: input.consultedDocuments,
      title: input.title
    })
  } catch {
    yield { type: 'error', code: 'CHAT_STREAM_FAILED', message: STREAM_ERROR_MESSAGE }
    yield { type: 'done', grounded: false }
  }
}

// First valid component of each kind; deadlines state facts, so they need a grounded, cited answer.
function selectAnswerComponents(received: ChatAnswerComponent[], answer: { grounded: boolean; cited: boolean }): ChatAnswerComponent[] {
  const selected = new Map<ChatAnswerComponent['kind'], ChatAnswerComponent>()
  for (const candidate of received) {
    const component = normalizeAnswerComponent(candidate)
    if (!component || selected.has(component.kind)) continue
    if (component.kind === 'deadlines' && !(answer.grounded && answer.cited)) continue
    selected.set(component.kind, component)
  }
  return [...selected.values()]
}

async function* completeStreamResult(input: {
  answer: string
  grounded: boolean
  citations: ChatCitation[]
  components?: ChatAnswerComponent[]
  receivedComponentsCount?: number
  invalidComponentsCount?: number
  totalTokens?: number
  history?: StreamHistoryPersistence
  chatSession?: ChatSessionTurn
  analytics?: StreamAnalyticsPersistence
  analyticsOutcome?: ChatAnswerOutcome
  consultedDocuments?: string[]
  readDocuments?: string[]
  title?: string
}): AsyncIterable<ChatStreamEvent> {
  for (const citation of input.citations) {
    yield { type: 'citation', citation }
  }
  for (const component of input.components ?? []) {
    yield { type: 'component', component }
  }

  let persisted: Awaited<ReturnType<typeof persistCompletedHistoryTurn>> | undefined
  const piEntryIds = input.chatSession
    ? await input.chatSession.captureCompletedEntryIds({ now: input.history?.now })
    : undefined

  if (input.history) {
    persisted = await persistCompletedHistoryTurn(input.history.database, {
      userId: input.history.userId,
      specialistId: input.history.specialistId,
      specialistName: input.history.specialistName,
      ...(input.history.conversationId ? { conversationId: input.history.conversationId } : {}),
      ...(input.history.createConversationIfMissing ? { createConversationIfMissing: true } : {}),
      ...(input.history.replaceFromMessageId ? { replaceFromMessageId: input.history.replaceFromMessageId } : {}),
      ...(piEntryIds ? {
        userPiEntryId: piEntryIds.userPiEntryId,
        assistantPiEntryId: piEntryIds.assistantPiEntryId
      } : {}),
      question: input.history.question,
      answer: input.answer,
      grounded: input.grounded,
      citations: input.citations,
      ...(input.components?.length ? { components: input.components } : {}),
      ...(input.history.now ? { now: input.history.now } : {}),
      ...(input.history.titleRunner ? { titleRunner: input.history.titleRunner } : {}),
      ...(input.title ? { generatedTitle: input.title } : {}),
      ...(input.history.titleTimeoutMs !== undefined ? { titleTimeoutMs: input.history.titleTimeoutMs } : {})
    })
  }

  const sessionCommit = input.chatSession
    ? await input.chatSession.commit({ now: input.history?.now })
    : undefined

  if (persisted) {
    yield {
      type: 'history',
      conversationId: persisted.conversationId,
      userMessageId: persisted.userMessageId,
      assistantMessageId: persisted.assistantMessageId,
      title: persisted.title,
      titleStatus: persisted.titleStatus
    }
  }

  if (sessionCommit) {
    yield { type: 'conversation', conversationId: sessionCommit.conversationId }
  }

  if (input.analytics && input.analyticsOutcome) {
    const selected = input.components ?? []
    const componentAnalytics: ComponentAnalyticsFields = input.analytics.answerComponents
      ? {
          shownClarification: selected.some((component) => component.kind === 'clarification'),
          shownDeadlines: selected.some((component) => component.kind === 'deadlines'),
          receivedComponents: input.receivedComponentsCount ?? 0,
          invalidComponents: input.invalidComponentsCount ?? 0
        }
      : {
          shownClarification: null,
          shownDeadlines: null,
          receivedComponents: null,
          invalidComponents: null
        }

    scheduleQuestionAnalytics(
      input.analytics,
      input.analyticsOutcome,
      input.answer,
      input.citations,
      input.consultedDocuments,
      input.readDocuments,
      componentAnalytics,
      persisted
    )
  }

  const totalTokens = normalizeTotalTokens(input.totalTokens)
  if (totalTokens) {
    yield { type: 'metrics', totalTokens }
  }

  yield {
    type: 'done',
    grounded: input.grounded
  }
}

async function lookupRetrievalHintsSafely(
  analytics: ChatAnalyticsOptions,
  specialistId: string,
  question: string,
  blockedWikiPaths: string[]
) {
  try {
    return await lookupRetrievalHintsWithSemantic(analytics.database, {
      specialistId,
      question,
      now: analytics.now,
      blockedWikiPaths
    })
  } catch {
    console.error('[ujimu] retrieval hint lookup failed', {
      code: 'RETRIEVAL_HINT_LOOKUP_FAILED'
    })
    return undefined
  }
}

function readQuarantinedDerivedPathsSafely(database: DatabaseSync, specialistId: string): string[] {
  try {
    return readQuarantinedDerivedPaths(database, specialistId)
  } catch {
    console.error('[ujimu] derived page quarantine lookup failed', {
      code: 'DERIVED_PAGE_QUARANTINE_LOOKUP_FAILED'
    })
    return []
  }
}

function scheduleQuestionAnalytics(
  analytics: StreamAnalyticsPersistence,
  outcome: ChatAnswerOutcome,
  answer: string,
  citations: ChatCitation[],
  consultedDocuments: string[] | undefined,
  readDocuments: string[] | undefined,
  componentAnalytics: ComponentAnalyticsFields,
  persisted?: { conversationId: string; userMessageId: string }
): void {
  setImmediate(async () => {
    try {
      const event = recordQuestionAnalyticsEvent(analytics.database, {
        specialistId: analytics.specialistId,
        outcome,
        question: analytics.question,
        origin: analytics.origin,
        shownClarification: componentAnalytics.shownClarification,
        shownDeadlines: componentAnalytics.shownDeadlines,
        receivedComponents: componentAnalytics.receivedComponents,
        invalidComponents: componentAnalytics.invalidComponents,
        userTimezone: analytics.userTimezone,
        visitorId: analytics.visitorId,
        userId: analytics.userId,
        conversationId: persisted?.conversationId,
        userMessageId: persisted?.userMessageId,
        // Derivation candidates count only the files the agent had to read.
        consultedDocumentCount: readDocuments?.length,
        occurredAt: analytics.now
      })
      if (event && outcome === 'answered' && consultedDocuments && consultedDocuments.length > 0) {
        storeRetrievalHints(analytics.database, {
          sourceEventId: event.id,
          wikiPaths: consultedDocuments,
          now: analytics.now
        })
      }
      if (event && outcome === 'answered' && readDocuments && readDocuments.length > 0) {
        const verification = await enqueueDerivedAnswerVerification(analytics.database, {
          sourceEventId: event.id,
          specialistRoot: analytics.specialistRoot,
          originalAnswer: answer,
          originalCitations: citations,
          conversationContext: analytics.conversationContext,
          consultedDocuments: readDocuments,
          now: analytics.now
        })
        if (verification) scheduleDueBackgroundJobs()
      }
    } catch {
      console.error('[ujimu] telemetry task failed', {
        code: 'CHAT_TELEMETRY_WRITE_FAILED'
      })
    }
  })
}

async function* toAsyncDeltas(deltas: string[]): AsyncIterable<string> {
  for (const delta of deltas) {
    yield delta
  }
}
