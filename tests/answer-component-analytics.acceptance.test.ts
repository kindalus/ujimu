import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { createApp, createRouter, toWebHandler, type EventHandler } from 'h3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import adminQuestionAnalyticsHandler from '../server/api/admin/analytics/questions.get'
import chatHandler from '../server/api/chat.post'
import sourceExcerptHandler from '../server/api/specialists/[id]/source-excerpt.get'
import { summarizeComponentMeasures } from '../server/utils/analytics/components'
import { deleteQuestionAnalyticsForSpecialist } from '../server/utils/analytics/questions'
import { createSessionToken } from '../server/utils/auth/session'
import type { ChatAnswerComponent } from '../server/utils/chat/answer-components'
import { createChatEventStreamFromBody, type CreateChatEventStreamOptions } from '../server/utils/chat/engine'
import { ChatRequestError, validateChatRequestBody } from '../server/utils/chat/request'
import { resetSourceExcerptCacheForTests } from '../server/utils/chat/source-excerpts'
import type { ChatCitation, ChatEngineRunner, ChatRunnerInput, ChatRunnerStreamEvent, ChatStreamEvent } from '../server/utils/chat/types'
import { createCompany, replaceCompanyMemberships, upsertCorporateSubscription } from '../server/utils/companies/repository'
import { initializeDatabase } from '../server/utils/db'
import { scanSpecialistRawSources } from '../server/utils/ingestion/detect'
import { readIngestionState, writeIngestionState } from '../server/utils/ingestion/state'
import { storeRawSource } from '../server/utils/ingestion/storage'
import { enqueueSpecialistHardResetJob, runDueBackgroundJobs } from '../server/utils/jobs/background'
import { QuotaExceededError } from '../server/utils/quota/errors'
import { resolveQuotaPolicy } from '../server/utils/quota/policy'
import { createSpecialist } from '../server/utils/specialists/manager'
import { getSpecialistById, resetSpecialistRegistryForTests } from '../server/utils/specialists/registry'
import type { SpecialistRuntime } from '../server/utils/specialists/schema'
import {
  combineComponentMeasures, formatMeasureRate,
  type ComponentMeasures, type ComponentMeasuresWindow, type QuestionAnalyticsResponse
} from '../utils/admin-ui'

const createUjimuPiSessionMock = vi.hoisted(() => vi.fn())
vi.mock('../server/utils/pi/session', () => ({ createUjimuPiSession: createUjimuPiSessionMock }))

const FIXED_NOW = new Date('2026-12-07T12:00:00.000Z')
const SESSION_SECRET = 'answer-component-analytics-secret'
const ADMIN_EMAIL = 'admin@example.com'
const DEFAULT_RAW = 'lgt.original.md'
const CLARIFICATION: ChatAnswerComponent = { kind: 'clarification', question: 'Que tipo de contrato?', options: ['Contrato a termo?', 'Contrato sem termo?'] }
const DEADLINES: ChatAnswerComponent = { kind: 'deadlines', title: 'Prazos declarativos', items: [{ label: 'Aviso prévio', deadline: '30 dias antes da cessação', articleRef: 'Artigo 1.º' }] }
const CITATION: ChatCitation = { sourceTitle: 'Código do IVA', sourceFile: 'raw/iva-fonte.original.md', articleRefs: ['Artigo 1.º'] }
const FIXTURE_F = [
  '---', 'title: Lei de Teste', '#### ARTIGO 1.º', '---',
  '# DIÁRIO DA REPÚBLICA', '## ÓRGÃO OFICIAL DA REPÚBLICA DE ANGOLA', '## SUMÁRIO · Lei n.º 1/26 — Aprova o Código de Teste',
  '# LEI DE TESTE', '## CAPÍTULO I', '### Princípios', '#### ARTIGO 1.º', '##### (Âmbito)', 'SENTINELA_A1', 'Continuação do artigo um.',
  '#### ARTIGO 2.º', 'texto dois inicio', 'SENTINELA_A2_FIM', '#### ARTIGO 69.º-B (Regime especial)', 'texto regime', ''
].join('\n')
const FIXTURE_D = '### ARTIGO 3.º\ncorpo tres\n#### ARTIGO 4.º\ncorpo quatro\n### ARTIGO 5.º\ncorpo cinco\n'
const FIXTURE_UNKNOWN = '# TESTE\n#### ARTIGO 1.º\ncorpo\n#### ARTIGO 1.º\ncorpo bis\n'
const WINDOW_KEYS = [
  'answered', 'answeredMeasured', 'answeredWithClarification', 'answersWithDeadlines',
  'clarificationDeadEnds', 'clarificationQuestions', 'clarificationsClicked', 'clarificationsShown',
  'componentsOff', 'deadEndsResolved', 'excerptFailures', 'excerptOpens',
  'insufficientContext', 'insufficientMeasured', 'insufficientWithClarification',
  'invalidComponents', 'pairedClicks', 'questions', 'receivedComponents',
  'since', 'typedQuestions', 'unpairedClicks', 'unrecorded', 'until'
]
const S11_CURRENT = makeWindow('2026-11-07T12:00:00.000Z', '2026-12-07T12:00:00.000Z', {
  questions: 15, unrecorded: 1, componentsOff: 1, typedQuestions: 9, clarificationQuestions: 5,
  answered: 9, answeredMeasured: 7, answeredWithClarification: 1,
  insufficientContext: 6, insufficientMeasured: 6, insufficientWithClarification: 5,
  clarificationsShown: 6, clarificationsClicked: 3, pairedClicks: 3, unpairedClicks: 2,
  deadEndsResolved: 2, clarificationDeadEnds: 1, answersWithDeadlines: 2, receivedComponents: 8, invalidComponents: 1
})
const S11_PREVIOUS = makeWindow('2026-10-08T12:00:00.000Z', '2026-11-07T12:00:00.000Z', {
  questions: 3, componentsOff: 3, typedQuestions: 3, answered: 1, insufficientContext: 2
})

const tempDirs: string[] = []
const openDbs: DatabaseSync[] = []

beforeEach(() => {
  createUjimuPiSessionMock.mockReset()
  resetSpecialistRegistryForTests()
  resetSourceExcerptCacheForTests()
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const db of openDbs.splice(0)) { try { db.close() } catch { /* closed */ } }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('answer component analytics acceptance (slice 84)', () => {
  it('S1 validates origin values and rejects values outside the allowed list', () => {
    expect(validateChatRequestBody({ specialistId: 'iva', question: 'Q', origin: 'clarification' }).origin).toBe('clarification')
    expect(validateChatRequestBody({ specialistId: 'iva', question: 'Q', origin: 'typed' }).origin).toBe('typed')
    expect('origin' in validateChatRequestBody({ specialistId: 'iva', question: 'Q' })).toBe(false)
    expect('origin' in validateChatRequestBody({ specialistId: 'iva', question: 'Q', origin: null })).toBe(false)
    for (const origin of ['button', '', 'Clarification', 1, true, {}]) {
      let caught: unknown
      try { validateChatRequestBody({ specialistId: 'iva', question: 'Q', origin }) } catch (error) { caught = error }
      expect(caught).toBeInstanceOf(ChatRequestError)
      expect(caught).toMatchObject({ statusCode: 400, code: 'INVALID_CHAT_REQUEST' })
    }
  })

  it('S2 rejects an invalid origin in POST /api/chat with 400 before quota or analytics', async () => {
    const { dataDir, db } = await createChatEnv('iva')
    const fetchChat = makeRouteFetch(dataDir, 'post', '/api/chat', chatHandler, { UJIMU_PI_CHAT_ENABLED: undefined })
    const response = await fetchChat(new Request('http://local/api/chat', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ specialistId: 'iva', question: 'Qual a taxa de IVA?', origin: 'button' })
    }))
    expect(response.status).toBe(400)
    expect(((await response.json()) as { data?: { code?: string } }).data?.code).toBe('INVALID_CHAT_REQUEST')
    await flushAnalytics()
    expect(countRows(db, 'request_events')).toBe(0)
    expect(countRows(db, 'question_analytics_events')).toBe(0)
  })

  it('S3 enforces identical anonymous quota across typed and clarification origins', async () => {
    const dailyLimit = resolveQuotaPolicy({ subjectType: 'anonymous' }).dailyLimit!
    const { specialtiesRoot, db } = await createChatEnv('iva')
    const runSpy = vi.fn(async (input: ChatRunnerInput) => ({ grounded: true, citations: [input.citationEvidence[0]], deltas: toAsyncDeltas(['Resposta.']) }))
    const quota = { database: db, subject: { type: 'anonymous' as const, id: 'anon-chat' }, occurredAt: FIXED_NOW }

    for (let i = 0; i < dailyLimit; i++) {
      await collectEvents(await createChatEventStreamFromBody(
        { specialistId: 'iva', question: `Pergunta ${i}`, origin: i % 2 === 0 ? 'typed' : 'clarification' },
        { specialtiesRoot, runner: { run: runSpy }, quota }
      ))
    }
    runSpy.mockClear()
    await expect(createChatEventStreamFromBody(
      { specialistId: 'iva', question: 'Pergunta extra', origin: 'clarification' },
      { specialtiesRoot, runner: { run: runSpy }, quota }
    )).rejects.toBeInstanceOf(QuotaExceededError)
    expect(runSpy).not.toHaveBeenCalled()
    expect(db.prepare("SELECT COUNT(*) AS count FROM request_events WHERE decision = 'allowed'").get()).toEqual({ count: dailyLimit })
    expect(db.prepare("SELECT COUNT(*) AS count FROM request_events WHERE decision = 'denied'").get()).toEqual({ count: 1 })
  })

  it('S4 records origin, shown flags, and component counts for clarification and deadline turns', async () => {
    useFixedClock()
    const { specialtiesRoot, db } = await createChatEnv('iva')
    await runTurn(specialtiesRoot, { specialistId: 'iva', question: 'Qual o aviso prévio?' }, {
      runner: eventRunner([
        { type: 'delta', text: 'Depende do contrato.' },
        { type: 'component', component: CLARIFICATION },
        { type: 'done', grounded: false, outcome: 'insufficient_context' }
      ]),
      answerComponentsEnabled: true, analytics: { database: db, visitorId: 'visitor-a' }
    })
    await runTurn(specialtiesRoot, { specialistId: 'iva', question: 'Contrato a termo?', origin: 'clarification' }, {
      runner: eventRunner([
        { type: 'delta', text: 'O aviso prévio é de 30 dias.' },
        { type: 'citation', citation: CITATION },
        { type: 'component', component: DEADLINES },
        { type: 'done', grounded: true, outcome: 'answered' }
      ]),
      answerComponentsEnabled: true, analytics: { database: db, visitorId: 'visitor-a' }
    })
    expect(readComponentColumns(db)).toEqual([
      { origin: 'typed', shown_clarification: 1, shown_deadlines: 0, received_components: 1, invalid_components: 0, outcome: 'insufficient_context' },
      { origin: 'clarification', shown_clarification: 0, shown_deadlines: 1, received_components: 1, invalid_components: 0, outcome: 'answered' }
    ])
  })

  it('S5 records nulls when components flag is off and zeroes for delta-only runner when flag is on', async () => {
    const { specialtiesRoot, db } = await createChatEnv('iva')
    await runTurn(specialtiesRoot, { specialistId: 'iva', question: 'Flag desligada' }, {
      runner: eventRunner([
        { type: 'delta', text: 'Depende do contrato.' },
        { type: 'component', component: CLARIFICATION },
        { type: 'done', grounded: false, outcome: 'insufficient_context' }
      ]),
      answerComponentsEnabled: false, analytics: { database: db, visitorId: 'v-off' }
    })
    await runTurn(specialtiesRoot, { specialistId: 'iva', question: 'Só deltas' }, {
      runner: { async run(input) { return { grounded: true, citations: [input.citationEvidence[0]], deltas: toAsyncDeltas(['Resposta.']) } } },
      answerComponentsEnabled: true, analytics: { database: db, visitorId: 'v-delta' }
    })
    expect(readComponentColumns(db)).toEqual([
      { origin: 'typed', shown_clarification: null, shown_deadlines: null, received_components: null, invalid_components: null, outcome: 'insufficient_context' },
      { origin: 'typed', shown_clarification: 0, shown_deadlines: 0, received_components: 0, invalid_components: 0, outcome: 'answered' }
    ])
  })

  it('S6 counts all valid received components before selection filters shown types', async () => {
    const { specialtiesRoot, db } = await createChatEnv('iva')
    await runTurn(specialtiesRoot, { specialistId: 'iva', question: 'Pergunta ambígua' }, {
      runner: eventRunner([
        { type: 'delta', text: 'Preciso de mais contexto.' },
        { type: 'component', component: CLARIFICATION },
        { type: 'component', component: { kind: 'clarification', question: 'Qual o sector?', options: ['Privado?', 'Público?'] } },
        { type: 'component', component: DEADLINES },
        { type: 'done', grounded: false, outcome: 'insufficient_context' }
      ]),
      answerComponentsEnabled: true, analytics: { database: db, visitorId: 'v-sel' }
    })
    expect(readComponentColumns(db)).toEqual([
      { origin: 'typed', shown_clarification: 1, shown_deadlines: 0, received_components: 3, invalid_components: 0, outcome: 'insufficient_context' }
    ])
  })

  it('S7 counts invalid and unreadable component lines in runPi without leaking invalidComponents to browser events', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const validLine = JSON.stringify({ type: 'component', component: 'clarification', question: 'Que tipo de contrato?', options: ['Contrato a termo?', 'Contrato sem termo?'] })
    const invalidLine = JSON.stringify({ type: 'component', component: 'clarification', question: 'Só uma opção?', options: ['Só uma?'] })
    const text = `Resposta.\n${validLine}\n${invalidLine}\n{"type":"component","component":"clarification","question":"Que\n{"outra":\n`

    const withFlag = await runPi(text, { answerComponents: true })
    expect(withFlag.events.filter((e) => e.type === 'component')).toHaveLength(1)
    expect(withFlag.events.find((e) => e.type === 'done')).toMatchObject({ type: 'done', invalidComponents: 2 })
    expect(warnSpy).toHaveBeenCalledTimes(2)
    for (const call of warnSpy.mock.calls) expect(call[1]).toEqual({ code: 'ANSWER_COMPONENT_INVALID' })

    const withoutFlag = await runPi(text)
    const doneWithoutFlag = withoutFlag.events.find((e) => e.type === 'done')
    expect(doneWithoutFlag).toBeDefined()
    expect('invalidComponents' in doneWithoutFlag!).toBe(false)

    const { specialtiesRoot, db } = await createChatEnv('iva')
    const streamEvents = await runTurn(specialtiesRoot, { specialistId: 'iva', question: 'Inválidos' }, {
      runner: eventRunner(withFlag.events), answerComponentsEnabled: true, analytics: { database: db, visitorId: 'v-s7' }
    })
    for (const event of streamEvents) expect('invalidComponents' in event).toBe(false)
    expect(readComponentColumns(db)[0]).toMatchObject({ received_components: 1, invalid_components: 2 })
  })

  it('S8 counts daily canonical excerpt opens without identity, cookies, raw text, or quota rows', async () => {
    useFixedClock()
    const harness = await newExcerptHarness()
    await addSource(await createTempSpecialist('laboral', harness.dataDir))

    const first = await getExcerpt(harness, { sourceFile: `raw/${DEFAULT_RAW}`, articleRef: 'Artigo 1.º, n.º 2, alínea a) XYZ' })
    expect(first.status).toBe(200)
    expect(first.headers.get('set-cookie')).toBeNull()

    const db = await openDb(harness.dataDir)
    const readOpens = () => db.prepare('SELECT specialist_id, source_file, article_key, day, opens FROM source_excerpt_daily_opens').all()
    expect(readOpens()).toEqual([{ specialist_id: 'laboral', source_file: `raw/${DEFAULT_RAW}`, article_key: '1', day: '2026-12-07', opens: 1 }])

    const second = await getExcerpt(harness, { sourceFile: `raw/${DEFAULT_RAW}`, articleRef: 'artigo 1.º' })
    expect(second.status).toBe(200)
    expect(second.headers.get('set-cookie')).toBeNull()

    const opens = readOpens()
    const failures = db.prepare('SELECT specialist_id, reason, day, failures FROM source_excerpt_daily_failures').all()
    expect(opens).toEqual([{ specialist_id: 'laboral', source_file: `raw/${DEFAULT_RAW}`, article_key: '1', day: '2026-12-07', opens: 2 }])
    expect(JSON.stringify({ opens, failures })).not.toContain('XYZ')
    expect(countRows(db, 'request_events')).toBe(0)
    expect(countRows(db, 'question_analytics_events')).toBe(0)
  })

  it('S8b skips excerpt counters for admin sessions while keeping identical 200 and 404 responses', async () => {
    useFixedClock()
    const harness = await newExcerptHarness()
    await addSource(await createTempSpecialist('laboral', harness.dataDir))
    const db = await openDb(harness.dataDir)
    seedUser(db, 'admin-s8b', [ADMIN_EMAIL])

    const adminInit = { headers: sessionHeaders('admin-s8b'), env: { UJIMU_ADMIN_CONTACTS: ADMIN_EMAIL } }
    const adminOk = await getExcerpt(harness, { sourceFile: `raw/${DEFAULT_RAW}`, articleRef: 'Artigo 1.º' }, adminInit)
    const adminMissing = await getExcerpt(harness, { sourceFile: `raw/${DEFAULT_RAW}`, articleRef: 'Artigo 999.º' }, adminInit)
    expect(adminOk.status).toBe(200)
    expect(adminMissing.status).toBe(404)
    expect(countRows(db, 'source_excerpt_daily_opens')).toBe(0)
    expect(countRows(db, 'source_excerpt_daily_failures')).toBe(0)

    const anonOk = await getExcerpt(harness, { sourceFile: `raw/${DEFAULT_RAW}`, articleRef: 'Artigo 1.º' })
    const anonMissing = await getExcerpt(harness, { sourceFile: `raw/${DEFAULT_RAW}`, articleRef: 'Artigo 999.º' })
    expect(await adminOk.json()).toEqual(await anonOk.json())
    expect(stripStack(await adminMissing.json())).toEqual(stripStack(await anonMissing.json()))
  })

  it('S9b counts real excerpt failure reasons and ignores malformed, missing specialist, and denied access requests', async () => {
    useFixedClock()
    const harness = await newExcerptHarness()
    await addSource(await createTempSpecialist('laboral', harness.dataDir), FIXTURE_F)
    await addSource(await createTempSpecialist('ambigua', harness.dataDir), FIXTURE_D)
    await addSource(await createTempSpecialist('indeterminada', harness.dataDir), FIXTURE_UNKNOWN)
    const companyId = await seedCompany(harness.dataDir, 'member@example.com')
    await addSource(await createTempSpecialist('privada', harness.dataDir, { company_id: companyId }), FIXTURE_F)

    expect((await getExcerpt(harness, { id: 'laboral', sourceFile: `raw/${DEFAULT_RAW}`, articleRef: 'Artigo 999.º' })).status).toBe(404)
    expect((await getExcerpt(harness, { id: 'laboral', sourceFile: `raw/${DEFAULT_RAW}`, articleRef: 'Artigos 1.º e 2.º' })).status).toBe(404)
    expect((await getExcerpt(harness, { id: 'ambigua', sourceFile: `raw/${DEFAULT_RAW}`, articleRef: 'Artigo 3.º' })).status).toBe(404)
    expect((await getExcerpt(harness, { id: 'indeterminada', sourceFile: `raw/${DEFAULT_RAW}`, articleRef: 'Artigo 1.º' })).status).toBe(404)
    expect((await getExcerpt(harness, { id: 'laboral', sourceFile: `raw/${DEFAULT_RAW}` })).status).toBe(400)
    expect((await getExcerpt(harness, { id: 'inexistente', sourceFile: `raw/${DEFAULT_RAW}`, articleRef: 'Artigo 1.º' })).status).toBe(404)
    expect((await getExcerpt(harness, { id: 'privada', sourceFile: `raw/${DEFAULT_RAW}`, articleRef: 'Artigo 1.º' })).status).toBe(404)

    const db = await openDb(harness.dataDir)
    const failures = db.prepare('SELECT specialist_id, reason, day, failures FROM source_excerpt_daily_failures ORDER BY specialist_id, reason').all()
    expect(failures).toEqual([
      { specialist_id: 'ambigua', reason: 'ambiguous', day: '2026-12-07', failures: 1 },
      { specialist_id: 'indeterminada', reason: 'structure_unknown', day: '2026-12-07', failures: 1 },
      { specialist_id: 'laboral', reason: 'not_found', day: '2026-12-07', failures: 1 },
      { specialist_id: 'laboral', reason: 'unsupported_ref', day: '2026-12-07', failures: 1 }
    ])
    expect(countRows(db, 'source_excerpt_daily_opens')).toBe(0)
    for (const rawRef of ['Artigo 999.º', 'Artigos 1.º e 2.º', 'Artigo 3.º', 'Artigo 1.º']) expect(JSON.stringify(failures)).not.toContain(rawRef)
  })

  it('S10 applies additive migration 0026 over 0025 preserving hints and enforcing CHECK constraints', async () => {
    const dataDir = await makeTempDir('ujimu-s84-m0026-')
    const dbPath = join(dataDir, 'db', 'ujimu.sqlite')
    const db = await initializeDatabase({ dataDir, dbPath })

    db.exec('DROP TABLE IF EXISTS source_excerpt_daily_opens; DROP TABLE IF EXISTS source_excerpt_daily_failures; DROP INDEX IF EXISTS idx_question_analytics_specialist_time;')
    const existingCols = new Set(tableCols(db, 'question_analytics_events'))
    for (const col of ['origin', 'shown_clarification', 'shown_deadlines', 'received_components', 'invalid_components']) {
      if (existingCols.has(col)) db.exec(`ALTER TABLE question_analytics_events DROP COLUMN ${col};`)
    }
    db.exec("DELETE FROM schema_migrations WHERE version = '0026_answer_component_analytics';")

    const insertLegacy = db.prepare(`INSERT INTO question_analytics_events
      (id, specialist_id, outcome, question_text, normalized_question, fingerprint, occurred_at, user_timezone, visitor_id, user_id, conversation_id, user_message_id)
      VALUES (?, 'trabalho', 'answered', ?, ?, ?, ?, 'UTC', 'v-leg', NULL, NULL, NULL)`)
    insertLegacy.run('legacy-old', 'Pergunta antiga', 'pergunta antiga', 'fp-old', '2026-12-01T10:00:00.000Z')
    insertLegacy.run('legacy-gap', 'Pergunta intervalo', 'pergunta intervalo', 'fp-gap', '2026-12-07T08:00:00.000Z')
    db.prepare(`INSERT INTO question_retrieval_hints (source_event_id, wiki_paths_json, created_at, expires_at)
      VALUES ('legacy-old', '["wiki/a.md"]', '2026-12-01T10:00:00.000Z', '2027-01-01T10:00:00.000Z')`).run()
    db.close()

    const migrated = await openDb(dataDir)
    const versions = (migrated.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as Array<{ version: string }>).map((r) => r.version)
    expect(versions).toHaveLength(26)
    expect(versions.at(-1)).toBe('0026_answer_component_analytics')

    const readRow = migrated.prepare('SELECT origin, shown_clarification, shown_deadlines, received_components, invalid_components FROM question_analytics_events WHERE id = ?')
    expect(readRow.get('legacy-old')).toEqual({ origin: 'typed', shown_clarification: null, shown_deadlines: null, received_components: null, invalid_components: null })
    expect(readRow.get('legacy-gap')).toEqual({ origin: null, shown_clarification: null, shown_deadlines: null, received_components: null, invalid_components: null })
    expect(migrated.prepare("SELECT source_event_id FROM question_retrieval_hints WHERE source_event_id = 'legacy-old'").get()).toEqual({ source_event_id: 'legacy-old' })
    expect(() => migrated.prepare("UPDATE question_analytics_events SET shown_clarification = 2 WHERE id = 'legacy-old'").run()).toThrow()
    expect(countRows(migrated, 'source_excerpt_daily_opens')).toBe(0)
    expect(countRows(migrated, 'source_excerpt_daily_failures')).toBe(0)
  })

  it('S11 computes current and previous 30-day component measures excluding admin traffic and handling pairing rules', async () => {
    useFixedClock()
    const db = await openDb(await makeTempDir('ujimu-s84-s11-'))
    seedS11Dataset(db)
    expect(summarizeComponentMeasures(db, { specialistId: 'trabalho', now: FIXED_NOW, env: { UJIMU_ADMIN_CONTACTS: ADMIN_EMAIL } }))
      .toEqual({ windowDays: 30, current: S11_CURRENT, previous: S11_PREVIOUS })
  })

  it('S12 aggregates daily excerpt opens and failures across current and previous windows with boundary days', async () => {
    useFixedClock()
    const db = await openDb(await makeTempDir('ujimu-s84-s12-'))
    seedS12Counters(db)
    const result = summarizeComponentMeasures(db, { specialistId: 'trabalho', now: FIXED_NOW, env: { UJIMU_ADMIN_CONTACTS: ADMIN_EMAIL } })
    expect(result.current.excerptOpens).toBe(6)
    expect(result.current.excerptFailures).toEqual({ not_found: 2, unsupported_ref: 1 })
    expect(result.previous.excerptOpens).toBe(5)
    expect(result.previous.excerptFailures).toEqual({})
  })

  it('S13 computes component validity counts and formatted rates for S11 and multi-component answers', async () => {
    useFixedClock()
    const db = await openDb(await makeTempDir('ujimu-s84-s13-'))
    seedS11Dataset(db)
    const s11 = summarizeComponentMeasures(db, { specialistId: 'trabalho', now: FIXED_NOW, env: { UJIMU_ADMIN_CONTACTS: ADMIN_EMAIL } })
    expect(s11.current.receivedComponents).toBe(8)
    expect(s11.current.invalidComponents).toBe(1)
    expect(formatMeasureRate(8, 9)).toBe('8 de 9 (89%)')

    const db2 = await openDb(await makeTempDir('ujimu-s84-s13b-'))
    insertAnalyticsRow(db2, ['v-case', 'trabalho', '2026-12-07T10:00:00.000Z', 'typed', 'insufficient_context', 'v1', null, null, 1, 0, 2, 1, 0])
    const second = summarizeComponentMeasures(db2, { specialistId: 'trabalho', now: FIXED_NOW })
    expect(second.current.receivedComponents).toBe(2)
    expect(second.current.invalidComponents).toBe(1)
    expect(formatMeasureRate(2, 3)).toBe('2 de 3 (67%)')
  })

  it('S14 returns componentMeasures to admin, 403 to non-admin, and isolates measure errors', async () => {
    useFixedClock()
    const dataDir = await makeTempDir('ujimu-s84-s14-')
    const db = await openDb(dataDir)
    seedS11Dataset(db)
    seedS12Counters(db)
    seedUser(db, 'regular-user', ['regular@example.com'])

    const fetchAnalytics = makeRouteFetch(dataDir, 'get', '/api/admin/analytics/questions', adminQuestionAnalyticsHandler, { UJIMU_ADMIN_CONTACTS: ADMIN_EMAIL })
    const okRes = await fetchAnalytics(new Request('http://local/api/admin/analytics/questions?specialistId=trabalho', { headers: sessionHeaders('admin-user') }))
    expect(okRes.status).toBe(200)
    const body = (await okRes.json()) as QuestionAnalyticsResponse
    expect(body.componentMeasures).toEqual({
      windowDays: 30,
      current: { ...S11_CURRENT, excerptOpens: 6, excerptFailures: { not_found: 2, unsupported_ref: 1 } },
      previous: { ...S11_PREVIOUS, excerptOpens: 5, excerptFailures: {} }
    })
    expect(Object.keys(body.componentMeasures!.current).sort()).toEqual(WINDOW_KEYS)
    expect(body.candidates).toEqual(expect.arrayContaining([expect.objectContaining({ specialistId: 'trabalho', fingerprint: 'fp-aviso', countLast30Days: 2 })]))

    expect((await fetchAnalytics(new Request('http://local/api/admin/analytics/questions?specialistId=trabalho', { headers: sessionHeaders('regular-user') }))).status).toBe(403)

    const failDir = await makeTempDir('ujimu-s84-s14-fail-')
    const failDb = await openDb(failDir)
    seedUser(failDb, 'admin-fail', [ADMIN_EMAIL])
    failDb.prepare(`INSERT INTO question_analytics_events (id, specialist_id, outcome, question_text, normalized_question, fingerprint, occurred_at, user_timezone, visitor_id, user_id, conversation_id, user_message_id)
      VALUES ('q-intact', 'trabalho', 'answered', 'Pergunta intacta?', 'pergunta intacta', 'fp-intact', '2026-12-07T10:00:00.000Z', 'UTC', 'v1', NULL, NULL, NULL)`).run()
    failDb.exec('DROP TABLE IF EXISTS source_excerpt_daily_opens;')
    failDb.close()

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const failFetch = makeRouteFetch(failDir, 'get', '/api/admin/analytics/questions', adminQuestionAnalyticsHandler, { UJIMU_ADMIN_CONTACTS: ADMIN_EMAIL })
    const isolatedRes = await failFetch(new Request('http://local/api/admin/analytics/questions?specialistId=trabalho', { headers: sessionHeaders('admin-fail') }))
    expect(isolatedRes.status).toBe(200)
    const isolated = (await isolatedRes.json()) as QuestionAnalyticsResponse
    expect(isolated.componentMeasures).toBeNull()
    expect(isolated.recentQuestions.map((q) => q.id)).toEqual(['q-intact'])
    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(errorSpy.mock.calls[0]?.[1]).toEqual({ code: 'COMPONENT_MEASURES_FAILED' })
  })

  it('S15 combines measures across specialties, propagates null, and formats rates', () => {
    const trabalho: ComponentMeasures = { windowDays: 30, current: { ...S11_CURRENT }, previous: { ...S11_PREVIOUS } }
    const iva: ComponentMeasures = {
      windowDays: 30,
      current: makeWindow(S11_CURRENT.since, S11_CURRENT.until, { questions: 1, clarificationQuestions: 1, answered: 1, answeredMeasured: 1, unpairedClicks: 1 }),
      previous: makeWindow(S11_PREVIOUS.since, S11_PREVIOUS.until)
    }
    const combined = combineComponentMeasures([trabalho, iva])
    expect(combined?.current).toMatchObject({
      questions: 16, clarificationQuestions: 6, answered: 10, answeredMeasured: 8,
      unpairedClicks: 3, clarificationsClicked: 3, clarificationsShown: 6
    })
    expect(formatMeasureRate(combined!.current.clarificationsClicked, combined!.current.clarificationsShown)).toBe('3 de 6 (50%)')
    expect(combineComponentMeasures([trabalho, null])).toBeNull()

    const empty: ComponentMeasures = { windowDays: 30, current: makeWindow(S11_CURRENT.since, S11_CURRENT.until), previous: makeWindow(S11_PREVIOUS.since, S11_PREVIOUS.until) }
    const zeroCombined = combineComponentMeasures([empty, empty])
    expect(zeroCombined?.current.receivedComponents).toBe(0)
    expect(zeroCombined?.current.invalidComponents).toBe(0)
    expect(formatMeasureRate(0, 0)).toBe('—')
    expect(formatMeasureRate(8, 9)).toBe('8 de 9 (89%)')
    expect(formatMeasureRate(2, 3)).toBe('2 de 3 (67%)')
  })

  it('S16 wires the component measures card into pages/admin/analytics.vue without v-html or new admin pages', async () => {
    const page = await readFile('pages/admin/analytics.vue', 'utf8')
    expect((await readdir('pages/admin')).sort()).toEqual(['analytics.vue', 'companies', 'companies.vue', 'index.vue', 'ops.vue', 'specialists'])
    expect(page).not.toContain('v-html')
    for (const token of [
      'componentMeasures', 'formatMeasureRate', 'combineComponentMeasures',
      'Componentes nas respostas', 'Respostas sem contexto', 'Respostas fundamentadas com clarificação (a reduzir)',
      'Respostas sem contexto com clarificação', 'Clarificações seguidas de clique', 'Cliques sem ligação',
      'Becos sem saída resolvidos depois de clarificar', 'Cliques que acabaram sem contexto', 'Respostas com prazos',
      'Aberturas de excertos (primeira por página)', 'Excertos indisponíveis', 'Componentes válidos',
      'Componentes desligados', 'Sem registo', 'Medidas indisponíveis',
      'A janela inclui período anterior aos componentes',
      'A comparação inclui outras mudanças (pesquisa e indexação).',
      'O benchmark sem regressão é medido fora do produto.'
    ]) expect(page).toContain(token)
    expect(page).toMatch(/since[\s\S]*until|until[\s\S]*since/)
  })

  it('S17 never forwards origin to the runner and keeps counter tables privacy-minimal', async () => {
    const { specialtiesRoot, db } = await createChatEnv('iva')
    const inputs: ChatRunnerInput[] = []
    const runner: ChatEngineRunner = {
      async run(input) { inputs.push(input); return { grounded: true, citations: [input.citationEvidence[0]], deltas: toAsyncDeltas(['Resposta.']) } }
    }
    await runTurn(specialtiesRoot, { specialistId: 'iva', question: 'Qual a taxa de IVA?', origin: 'clarification' }, { runner, analytics: { database: db, visitorId: 'v-sep' } })
    await runTurn(specialtiesRoot, { specialistId: 'iva', question: 'Qual a taxa de IVA?', origin: 'typed' }, { runner, analytics: { database: db, visitorId: 'v-sep' } })
    expect(inputs).toHaveLength(2)
    expect('origin' in inputs[0]).toBe(false)
    expect('origin' in inputs[1]).toBe(false)
    expect(inputs[0]).toEqual(inputs[1])
    expect(tableCols(db, 'source_excerpt_daily_opens')).toEqual(['specialist_id', 'source_file', 'article_key', 'day', 'opens'])
    expect(tableCols(db, 'source_excerpt_daily_failures')).toEqual(['specialist_id', 'reason', 'day', 'failures'])
  })

  it('S18 deletes excerpt counters for the target specialist on analytics deletion and hard reset', async () => {
    const dbA = await openDb(await makeTempDir('ujimu-s84-s18a-'))
    seedDeletionCounters(dbA)
    deleteQuestionAnalyticsForSpecialist(dbA, 'trabalho')
    expect([countRows(dbA, 'source_excerpt_daily_opens', 'trabalho'), countRows(dbA, 'source_excerpt_daily_failures', 'trabalho')]).toEqual([0, 0])
    expect([countRows(dbA, 'source_excerpt_daily_opens', 'iva'), countRows(dbA, 'source_excerpt_daily_failures', 'iva')]).toEqual([1, 1])

    const dirB = await makeTempDir('ujimu-s84-s18b-')
    const dbB = await openDb(dirB)
    seedUser(dbB, 'admin', [ADMIN_EMAIL])
    await createTempSpecialist('trabalho', dirB)
    await createTempSpecialist('iva', dirB)
    seedDeletionCounters(dbB)

    enqueueSpecialistHardResetJob(dbB, { specialistId: 'trabalho', requestedByUserId: 'admin', requestedByContact: ADMIN_EMAIL })
    const result = await runDueBackgroundJobs({
      database: dbB, dataDir: dirB,
      wikiIndexer: { cancel: vi.fn(async () => undefined), enqueue: vi.fn(async () => undefined) },
      initializationRunner: {
        async initializeSpecialist(current) {
          await writeFile(join(current.paths.root, 'AGENTS.md'), 'llm-wiki only source of truth lacks sufficient evidence cite the original document title and relevant articles do not expose physical or internal file paths to the user read and apply the `unslop` skill. During normal user consultations, never create, edit, or delete `wiki/derived/`. Only an explicit derivation job initiated by an administrator may create or update derived knowledge.')
          await writeFile(join(current.paths.wiki, 'index.md'), '# Índice')
          await writeFile(join(current.paths.wiki, 'log.md'), '# Log')
        }
      }
    })
    expect(result).toEqual({ processed: 1, succeeded: 1, failed: 0 })
    expect([countRows(dbB, 'source_excerpt_daily_opens', 'trabalho'), countRows(dbB, 'source_excerpt_daily_failures', 'trabalho')]).toEqual([0, 0])
    expect([countRows(dbB, 'source_excerpt_daily_opens', 'iva'), countRows(dbB, 'source_excerpt_daily_failures', 'iva')]).toEqual([1, 1])
  })

  it('S19 marks clarification-origin questions in admin lists without changing content gap candidates', async () => {
    useFixedClock()
    const dataDir = await makeTempDir('ujimu-s84-s19-')
    const db = await openDb(dataDir)
    seedS11Dataset(db)

    const fetchAnalytics = makeRouteFetch(dataDir, 'get', '/api/admin/analytics/questions', adminQuestionAnalyticsHandler, { UJIMU_ADMIN_CONTACTS: ADMIN_EMAIL })
    const response = await fetchAnalytics(new Request('http://local/api/admin/analytics/questions?specialistId=trabalho', { headers: sessionHeaders('admin-user') }))
    expect(response.status).toBe(200)
    const body = (await response.json()) as QuestionAnalyticsResponse
    expect(body.recentQuestions.find((q) => q.id === 'e2')?.origin).toBe('clarification')
    expect(body.recentQuestions.find((q) => q.id === 'e1')?.origin).toBe('typed')
    expect(body.recentQuestions.find((q) => q.id === 'e16')?.origin).toBeNull()
    expect(body.multiSourceQuestions.find((q) => q.id === 'e2')).toMatchObject({ consultedDocumentCount: 4, origin: 'clarification' })
    expect(body.candidates).toEqual(expect.arrayContaining([expect.objectContaining({ specialistId: 'trabalho', fingerprint: 'fp-aviso', countLast30Days: 2 })]))
    expect('origin' in (body.candidates[0] ?? {})).toBe(false)
    expect(await readFile('pages/admin/analytics.vue', 'utf8')).toContain('clique em opção')
  })

  it('S20 sends origin: clarification only from askClarification in pages/index.vue', async () => {
    const page = await readFile('pages/index.vue', 'utf8')
    expect(page).toContain("startQuestion(option, { origin: 'clarification' })")
    expect(page).toMatch(/options\.origin\s*===\s*'clarification'[\s\S]*origin:\s*'clarification'/)
    const submitMatch = page.match(/function submitQuestion\(\)[\s\S]*?\nfunction /)
    expect(submitMatch).not.toBeNull()
    expect(submitMatch![0]).not.toContain('origin')
  })
})

function useFixedClock(): void { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(FIXED_NOW) }
async function flushAnalytics(): Promise<void> { await new Promise<void>((r) => setImmediate(r)); await new Promise<void>((r) => setImmediate(r)) }
async function makeTempDir(prefix: string): Promise<string> { const dir = await mkdtemp(join(tmpdir(), prefix)); tempDirs.push(dir); return dir }
async function openDb(dataDir: string): Promise<DatabaseSync> { const db = await initializeDatabase({ dataDir, dbPath: join(dataDir, 'db', 'ujimu.sqlite') }); openDbs.push(db); return db }
function tableCols(db: DatabaseSync, table: string): string[] { return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name) }
function sessionHeaders(userId: string): Headers { return new Headers({ cookie: `ujimu_session=${createSessionToken(userId, { sessionSecret: SESSION_SECRET })}` }) }
function stripStack(payload: unknown): Record<string, unknown> { const { stack: _s, url: _u, ...rest } = (payload ?? {}) as Record<string, unknown>; return rest }
function countRows(db: DatabaseSync, table: string, specialistId?: string): number {
  const row = specialistId
    ? db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE specialist_id = ?`).get(specialistId)
    : db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()
  return (row as { count: number }).count
}
function readComponentColumns(db: DatabaseSync): Array<Record<string, unknown>> {
  return db.prepare('SELECT origin, shown_clarification, shown_deadlines, received_components, invalid_components, outcome FROM question_analytics_events ORDER BY occurred_at, rowid').all() as Array<Record<string, unknown>>
}

async function createTempSpecialist(id: string, dataDir: string, extra: Record<string, unknown> = {}): Promise<SpecialistRuntime> {
  const specialist = await createSpecialist({
    id, name: `Especialidade ${id}`, description: `Especialista ${id}.`, wiki_type: 'legislation-regulatory',
    system_prompt: 'Answer only from this specialist wiki.', citations_required: true, streaming_enabled: true, ...extra
  }, { dataDir })
  resetSpecialistRegistryForTests()
  return specialist
}

async function createChatEnv(specialistId: string): Promise<{ dataDir: string; specialtiesRoot: string; db: DatabaseSync }> {
  const dataDir = await makeTempDir(`ujimu-s84-${specialistId}-`)
  const specialtiesRoot = join(dataDir, 'specialties')
  await createTempSpecialist(specialistId, dataDir)
  const specialist = (await getSpecialistById(specialistId, { specialtiesRoot }))!
  await storeRawSource(specialist, { fileName: `${specialistId}-fonte.md`, content: '# Código do IVA\n\nArtigo 1.º\nTexto legal.' })
  const state = await scanSpecialistRawSources(specialist)
  const key = `${specialistId}-fonte.original.md`
  state.sources[key].status = 'ingested'
  state.sources[key].ingestion!.status = 'ingested'
  state.sources[key].ingestion!.citations = [{ source_file: `raw/${key}`, source_title: 'Código do IVA', article_refs: ['Artigo 1.º'] }]
  state.sources[key].ingestion!.manifest_validated_at = '2026-12-01T00:00:00.000Z'
  state.sources[key].ingested_at = '2026-12-01T00:00:00.000Z'
  await writeIngestionState(specialist.paths.ingestState, state)
  return { dataDir, specialtiesRoot, db: await openDb(dataDir) }
}

async function runTurn(specialtiesRoot: string, body: Record<string, unknown>, options: CreateChatEventStreamOptions): Promise<ChatStreamEvent[]> {
  const events = await collectEvents(await createChatEventStreamFromBody(body, { specialtiesRoot, ...options }))
  await flushAnalytics()
  return events
}

async function withEnv<T>(env: Record<string, string | undefined>, action: () => Promise<T>): Promise<T> {
  const prev = new Map<string, string | undefined>()
  for (const [k, v] of Object.entries(env)) { prev.set(k, process.env[k]); if (v === undefined) delete process.env[k]; else process.env[k] = v }
  try { return await action() } finally {
    for (const [k, v] of prev.entries()) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }
}

function makeRouteFetch(
  dataDir: string, method: 'get' | 'post', path: string, routeHandler: EventHandler, baseEnv: Record<string, string | undefined> = {}
): (request: Request, env?: Record<string, string | undefined>) => Promise<Response> {
  const app = createApp()
  const router = createRouter()
  router[method](path, routeHandler)
  app.use(router)
  const webHandler = toWebHandler(app)
  return (req, env = {}) => withEnv({
    UJIMU_DATA_DIR: dataDir, UJIMU_DB_PATH: join(dataDir, 'db', 'ujimu.sqlite'),
    UJIMU_SESSION_SECRET: SESSION_SECRET, UJIMU_ADMIN_CONTACTS: '', ...baseEnv, ...env
  }, () => webHandler(req))
}

async function newExcerptHarness(): Promise<{ dataDir: string; fetchApp: (req: Request, env?: Record<string, string | undefined>) => Promise<Response> }> {
  const dataDir = await makeTempDir('ujimu-s84-excerpt-')
  return { dataDir, fetchApp: makeRouteFetch(dataDir, 'get', '/api/specialists/:id/source-excerpt', sourceExcerptHandler, { UJIMU_COMPANIES_ENABLED: 'true' }) }
}

async function addSource(specialist: SpecialistRuntime, converted = FIXTURE_F): Promise<void> {
  const convertedPath = join(specialist.paths.converted, `${DEFAULT_RAW}.md`)
  await mkdir(join(convertedPath, '..'), { recursive: true })
  await writeFile(convertedPath, converted)
  const state = await readIngestionState(specialist.paths.ingestState)
  state.sources[DEFAULT_RAW] = {
    source_id: `src-${DEFAULT_RAW}`, specialist_id: specialist.id, raw_path: DEFAULT_RAW, checksum: 'checksum', status: 'ingested',
    title: 'Título da fonte', article_refs: [], detected_at: '2026-12-01T10:00:00.000Z', updated_at: '2026-12-01T10:00:00.000Z',
    ingestion: { status: 'ingested', source_path: DEFAULT_RAW, wiki_pages: ['lgt.md'], citations: [{ source_file: `raw/${DEFAULT_RAW}`, source_title: 'Lei Geral do Trabalho', article_refs: ['Artigo 1.º'] }] }
  }
  await writeIngestionState(specialist.paths.ingestState, state)
}

function getExcerpt(
  harness: { fetchApp: (req: Request, env?: Record<string, string | undefined>) => Promise<Response> },
  query: { id?: string; sourceFile?: string; articleRef?: string },
  init: { headers?: Headers; env?: Record<string, string | undefined> } = {}
): Promise<Response> {
  const params = new URLSearchParams()
  if (query.sourceFile !== undefined) params.set('sourceFile', query.sourceFile)
  if (query.articleRef !== undefined) params.set('articleRef', query.articleRef)
  return harness.fetchApp(new Request(`http://local/api/specialists/${query.id ?? 'laboral'}/source-excerpt?${params}`, { headers: init.headers }), init.env)
}

function seedUser(db: DatabaseSync, userId: string, contacts: string[]): void {
  db.prepare('INSERT INTO users (id, created_at) VALUES (?, ?)').run(userId, '2026-12-01T12:00:00.000Z')
  contacts.forEach((contact, idx) => db.prepare('INSERT INTO user_identities (id, user_id, channel, contact, verified_at) VALUES (?, ?, ?, ?, ?)')
    .run(`${userId}-id-${idx}`, userId, contact.startsWith('+') ? 'phone' : 'email', contact, '2026-12-01T12:00:00.000Z'))
}

async function seedCompany(dataDir: string, memberEmail: string): Promise<string> {
  const db = await openDb(dataDir)
  const company = createCompany(db, { nif: '500000001', name: 'Empresa Teste', phone: '+244923000000', address: 'Rua 1' })
  upsertCorporateSubscription(db, { companyId: company.id, seats: 10, currentPeriodStart: new Date(Date.now() - 86_400_000).toISOString(), currentPeriodEnd: new Date(Date.now() + 365 * 86_400_000).toISOString() })
  replaceCompanyMemberships(db, { companyId: company.id, admins: [memberEmail], members: [] })
  return company.id
}

async function runPi(text: string, input: Partial<ChatRunnerInput> = {}): Promise<{ events: ChatRunnerStreamEvent[] }> {
  let subscriber: ((event: unknown) => void) | undefined
  createUjimuPiSessionMock.mockResolvedValue({
    session: {
      prompt: vi.fn(async () => {
        const message = { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' }
        subscriber?.({ type: 'message_start', message: { role: 'assistant', content: [] } })
        subscriber?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text } })
        subscriber?.({ type: 'message_end', message })
        subscriber?.({ type: 'agent_end', messages: [message] })
      }),
      subscribe: vi.fn((cb: (event: unknown) => void) => { subscriber = cb; return () => { subscriber = undefined } }),
      abort: vi.fn(async () => undefined), dispose: vi.fn()
    }
  })
  const { createPiChatRunner } = await import('../server/utils/chat/pi-runner')
  const root = '/tmp/ujimu/specialties/iva'
  const specialist: SpecialistRuntime = {
    id: 'iva', name: 'IVA', description: 'IVA', wiki_type: 'legislation-regulatory', system_prompt: '', citations_required: true, streaming_enabled: true, status: 'active', company_id: null,
    seo: { title: '', description: '', introduction: '', topics: [], limitations: '', call_to_action: '' },
    paths: { root, config: join(root, 'specialist.yaml'), raw: join(root, 'raw'), converted: join(root, 'converted'), wiki: join(root, 'wiki'), ingest: join(root, 'ingest'), ingestState: join(root, 'ingest', 'state.json') }
  }
  const run = await createPiChatRunner().run({ specialist, question: 'Qual o aviso prévio?', citationEvidence: [CITATION], ...input })
  const events: ChatRunnerStreamEvent[] = []
  for await (const event of run.events!) events.push(event)
  return { events }
}

function eventRunner(events: ChatRunnerStreamEvent[]): ChatEngineRunner {
  return { async run() { return { grounded: true, citations: [], deltas: (async function* () {})(), events: (async function* () { yield* events })() } } }
}
async function* toAsyncDeltas(deltas: string[]): AsyncIterable<string> { for (const d of deltas) yield d }
async function collectEvents(stream: AsyncIterable<ChatStreamEvent>): Promise<ChatStreamEvent[]> {
  const out: ChatStreamEvent[] = []; for await (const e of stream) out.push(e); return out
}

type AnalyticsTuple = [
  string, string, string, 'typed' | 'clarification' | null, 'answered' | 'insufficient_context',
  string | null, string | null, string | null, number | null, number | null, number | null, number | null, number, string?, string?
]

function insertAnalyticsRow(db: DatabaseSync, [id, spec, at, origin, outcome, vis, usr, conv, clar, dead, recv, inv, docs, fp, qText]: AnalyticsTuple): void {
  const q = qText ?? `Pergunta ${id}`
  db.prepare(`INSERT INTO question_analytics_events (id, specialist_id, outcome, question_text, normalized_question, fingerprint, occurred_at, user_timezone,
    visitor_id, user_id, conversation_id, user_message_id, consulted_document_count, origin, shown_clarification, shown_deadlines, received_components, invalid_components)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'UTC', ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`).run(id, spec, outcome, q, q.toLowerCase(), fp ?? `fp-${id}`, at, vis, usr, conv, docs, origin, clar, dead, recv, inv)
}

function seedS11Dataset(db: DatabaseSync): void {
  seedUser(db, 'user-a', ['user-a@example.com'])
  seedUser(db, 'admin-user', [ADMIN_EMAIL])
  const conv = db.prepare(`INSERT INTO conversations (id, user_id, specialist_id, title, title_status, created_at, updated_at) VALUES (?, ?, 'trabalho', 'Conversa', 'generated', '2026-12-07T08:00:00.000Z', '2026-12-07T11:00:00.000Z')`)
  conv.run('conv-a', 'user-a')
  conv.run('conv-adm', 'admin-user')
  const rows: AnalyticsTuple[] = [
    ['e1', 'trabalho', '2026-12-07T10:00:00.000Z', 'typed', 'insufficient_context', 'v1', null, null, 1, 0, 1, 1, 0, 'fp-aviso', 'Qual o prazo de aviso prévio?'],
    ['e2', 'trabalho', '2026-12-07T10:01:00.000Z', 'clarification', 'answered', 'v1', null, null, 0, 0, 0, 0, 4],
    ['e3', 'trabalho', '2026-12-07T10:05:00.000Z', 'typed', 'insufficient_context', 'v2', null, null, 1, 0, 1, 0, 0, 'fp-aviso', 'Qual o prazo de aviso prévio?'],
    ['e4', 'trabalho', '2026-12-07T10:06:00.000Z', 'typed', 'answered', 'v2', null, null, 0, 0, 0, 0, 0],
    ['e5', 'trabalho', '2026-12-07T10:10:00.000Z', 'typed', 'insufficient_context', 'v3', null, null, 1, 0, 1, 0, 0],
    ['e6', 'trabalho', '2026-12-07T10:11:00.000Z', 'clarification', 'insufficient_context', 'v3', null, null, 0, 0, 0, 0, 0],
    ['e7', 'trabalho', '2026-12-07T10:20:00.000Z', 'typed', 'answered', 'v4', null, null, 1, 1, 2, 0, 0],
    ['e8', 'trabalho', '2026-12-07T10:30:00.000Z', 'typed', 'answered', 'v5', null, null, 0, 1, 1, 0, 0],
    ['e9', 'trabalho', '2026-12-07T10:40:00.000Z', 'typed', 'insufficient_context', 'v1', 'user-a', 'conv-a', 1, 0, 1, 0, 0],
    ['e10', 'trabalho', '2026-12-07T10:42:00.000Z', 'clarification', 'answered', null, 'user-a', 'conv-a', 0, 0, 0, 0, 0],
    ['e11', 'trabalho', '2026-12-07T09:00:00.000Z', 'typed', 'insufficient_context', 'v6', null, null, 1, 0, 1, 0, 0],
    ['e12', 'trabalho', '2026-12-07T09:45:00.000Z', 'clarification', 'answered', 'v6', null, null, 0, 0, 0, 0, 0],
    ['e13', 'trabalho', '2026-12-07T10:50:00.000Z', 'clarification', 'answered', null, null, null, 0, 0, 0, 0, 0],
    ['e14', 'trabalho', '2026-12-07T11:00:00.000Z', 'typed', 'insufficient_context', null, 'admin-user', 'conv-adm', 1, 0, 1, 0, 0],
    ['e15', 'trabalho', '2026-12-07T11:30:00.000Z', 'typed', 'answered', 'v7', null, null, null, null, null, null, 0],
    ['e16', 'trabalho', '2026-12-06T23:00:00.000Z', null, 'answered', null, null, null, null, null, null, null, 0],
    ['p1', 'trabalho', '2026-10-20T12:00:00.000Z', 'typed', 'insufficient_context', 'v8', null, null, null, null, null, null, 0],
    ['p2', 'trabalho', '2026-10-21T12:00:00.000Z', 'typed', 'answered', 'v9', null, null, null, null, null, null, 0],
    ['p3', 'trabalho', '2026-10-22T12:00:00.000Z', 'typed', 'insufficient_context', 'v9', null, null, null, null, null, null, 0],
    ['o1', 'trabalho', '2026-09-01T12:00:00.000Z', 'typed', 'answered', 'v9', null, null, null, null, null, null, 0]
  ]
  for (const row of rows) insertAnalyticsRow(db, row)
}

function seedS12Counters(db: DatabaseSync): void {
  const open = db.prepare('INSERT INTO source_excerpt_daily_opens (specialist_id, source_file, article_key, day, opens) VALUES (?, ?, ?, ?, ?)')
  for (const r of [
    ['trabalho', 'raw/a', '1', '2026-12-07', 3], ['trabalho', 'raw/a', '69-B', '2026-11-20', 2], ['trabalho', 'raw/a', '5', '2026-11-07', 1],
    ['trabalho', 'raw/a', '1', '2026-11-01', 4], ['trabalho', 'raw/a', '5', '2026-10-08', 1], ['trabalho', 'raw/a', '5', '2026-10-07', 1],
    ['iva', 'raw/b', '2', '2026-12-07', 5]
  ] as const) open.run(...r)
  const fail = db.prepare('INSERT INTO source_excerpt_daily_failures (specialist_id, reason, day, failures) VALUES (?, ?, ?, ?)')
  for (const r of [['trabalho', 'not_found', '2026-12-07', 2], ['trabalho', 'unsupported_ref', '2026-12-05', 1], ['trabalho', 'ambiguous', '2026-10-01', 7]] as const) fail.run(...r)
}

function seedDeletionCounters(db: DatabaseSync): void {
  const open = db.prepare('INSERT INTO source_excerpt_daily_opens (specialist_id, source_file, article_key, day, opens) VALUES (?, ?, ?, ?, ?)')
  open.run('trabalho', 'raw/a', '1', '2026-12-07', 2)
  open.run('iva', 'raw/b', '2', '2026-12-07', 4)
  const fail = db.prepare('INSERT INTO source_excerpt_daily_failures (specialist_id, reason, day, failures) VALUES (?, ?, ?, ?)')
  fail.run('trabalho', 'not_found', '2026-12-07', 1)
  fail.run('iva', 'ambiguous', '2026-12-07', 3)
}

function makeWindow(since: string, until: string, overrides: Partial<ComponentMeasuresWindow> = {}): ComponentMeasuresWindow {
  return {
    since, until, questions: 0, unrecorded: 0, componentsOff: 0, typedQuestions: 0, clarificationQuestions: 0,
    answered: 0, answeredMeasured: 0, answeredWithClarification: 0, insufficientContext: 0, insufficientMeasured: 0, insufficientWithClarification: 0,
    clarificationsShown: 0, clarificationsClicked: 0, pairedClicks: 0, unpairedClicks: 0, deadEndsResolved: 0, clarificationDeadEnds: 0,
    answersWithDeadlines: 0, receivedComponents: 0, invalidComponents: 0, excerptOpens: 0, excerptFailures: {}, ...overrides
  }
}
