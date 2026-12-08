import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { recordQuestionAnalyticsEvent } from '../server/utils/analytics/questions'
import { decideQuestionDerivation } from '../server/utils/analytics/derivation'
import {
  enqueueDerivedAnswerVerification,
  type AnswerVerificationExecutionResult
} from '../server/utils/analytics/answer-verification'
import { initializeDatabase } from '../server/utils/db'
import { reconcileWikiIndexes, scheduleWikiIndexStartup, shutdownWikiIndexer, getWikiIndexer } from '../server/utils/ingestion/wiki-index'
import type { WikiIndexRequest } from '../server/utils/ingestion/wiki-index'
import {
  enqueueSpecialistHardResetJob,
  enqueueSpecialistIngestionJob,
  enqueueSpecialistInitializationJob,
  runDueBackgroundJobs,
  scheduleDueBackgroundJobs
} from '../server/utils/jobs/background'
import {
  createDataDir,
  createFakeIndexerBundle,
  enabledIndexEnv,
  openDatabase,
  readOperationalEvents,
  seedSpecialist,
  setEnv,
  readStateFile,
  waitFor,
  writeStateFile,
  sampleState
} from './wiki-indexing-fixtures'

const AGENTS_POLICY = 'llm-wiki only source of truth lacks sufficient evidence cite the original document title and relevant articles do not expose physical or internal file paths to the user read and apply the `unslop` skill. During normal user consultations, never create, edit, or delete `wiki/derived/`. Only an explicit derivation job initiated by an administrator may create or update derived knowledge.'

let restoreEnv: (() => void) | undefined

beforeEach(() => {
  restoreEnv = setEnv({ UJIMU_WIKI_INDEX_ENABLED: undefined })
})

afterEach(async () => {
  await shutdownWikiIndexer()
  restoreEnv?.()
})

function neverResolvingIndexer() {
  const enqueue = vi.fn((_request: WikiIndexRequest) => new Promise<never>(() => undefined))
  return { enqueue, cancel: vi.fn(async (_id: string) => undefined) }
}

function jobStatus(database: DatabaseSync): string {
  return (database.prepare('SELECT status FROM background_jobs ORDER BY created_at DESC LIMIT 1').get() as { status: string }).status
}

async function ingestionFixture() {
  const dataDir = await createDataDir()
  const database = await openDatabase(dataDir)
  const specialist = await seedSpecialist(dataDir, 'iva', 'awaiting_sources')
  await writeFile(join(specialist.paths.raw, 'codigo.md'), '# Codigo sintetico\n\nArtigo 1.')
  enqueueSpecialistIngestionJob(database, { specialistId: 'iva' })
  return { dataDir, database, specialist }
}

describe('S1 and S2: ingestion queues a reindex without delaying the cycle', () => {
  it('S1 enqueues an ingestion reindex after the job succeeded, without awaiting it', async () => {
    const { dataDir, database } = await ingestionFixture()
    const seenJobStatus: string[] = []
    const indexer = neverResolvingIndexer()
    indexer.enqueue.mockImplementation((_request: WikiIndexRequest) => {
      seenJobStatus.push(jobStatus(database))
      return new Promise<never>(() => undefined)
    })

    const result = await runDueBackgroundJobs({
      database,
      dataDir,
      piIngestionEnabled: true,
      wikiIndexer: indexer,
      runner: {
        async ingestSource(specialist) {
          await mkdir(join(specialist.paths.wiki, 'articles'), { recursive: true })
          await writeFile(join(specialist.paths.wiki, 'articles', 'art-1.md'), '# Artigo 1\n')
          await writeFile(join(specialist.paths.wiki, 'index.md'), '# Indice\n')
        }
      }
    })

    expect(result).toEqual({ processed: 1, succeeded: 1, failed: 0 })
    expect(indexer.enqueue).toHaveBeenCalledTimes(1)
    expect(indexer.enqueue.mock.calls[0]![0]).toMatchObject({ specialistId: 'iva', dataDir, trigger: 'ingestion', full: false })
    expect(seenJobStatus).toEqual(['succeeded'])
    database.close()
  })

  it('S2 enqueues a reindex also when the ingestion job failed', async () => {
    const { dataDir, database } = await ingestionFixture()
    const indexer = neverResolvingIndexer()

    const result = await runDueBackgroundJobs({
      database,
      dataDir,
      piIngestionEnabled: true,
      wikiIndexer: indexer,
      runner: {
        async ingestSource() {
          throw new Error('This test expects batch ingestion.')
        },
        async ingestSources(specialist, sources) {
          const source = sources[0]!
          return {
            version: 2,
            specialist_id: specialist.id,
            processed: [],
            failed: [{
              raw_path: source.raw_path,
              stage: 'conversion' as const,
              converted_path: source.conversion?.markdown_path ?? 'converted/codigo.md',
              conversion_status: 'failed' as const,
              error_code: 'MARKDOWN_PASSTHROUGH_UNAVAILABLE',
              error_message: 'The source could not be converted.'
            }]
          }
        }
      }
    })

    expect(result).toEqual({ processed: 1, succeeded: 0, failed: 1 })
    expect(database.prepare('SELECT status, last_error_code FROM background_jobs').get())
      .toMatchObject({ status: 'failed', last_error_code: 'INGESTION_ALL_SOURCES_FAILED' })
    expect(indexer.enqueue).toHaveBeenCalledTimes(1)
    expect(indexer.enqueue.mock.calls[0]![0]).toMatchObject({ specialistId: 'iva', dataDir, trigger: 'ingestion', full: false })
    database.close()
  })
})

describe('S3: derivation jobs queue a reindex', () => {
  async function derivationFixture() {
    const dataDir = await createDataDir()
    const database = await initializeDatabase({ dbPath: join(dataDir, 'ujimu.sqlite') })
    database.prepare('INSERT INTO users (id, created_at) VALUES (?, ?)').run('admin', '2026-12-08T00:00:00.000Z')
    const event = recordQuestionAnalyticsEvent(database, {
      specialistId: 'iva',
      outcome: 'answered',
      question: 'Qual e o prazo sintetico?',
      consultedDocumentCount: 4
    })!
    decideQuestionDerivation(database, {
      eventId: event.id,
      decision: 'derived',
      adminUserId: 'admin',
      adminContact: 'admin@example.com'
    })
    return { dataDir, database }
  }

  it('enqueues derivation after a successful derivation job', async () => {
    const { dataDir, database } = await derivationFixture()
    const indexer = neverResolvingIndexer()
    const result = await runDueBackgroundJobs({ database, dataDir, wikiIndexer: indexer, derivationRunner: { async run() {} } })
    expect(result).toEqual({ processed: 1, succeeded: 1, failed: 0 })
    expect(indexer.enqueue).toHaveBeenCalledTimes(1)
    expect(indexer.enqueue.mock.calls[0]![0]).toMatchObject({ specialistId: 'iva', dataDir, trigger: 'derivation', full: false })
    database.close()
  })

  it('enqueues derivation after a failed derivation job', async () => {
    const { dataDir, database } = await derivationFixture()
    const indexer = neverResolvingIndexer()
    const result = await runDueBackgroundJobs({
      database,
      dataDir,
      wikiIndexer: indexer,
      derivationRunner: {
        async run() {
          throw Object.assign(new Error('invalid output'), { code: 'DERIVATION_OUTPUT_INVALID' })
        }
      }
    })
    expect(result).toEqual({ processed: 1, succeeded: 0, failed: 1 })
    expect(database.prepare('SELECT status, last_error_code FROM background_jobs').get())
      .toMatchObject({ status: 'failed', last_error_code: 'DERIVATION_OUTPUT_INVALID' })
    expect(indexer.enqueue).toHaveBeenCalledTimes(1)
    expect(indexer.enqueue.mock.calls[0]![0]).toMatchObject({ trigger: 'derivation', full: false })
    database.close()
  })
})

describe('S4: repair trigger and negatives', () => {
  async function verificationFixture() {
    const dataDir = await createDataDir()
    const root = join(dataDir, 'iva-root')
    await mkdir(join(root, 'wiki', 'derived'), { recursive: true })
    await mkdir(join(root, 'wiki', 'articles'), { recursive: true })
    await mkdir(join(root, 'converted'), { recursive: true })
    await writeFile(join(root, 'AGENTS.md'), '# Specialist\n')
    await writeFile(join(root, 'wiki', 'derived', 'resposta.md'), '# Resposta derivada\n')
    await writeFile(join(root, 'wiki', 'articles', 'artigo-1.md'), '# Artigo 1\n')
    const database = await initializeDatabase({ dbPath: join(root, 'ujimu.sqlite') })
    database.prepare('INSERT INTO users (id, created_at) VALUES (?, ?)').run('admin', '2026-12-08T00:00:00.000Z')
    const event = recordQuestionAnalyticsEvent(database, {
      specialistId: 'iva', outcome: 'answered', question: 'Pergunta sintetica', consultedDocumentCount: 1
    })!
    await enqueueDerivedAnswerVerification(database, {
      sourceEventId: event.id,
      specialistRoot: root,
      originalAnswer: 'Resposta derivada.',
      originalCitations: [],
      conversationContext: [],
      consultedDocuments: ['wiki/derived/resposta.md']
    })
    return { dataDir, database }
  }

  const baseline = { answer: 'Controlo.', citations: [], consultedDocuments: [] as string[] }

  it('enqueues derived_repair only for an accepted repair', async () => {
    const { dataDir, database } = await verificationFixture()
    const indexer = neverResolvingIndexer()
    await runDueBackgroundJobs({
      database,
      dataDir,
      wikiIndexer: indexer,
      answerVerificationRunner: {
        async run(): Promise<AnswerVerificationExecutionResult> {
          return {
            baseline,
            judgement: { level: 'NAO_ALINHADO', reason: 'Contradicao.', confidence: 'high' },
            attribution: { negativeDerivedPaths: ['wiki/derived/resposta.md'], reason: 'A derived prejudicou.' },
            repair: { status: 'accepted', revisions: [{ path: 'wiki/derived/resposta.md', revisionSha256: 'sha256:repaired' }] }
          }
        }
      }
    })
    expect(indexer.enqueue).toHaveBeenCalledTimes(1)
    expect(indexer.enqueue.mock.calls[0]![0]).toMatchObject({ specialistId: 'iva', dataDir, trigger: 'derived_repair', full: false })
    database.close()
  })

  it('does not enqueue for a FIEL verification without repair', async () => {
    const { dataDir, database } = await verificationFixture()
    const indexer = neverResolvingIndexer()
    const result = await runDueBackgroundJobs({
      database,
      dataDir,
      wikiIndexer: indexer,
      answerVerificationRunner: {
        async run(): Promise<AnswerVerificationExecutionResult> {
          return { baseline, judgement: { level: 'FIEL', reason: 'Mesma resposta.', confidence: 'high' } }
        }
      }
    })
    expect(result).toMatchObject({ processed: 1, succeeded: 1 })
    expect(indexer.enqueue).not.toHaveBeenCalled()
    database.close()
  })

  it('does not enqueue when the repair needs an administrator source', async () => {
    const { dataDir, database } = await verificationFixture()
    const indexer = neverResolvingIndexer()
    await runDueBackgroundJobs({
      database,
      dataDir,
      wikiIndexer: indexer,
      answerVerificationRunner: {
        async run(): Promise<AnswerVerificationExecutionResult> {
          return {
            baseline,
            judgement: { level: 'POUCO_ALINHADO', reason: 'Falta evidencia.', confidence: 'high' },
            attribution: { negativeDerivedPaths: ['wiki/derived/resposta.md'], reason: 'A derived excede a fonte.' },
            repair: { status: 'needs_admin_source', reason: 'Falta o diploma.' }
          }
        }
      }
    })
    expect(indexer.enqueue).not.toHaveBeenCalled()
    database.close()
  })

  it('does not enqueue for an attempt that was put back in the queue', async () => {
    const { dataDir, database } = await verificationFixture()
    const indexer = neverResolvingIndexer()
    await runDueBackgroundJobs({
      database,
      dataDir,
      wikiIndexer: indexer,
      answerVerificationRunner: { async run() { throw new Error('transient failure') } }
    })
    expect(database.prepare('SELECT status FROM background_jobs').get()).toEqual({ status: 'queued' })
    expect(indexer.enqueue).not.toHaveBeenCalled()
    database.close()
  })

  it('does not enqueue for initialization or hard reset jobs', async () => {
    const dataDir = await createDataDir()
    const database = await openDatabase(dataDir)
    database.prepare('INSERT INTO users (id, created_at) VALUES (?, ?)').run('admin', '2026-12-08T00:00:00.000Z')
    await seedSpecialist(dataDir, 'iva', 'initializing')
    enqueueSpecialistInitializationJob(database, { specialistId: 'iva' })
    const initializationRunner = {
      async initializeSpecialist(specialist: { paths: { root: string; wiki: string } }) {
        await writeFile(join(specialist.paths.root, 'AGENTS.md'), AGENTS_POLICY)
        await writeFile(join(specialist.paths.wiki, 'index.md'), '# Indice\n')
        await writeFile(join(specialist.paths.wiki, 'log.md'), '# Log\n')
      }
    }
    const indexer = neverResolvingIndexer()
    const first = await runDueBackgroundJobs({ database, dataDir, wikiIndexer: indexer, initializationRunner })
    expect(first).toEqual({ processed: 1, succeeded: 1, failed: 0 })

    enqueueSpecialistHardResetJob(database, { specialistId: 'iva', requestedByUserId: 'admin', requestedByContact: 'admin@example.com' })
    const second = await runDueBackgroundJobs({ database, dataDir, wikiIndexer: indexer, initializationRunner })
    expect(second).toEqual({ processed: 1, succeeded: 1, failed: 0 })
    expect(indexer.enqueue).not.toHaveBeenCalled()
    database.close()
  })
})

describe('S5: an indexing failure never touches the job', () => {
  async function twoSpecialists() {
    const dataDir = await createDataDir()
    const database = await openDatabase(dataDir)
    await seedSpecialist(dataDir, 'iva', 'awaiting_sources')
    await seedSpecialist(dataDir, 'laboral', 'awaiting_sources')
    enqueueSpecialistIngestionJob(database, { specialistId: 'iva' })
    enqueueSpecialistIngestionJob(database, { specialistId: 'laboral' })
    return { dataDir, database }
  }

  for (const [label, failing] of [
    ['throws synchronously', () => { throw new Error('boom') }],
    ['returns a rejected promise', () => Promise.reject(new Error('boom'))]
  ] as const) {
    it(`keeps the job succeeded and runs the next one when enqueue ${label}`, async () => {
      const { dataDir, database } = await twoSpecialists()
      const unhandled: unknown[] = []
      const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
      process.on('unhandledRejection', onUnhandled)
      try {
        const result = await runDueBackgroundJobs({ database, dataDir, wikiIndexer: { enqueue: vi.fn(failing) } })
        expect(result).toEqual({ processed: 2, succeeded: 2, failed: 0 })
        expect(database.prepare('SELECT specialist_id, status FROM background_jobs ORDER BY specialist_id').all()).toEqual([
          { specialist_id: 'iva', status: 'succeeded' },
          { specialist_id: 'laboral', status: 'succeeded' }
        ])
        const logged = await waitFor(
          async () => (await readOperationalEvents(dataDir)).some((event) => event.event === 'wiki_index_enqueue_failed'),
          1_000
        ).catch(() => false)
        expect(logged).toBe(true)
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(unhandled).toEqual([])
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }
      database.close()
    })
  }
})

describe('S12: startup pass', () => {
  async function fiveSpecialists() {
    const dataDir = await createDataDir()
    await seedSpecialist(dataDir, 'iva', 'active')
    await seedSpecialist(dataDir, 'laboral', 'awaiting_sources')
    await seedSpecialist(dataDir, 'cativo', 'ingesting')
    await seedSpecialist(dataDir, 'nova', 'initializing')
    await seedSpecialist(dataDir, 'velha', 'failed')
    return dataDir
  }

  function recordingIndexer(onDrain?: (requests: WikiIndexRequest[]) => Promise<void>) {
    const requests: WikiIndexRequest[] = []
    const drainedAt: number[] = []
    return {
      requests,
      drainedAt,
      enqueue: vi.fn(async (request: WikiIndexRequest) => {
        requests.push(request)
        return { status: 'queued' as const }
      }),
      drain: vi.fn(async () => {
        drainedAt.push(requests.length)
        await onDrain?.(requests)
      })
    }
  }

  it('enqueues a startup entry for every eligible specialist and skips initializing and failed ones', async () => {
    const dataDir = await fiveSpecialists()
    const indexer = recordingIndexer()
    await reconcileWikiIndexes({ dataDir, indexer })
    expect(indexer.requests.map((request) => request.specialistId).sort()).toEqual(['cativo', 'iva', 'laboral'])
    for (const request of indexer.requests) {
      expect(request).toMatchObject({ dataDir, trigger: 'startup', full: false })
    }
  })

  it('comes back once with full when the index has other settings', async () => {
    const dataDir = await fiveSpecialists()
    // The state only exists once the queue drained: a reconciler that reads it before draining misses it.
    const indexer = recordingIndexer(async (requests) => {
      if (requests.some((request) => request.specialistId === 'iva' && !request.full)) {
        await writeStateFile(join(dataDir, 'specialties', 'iva'), sampleState({
          status: 'failed', trigger: 'startup', exit_code: 2, error_code: 'WIKI_INDEX_SETTINGS_MISMATCH'
        }))
      }
    })
    await reconcileWikiIndexes({ dataDir, indexer })
    const forIva = indexer.requests.filter((request) => request.specialistId === 'iva')
    expect(forIva).toHaveLength(2)
    expect(forIva[1]).toMatchObject({ trigger: 'startup', full: true })
    // The first drain happened after the three startup entries and before the full one.
    expect(indexer.drainedAt[0]).toBe(3)
    expect(indexer.requests.indexOf(forIva[1]!)).toBeGreaterThanOrEqual(3)
    expect(indexer.requests.filter((request) => request.specialistId !== 'iva').every((request) => !request.full)).toBe(true)
  })

  it('waits for the warm-up before putting anything in the queue', async () => {
    const dataDir = await fiveSpecialists()
    const indexer = recordingIndexer()
    let finishWarmup: () => void = () => undefined
    const waitForWarmup = () => new Promise<void>((resolve) => { finishWarmup = resolve })

    const scheduled = scheduleWikiIndexStartup({ env: {}, waitForWarmup, dataDir, indexer })
    scheduled.catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(indexer.enqueue).not.toHaveBeenCalled()

    finishWarmup()
    await scheduled
    expect(indexer.requests.map((request) => request.specialistId).sort()).toEqual(['cativo', 'iva', 'laboral'])
  })

  it('is inert with the flag off: no warm-up wait and no disk read', async () => {
    const dataDir = await fiveSpecialists()
    const waitForWarmup = vi.fn(async () => undefined)
    await scheduleWikiIndexStartup({ env: {}, waitForWarmup, dataDir })
    expect(waitForWarmup).not.toHaveBeenCalled()
  })

  for (const env of [{ VITEST: 'true' }, { NODE_ENV: 'test' }]) {
    it(`does nothing under ${Object.keys(env)[0]}`, async () => {
      const dataDir = await fiveSpecialists()
      const indexer = recordingIndexer()
      const waitForWarmup = vi.fn(async () => undefined)
      await scheduleWikiIndexStartup({ env, waitForWarmup, dataDir, indexer })
      expect(waitForWarmup).not.toHaveBeenCalled()
      expect(indexer.enqueue).not.toHaveBeenCalled()
    })
  }
})

describe('S23: the production path reaches the real indexer', () => {
  it('runs a scheduled ingestion job and then the reindex with --root of the specialist', async () => {
    const dataDir = await createDataDir()
    const bundle = await createFakeIndexerBundle()
    await bundle.setMode('slow')
    restoreEnv?.()
    restoreEnv = setEnv({ ...enabledIndexEnv(bundle, dataDir), UJIMU_PI_INGESTION_ENABLED: undefined })
    const database = await openDatabase(dataDir)
    await seedSpecialist(dataDir, 'iva', 'awaiting_sources')
    const job = enqueueSpecialistIngestionJob(database, { specialistId: 'iva' })

    scheduleDueBackgroundJobs({ dataDir, env: {} })

    await waitFor(() => (database.prepare('SELECT status FROM background_jobs WHERE id = ?').get(job.id) as { status: string }).status === 'succeeded')
    expect(['queued', 'running']).toContain(getWikiIndexer().status('iva'))
    await getWikiIndexer().drain()
    const runs = await bundle.runs()
    expect(runs).toHaveLength(1)
    expect(runs[0]).toContain(`--root ${join(dataDir, 'specialties', 'iva')}`)
    expect(await readStateFile(join(dataDir, 'specialties', 'iva'))).toMatchObject({ status: 'succeeded', trigger: 'ingestion' })
    database.close()
  })
})
