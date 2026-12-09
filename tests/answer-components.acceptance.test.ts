import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeAnswerComponent } from '../server/utils/chat/answer-components'
import type { ChatAnswerComponent } from '../server/utils/chat/answer-components'
import { createChatEventStreamForSpecialist } from '../server/utils/chat/engine'
import type { ChatCitation, ChatEngineRunner, ChatRunnerInput, ChatRunnerStreamEvent, ChatStreamEvent } from '../server/utils/chat/types'
import { initializeDatabase } from '../server/utils/db'
import {
  buildConversationContext,
  deleteConversation,
  deleteConversationsForSpecialist,
  getConversation,
  listConversationMessagesForPi,
  persistCompletedHistoryTurn
} from '../server/utils/history/repository'
import type { SpecialistRuntime } from '../server/utils/specialists/schema'
import { formatAssistantResponseForClipboard } from '../utils/chat-copy'

const createUjimuPiSessionMock = vi.hoisted(() => vi.fn())

vi.mock('../server/utils/pi/session', () => ({
  createUjimuPiSession: createUjimuPiSessionMock
}))

const SECRET = 'answer-components-test-secret-with-32-bytes!'
const BASE_TIME = new Date('2026-12-06T10:00:00.000Z')

const clarification: ChatAnswerComponent = {
  kind: 'clarification',
  question: 'Que tipo de contrato?',
  options: ['Contrato por tempo indeterminado?', 'Contrato a termo?']
}
const deadlines: ChatAnswerComponent = {
  kind: 'deadlines',
  title: 'Prazos declarativos',
  items: [{ label: 'Declaração periódica', deadline: 'último dia útil do mês seguinte', articleRef: 'Artigo 44.º' }]
}
const citation: ChatCitation = { sourceTitle: 'Código do IVA', sourceFile: 'raw/civa.md', articleRefs: ['Artigo 44.º'] }
const clarificationLine = JSON.stringify({
  type: 'component',
  component: 'clarification',
  question: 'Que tipo de contrato?',
  options: ['Contrato por tempo indeterminado?', 'Contrato a termo?']
})

describe('answer components acceptance (slice 82)', () => {
  const originalFlag = process.env.UJIMU_ANSWER_COMPONENTS_ENABLED

  beforeEach(() => {
    createUjimuPiSessionMock.mockReset()
    delete process.env.UJIMU_ANSWER_COMPONENTS_ENABLED
  })

  afterEach(() => {
    vi.restoreAllMocks()
    if (originalFlag === undefined) delete process.env.UJIMU_ANSWER_COMPONENTS_ENABLED
    else process.env.UJIMU_ANSWER_COMPONENTS_ENABLED = originalFlag
  })

  describe('contract and runner', () => {
    it('S1 leaves the prompt and the events unchanged without answerComponents', async () => {
      const { prompts, events } = await runPi(`Resposta.\n${clarificationLine}\n`)

      expect(prompts[0]).not.toContain('Answer components')
      expect(events.some((event) => event.type === 'component')).toBe(false)
    })

    it('S1 keeps a bracketed answer line that is not JSON in the fallback text', async () => {
      const { events } = await runPi('[Artigo 5](wiki/a.md) diz X.\n')

      expect(joinDeltas(events)).toContain('[Artigo 5](wiki/a.md) diz X.')
    })

    it('S3 adds the component rules and formats to the prompt with answerComponents', async () => {
      const { prompts } = await runPi('Resposta.\n', { answerComponents: true })

      expect(prompts[0]).toContain('Answer components')
      expect(prompts[0]).toContain('{"type":"component","component":"clarification"')
      expect(prompts[0]).toContain('{"type":"component","component":"deadlines"')
      expect(prompts[0]).toContain('outside any code fence')
    })

    it('S4 turns a valid component line into an event and keeps it out of the text, fenced or not', async () => {
      for (const text of [
        `Resposta.\n${clarificationLine}\n`,
        `Resposta.\n\n\`\`\`json\n${clarificationLine}\n\`\`\`\n`
      ]) {
        const { events } = await runPi(text, { answerComponents: true })

        expect(events).toContainEqual({ type: 'component', component: clarification })
        expect(joinDeltas(events).trim()).toBe('Resposta.')
      }
    })

    it('S5 rejects components outside the limits and logs only a code', async () => {
      const longText = (length: number) => 'a'.repeat(length)
      const item = { label: 'Declaração periódica', deadline: 'último dia útil', articleRef: 'Artigo 44.º' }
      const invalid: unknown[] = [
        { component: 'clarification', question: 'Que tipo?', options: ['Um?'] },
        { component: 'clarification', question: 'Que tipo?', options: ['1?', '2?', '3?', '4?', '5?'] },
        { component: 'clarification', question: 'Que tipo?', options: ['Um?', longText(201)] },
        { component: 'clarification', question: longText(301), options: ['Um?', 'Dois?'] },
        { component: 'clarification', question: '   ', options: ['Um?', 'Dois?'] },
        { component: 'clarification', question: 'Que tipo?', options: ['Um?', ' '] },
        { component: 'deadlines', title: 'Prazos', items: [] },
        { component: 'deadlines', title: 'Prazos', items: Array.from({ length: 13 }, () => item) },
        { component: 'deadlines', title: 'Prazos', items: [{ label: 'Declaração', deadline: 'mensal' }] },
        { component: 'deadlines', title: 'Prazos', items: [{ ...item, deadline: longText(301) }] },
        { component: 'deadlines', title: ' ', items: [item] },
        { component: 'calculator', question: 'Quanto?', options: ['Um?', 'Dois?'] },
        { component: 'clarification', question: 42, options: ['Um?', 'Dois?'] },
        'clarification',
        null
      ]
      for (const value of invalid) {
        expect(normalizeAnswerComponent(value)).toBeUndefined()
      }

      expect(normalizeAnswerComponent({ component: 'clarification', question: ' Que tipo de contrato? ', options: [' Contrato por tempo indeterminado? ', 'Contrato a termo?'] }))
        .toEqual(clarification)
      expect(normalizeAnswerComponent(deadlines)).toEqual(deadlines)

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const secret = 'Pergunta privada?'
      const { events } = await runPi(
        `Resposta.\n${JSON.stringify({ type: 'component', component: 'clarification', question: secret, options: ['Só uma?'] })}\n`,
        { answerComponents: true }
      )

      expect(events.some((event) => event.type === 'component')).toBe(false)
      expect(warn).toHaveBeenCalledWith(expect.any(String), { code: 'ANSWER_COMPONENT_INVALID' })
      expect(JSON.stringify(warn.mock.calls)).not.toContain(secret)
    })

    it('S6 never shows component JSON when the answer is only a component', async () => {
      const { events } = await runPi(`${clarificationLine}\n{"type":"done","outcome":"insufficient_context"}\n`, { answerComponents: true })

      expect(events).toContainEqual({ type: 'component', component: clarification })
      expect(joinDeltas(events)).not.toContain('"type"')

      const fenced = await runPi(`\`\`\`json\n${clarificationLine}\n{"type":"done","outcome":"insufficient_context"}\n\`\`\`\n`, { answerComponents: true })
      expect(fenced.events).toContainEqual({ type: 'component', component: clarification })
      expect(joinDeltas(fenced.events)).not.toContain('```')
    })
  })

  describe('engine', () => {
    it('S2 maps the flag to the runner input and drops components when it is off', async () => {
      const fixture = await createFixture()
      const inputs: ChatRunnerInput[] = []
      const runner = eventRunner(groundedEvents([clarification]), inputs)

      const off = await stream(fixture, runner)
      expect(inputs[0].answerComponents).toBeUndefined()
      expect(off.some((event) => event.type === 'component')).toBe(false)

      const overridden = await stream(fixture, runner, { answerComponentsEnabled: true })
      expect(inputs[1].answerComponents).toBe(true)
      expect(overridden).toContainEqual({ type: 'component', component: clarification })

      process.env.UJIMU_ANSWER_COMPONENTS_ENABLED = 'true'
      const fromEnv = await stream(fixture, runner)
      expect(inputs[2].answerComponents).toBe(true)
      expect(fromEnv).toContainEqual({ type: 'component', component: clarification })
    })

    it('S7 emits components after the citations and before history', async () => {
      const fixture = await createFixture()
      const database = await registeredDatabase(fixture)
      const events = await stream(fixture, eventRunner(groundedEvents([clarification, deadlines])), {
        answerComponentsEnabled: true,
        history: { database, subject: { type: 'registered', id: 'user-a' }, now: BASE_TIME }
      })

      expect(events.map((event) => event.type)).toEqual(['delta', 'citation', 'component', 'component', 'history', 'done'])
      expect(events.filter((event) => event.type === 'component')).toEqual([
        { type: 'component', component: clarification },
        { type: 'component', component: deadlines }
      ])
      database.close()
    })

    it('S8 keeps only the first component of each kind', async () => {
      const fixture = await createFixture()
      const second = { ...clarification, question: 'Qual é a antiguidade?' }
      const events = await stream(fixture, eventRunner(groundedEvents([clarification, second])), { answerComponentsEnabled: true })

      expect(events.filter((event) => event.type === 'component')).toEqual([{ type: 'component', component: clarification }])
    })

    it('S9 keeps only the clarification when the answer is not grounded', async () => {
      const fixture = await createFixture()
      const events = await stream(fixture, eventRunner([
        { type: 'delta', text: 'O contexto actual não chega.' },
        { type: 'citation', citation },
        { type: 'component', component: clarification },
        { type: 'component', component: deadlines },
        { type: 'done', grounded: false, outcome: 'insufficient_context' }
      ]), { answerComponentsEnabled: true })

      expect(events.filter((event) => event.type === 'component')).toEqual([{ type: 'component', component: clarification }])
      expect(events.some((event) => event.type === 'citation')).toBe(false)
    })

    it('S10 drops deadlines from a grounded answer without valid citations', async () => {
      const fixture = await createFixture()
      const events = await stream(fixture, eventRunner([
        { type: 'delta', text: 'Resposta.' },
        { type: 'component', component: clarification },
        { type: 'component', component: deadlines },
        { type: 'done', grounded: true, outcome: 'answered' }
      ]), { answerComponentsEnabled: true })

      expect(events.filter((event) => event.type === 'component')).toEqual([{ type: 'component', component: clarification }])
    })
  })

  describe('history', () => {
    it('S11 stores components for registered users only and returns them with the flag off', async () => {
      const fixture = await createFixture()
      const database = await registeredDatabase(fixture)
      const events = await stream(fixture, eventRunner(groundedEvents([clarification, deadlines])), {
        answerComponentsEnabled: true,
        history: { database, subject: { type: 'registered', id: 'user-a' }, now: BASE_TIME }
      })
      const conversationId = historyEvent(events).conversationId

      expect(getConversation(database, { userId: 'user-a', conversationId })?.messages[1].components).toEqual([clarification, deadlines])

      const storedBefore = componentCount(database)
      const anonymous = await stream(fixture, eventRunner(groundedEvents([clarification])), {
        answerComponentsEnabled: true,
        history: { database, subject: { type: 'anonymous', id: 'anon-a' }, now: BASE_TIME }
      })
      expect(anonymous).toContainEqual({ type: 'component', component: clarification })
      expect(componentCount(database)).toBe(storedBefore)

      const saved = await persistCompletedHistoryTurn(database, completedTurn({ components: [deadlines] }))
      expect(getConversation(database, { userId: 'user-a', conversationId: saved.conversationId })?.messages[1].components).toEqual([deadlines])
      database.close()
    })

    it('S12 removes components with edited, regenerated and deleted messages', async () => {
      const fixture = await createFixture()
      const database = await registeredDatabase(fixture)
      const history = { database, subject: { type: 'registered' as const, id: 'user-a' }, now: BASE_TIME }

      const first = await stream(fixture, eventRunner(groundedEvents([clarification])), { answerComponentsEnabled: true, history })
      const firstTurn = historyEvent(first)
      expect(componentCount(database)).toBe(1)
      await stream(fixture, eventRunner(groundedEvents([])), { answerComponentsEnabled: true, history }, {
        conversationId: firstTurn.conversationId,
        replaceFromMessageId: firstTurn.userMessageId,
        question: 'Pergunta editada'
      })
      expect(componentCount(database)).toBe(0)

      const persistent = {
        answerComponentsEnabled: true,
        piChatEnabled: true,
        persistentChatSessions: true,
        chatSessionDataDir: fixture.dataDir,
        chatSessionSecret: SECRET,
        chatSessionNow: BASE_TIME,
        history
      }
      const withComponents = await stream(fixture, persistentEventRunner([clarification]), persistent, { question: 'pergunta igual' })
      const regenerated = historyEvent(withComponents)
      expect(componentCount(database)).toBe(1)
      await stream(fixture, persistentEventRunner([]), persistent, {
        conversationId: regenerated.conversationId,
        question: 'pergunta igual',
        regenerateLast: true
      })
      expect(componentCount(database)).toBe(0)

      const deleted = await persistCompletedHistoryTurn(database, completedTurn({ components: [clarification] }))
      deleteConversation(database, { userId: 'user-a', conversationId: deleted.conversationId })
      await persistCompletedHistoryTurn(database, completedTurn({ components: [deadlines] }))
      expect(componentCount(database)).toBe(1)
      deleteConversationsForSpecialist(database, 'iva')
      expect(componentCount(database)).toBe(0)

      expect(database.prepare('PRAGMA foreign_key_list(message_components)').all()).toContainEqual(
        expect.objectContaining({ table: 'conversation_messages', from: 'message_id', on_delete: 'CASCADE' })
      )
      database.close()
    })

    it('applies migration 0025 over a database at 0024', async () => {
      const fixture = await createFixture()
      const dbPath = join(fixture.dataDir, 'db', 'ujimu.sqlite')
      const database = await initializeDatabase({ dataDir: fixture.dataDir, dbPath })
      database.exec("DROP TABLE message_components; DELETE FROM schema_migrations WHERE version = '0025_message_components';")
      database.close()

      const migrated = await initializeDatabase({ dataDir: fixture.dataDir, dbPath })
      expect(migrated.prepare("SELECT version FROM schema_migrations WHERE version = '0025_message_components'").get())
        .toEqual({ version: '0025_message_components' })
      expect(componentCount(migrated)).toBe(0)
      migrated.close()
    })

    it('S13 skips stored components that no longer validate', async () => {
      const fixture = await createFixture()
      const database = await registeredDatabase(fixture)
      const saved = await persistCompletedHistoryTurn(database, completedTurn({ components: [clarification] }))
      database.prepare(`
        INSERT INTO message_components (id, message_id, kind, payload_json, shown_order)
        VALUES ('broken', ?, 'deadlines', '{broken', 1)
      `).run(saved.assistantMessageId)

      expect(getConversation(database, { userId: 'user-a', conversationId: saved.conversationId })?.messages[1].components).toEqual([clarification])
      database.close()
    })

    it('S14 adds the clarification to the rebuilt conversation context', async () => {
      const fixture = await createFixture()
      const database = await registeredDatabase(fixture)
      const saved = await persistCompletedHistoryTurn(database, completedTurn({ answer: 'Depende do contrato.', components: [clarification] }))
      const expected = 'Clarification offered: Que tipo de contrato? Options: Contrato por tempo indeterminado? | Contrato a termo?'

      const forPi = listConversationMessagesForPi(database, { userId: 'user-a', conversationId: saved.conversationId })
      const context = buildConversationContext(database, { userId: 'user-a', conversationId: saved.conversationId })
      expect(forPi[1].content).toContain('Depende do contrato.')
      expect(forPi[1].content).toContain(expected)
      expect(context[1].content).toContain(expected)
      database.close()
    })
  })

  describe('copy and page', () => {
    it('S15 copies deadlines as a list before the sources and leaves the clarification out', () => {
      const components = [clarification, deadlines]
      const copied = formatAssistantResponseForClipboard({ text: 'Resposta.', citations: [citation], components })

      expect(copied).toContain('Resposta.\n\nPrazos:\n- Declaração periódica: último dia útil do mês seguinte (Artigo 44.º)\n\nFontes:\n1. Código do IVA')
      expect(copied).not.toContain('Que tipo de contrato?')
    })

    it('S16 renders components from the stream and history as text, with Portuguese labels and no icons', async () => {
      const page = await readFile('pages/index.vue', 'utf8')

      expect(page).toContain("event.type === 'component'")
      expect(page).toContain('components: message.components ?? []')
      expect(page).toContain('aria-label="Opções de clarificação"')
      expect(page).toContain('Prazos')
      expect(page).toContain("startQuestion(option, { origin: 'clarification' })")
      expect(page).not.toMatch(/v-html="[^"]*component/)
      expect(page).not.toContain('<UIcon')
      expect(page).not.toContain('i-lucide')
    })
  })
})

async function runPi(text: string, input: Partial<ChatRunnerInput> = {}): Promise<{ prompts: string[]; events: ChatRunnerStreamEvent[] }> {
  const prompts: string[] = []
  let subscriber: ((event: unknown) => void) | undefined
  createUjimuPiSessionMock.mockResolvedValue({
    session: {
      prompt: vi.fn(async (prompt: string) => {
        prompts.push(prompt)
        const message = { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' }
        subscriber?.({ type: 'message_start', message: { role: 'assistant', content: [] } })
        subscriber?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text } })
        subscriber?.({ type: 'message_end', message })
        subscriber?.({ type: 'agent_end', messages: [message] })
      }),
      subscribe: vi.fn((callback: (event: unknown) => void) => {
        subscriber = callback
        return () => {
          subscriber = undefined
        }
      }),
      abort: vi.fn(async () => undefined),
      dispose: vi.fn()
    }
  })

  const { createPiChatRunner } = await import('../server/utils/chat/pi-runner')
  const run = await createPiChatRunner().run({
    specialist: testSpecialist('/tmp/ujimu/specialties/iva'),
    question: 'Quanto tempo de aviso prévio tenho de dar?',
    citationEvidence: [citation],
    ...input
  })
  const events: ChatRunnerStreamEvent[] = []
  for await (const event of run.events!) events.push(event)
  return { prompts, events }
}

function joinDeltas(events: Array<{ type: string }>): string {
  return events.map((event) => event.type === 'delta' ? (event as unknown as { text: string }).text : '').join('')
}

function groundedEvents(components: ChatAnswerComponent[]): ChatRunnerStreamEvent[] {
  return [
    { type: 'delta', text: 'Resposta.' },
    { type: 'citation', citation },
    ...components.map((component) => ({ type: 'component' as const, component })),
    { type: 'done', grounded: true, outcome: 'answered' }
  ]
}

function eventRunner(events: ChatRunnerStreamEvent[], inputs: ChatRunnerInput[] = []): ChatEngineRunner {
  return {
    async run(input) {
      inputs.push(input)
      return {
        grounded: true,
        citations: [],
        deltas: (async function* () {})(),
        events: (async function* () { yield* events })()
      }
    }
  }
}

function persistentEventRunner(components: ChatAnswerComponent[]): ChatEngineRunner {
  return {
    async run(input) {
      appendPiTurn(input.piSessionManager, input.question, 'Resposta.')
      return {
        grounded: true,
        citations: [],
        deltas: (async function* () {})(),
        events: (async function* () { yield* groundedEvents(components) })()
      }
    }
  }
}

function appendPiTurn(manager: any, question: string, answer: string): void {
  manager.appendMessage({ role: 'user', content: question, timestamp: Date.now() })
  manager.appendMessage({
    role: 'assistant',
    content: [{ type: 'text', text: answer }],
    api: 'openai-completions',
    provider: 'test',
    model: 'test',
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop',
    timestamp: Date.now()
  })
}

async function stream(
  fixture: { specialistDir: string },
  runner: ChatEngineRunner,
  options: Record<string, unknown> = {},
  request: Record<string, unknown> = {}
): Promise<ChatStreamEvent[]> {
  const events: ChatStreamEvent[] = []
  for await (const event of await createChatEventStreamForSpecialist(
    testSpecialist(fixture.specialistDir),
    { specialistId: 'iva', question: 'Quanto tempo de aviso prévio tenho de dar?', ...request } as never,
    { runner, ...options } as never
  )) events.push(event)
  return events
}

function historyEvent(events: ChatStreamEvent[]): { conversationId: string; userMessageId: string } {
  const event = events.find((candidate) => candidate.type === 'history')
  if (!event || event.type !== 'history') throw new Error('Expected a history event')
  return event
}

async function createFixture(): Promise<{ dataDir: string; specialistDir: string }> {
  const root = await mkdtemp(join(tmpdir(), 'ujimu-answer-components-'))
  const dataDir = join(root, 'data')
  const specialistDir = join(root, 'specialists', 'iva')
  await mkdir(specialistDir, { recursive: true })
  await writeFile(join(specialistDir, 'AGENTS.md'), '# Specialist\n')
  return { dataDir, specialistDir }
}

async function registeredDatabase(fixture: { dataDir: string }): Promise<DatabaseSync> {
  const database = await initializeDatabase({ dataDir: fixture.dataDir, dbPath: join(fixture.dataDir, 'db', 'ujimu.sqlite') })
  database.prepare('INSERT OR IGNORE INTO users (id, created_at) VALUES (?, ?)').run('user-a', BASE_TIME.toISOString())
  return database
}

function componentCount(database: DatabaseSync): number {
  return (database.prepare('SELECT COUNT(*) AS count FROM message_components').get() as { count: number }).count
}

function completedTurn(overrides: Partial<Parameters<typeof persistCompletedHistoryTurn>[1]> = {}): Parameters<typeof persistCompletedHistoryTurn>[1] {
  return {
    userId: 'user-a',
    specialistId: 'iva',
    specialistName: 'IVA',
    question: 'Pergunta de teste',
    answer: 'Resposta de teste',
    grounded: true,
    citations: [citation],
    now: BASE_TIME,
    ...overrides
  }
}

function testSpecialist(root: string): SpecialistRuntime {
  return {
    id: 'iva',
    name: 'IVA',
    description: 'IVA',
    wiki_type: 'legislation-regulatory',
    system_prompt: '',
    citations_required: true,
    streaming_enabled: true,
    status: 'active',
    company_id: null,
    seo: { title: '', description: '', introduction: '', topics: [], limitations: '', call_to_action: '' },
    paths: {
      root,
      config: join(root, 'specialist.yaml'),
      raw: join(root, 'raw'),
      converted: join(root, 'converted'),
      wiki: join(root, 'wiki'),
      ingest: join(root, 'ingest'),
      ingestState: join(root, 'ingest', 'state.json')
    }
  }
}
