import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { createApp, createRouter, toWebHandler } from 'h3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SourceExcerpt, SourceExcerptFailureReason, SourceExcerptResult } from '../server/utils/chat/source-excerpts'
import { initializeDatabase } from '../server/utils/db'
import { createSpecialist } from '../server/utils/specialists/manager'
import { resetSpecialistRegistryForTests } from '../server/utils/specialists/registry'

type SourceExcerptHandler = typeof import('../server/api/specialists/[id]/source-excerpt.get').default

const FIXED_NOW = new Date('2026-12-07T12:00:00.000Z')
const FIXED_DAY = '2026-12-07'
const UNIFORM_404 = 'Source excerpt not found'
const REQUEST_URL =
  'http://local/api/specialists/laboral/source-excerpt?sourceFile=raw%2Flgt.original.md&articleRef=Artigo%2069.%C2%BA-B'
const SAMPLE_EXCERPT: SourceExcerpt = {
  sourceFile: 'raw/lgt.original.md',
  sourceTitle: 'LGT',
  article: '69-B',
  articleRef: 'Artigo 69.º-B',
  text: 'Texto.',
  truncated: false
}

// Exhaustive over the slice 83 union: adding or renaming a reason fails typecheck.
const EXPECTED_FAILURE_CATEGORY: Record<SourceExcerptFailureReason, string> = {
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
const ALL_FAILURE_REASONS = Object.keys(EXPECTED_FAILURE_CATEGORY) as SourceExcerptFailureReason[]

const readSourceExcerptMock = vi.fn<(...args: unknown[]) => Promise<SourceExcerptResult>>()
let cachedHandler: SourceExcerptHandler | undefined
const tempDirs: string[] = []

async function loadHandler(): Promise<SourceExcerptHandler> {
  if (!cachedHandler) {
    vi.doMock('../server/utils/chat/source-excerpts', () => ({ readSourceExcerpt: readSourceExcerptMock }))
    cachedHandler = (await import('../server/api/specialists/[id]/source-excerpt.get')).default
  }
  return cachedHandler
}

async function withEnv<T>(env: Record<string, string | undefined>, action: () => Promise<T>): Promise<T> {
  const previous = Object.entries(env).map(([k]) => [k, process.env[k]] as const)
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    return await action()
  } finally {
    for (const [k, v] of previous) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

async function withDatabase<T>(dataDir: string, action: (db: DatabaseSync) => T): Promise<T> {
  const database = await initializeDatabase({ dataDir, dbPath: join(dataDir, 'db', 'ujimu.sqlite') })
  try {
    return action(database)
  } finally {
    database.close()
  }
}

interface CapturedError {
  statusCode: number | undefined
  statusMessage: string | undefined
  message: string
  data: unknown
}

async function newHarness() {
  resetSpecialistRegistryForTests()
  const dataDir = await mkdtemp(join(tmpdir(), 'ujimu-s84-excerpt-map-'))
  tempDirs.push(dataDir)
  await createSpecialist(
    {
      id: 'laboral', name: 'Legislação de Teste', description: 'Especialista de teste.',
      wiki_type: 'legislation-regulatory', system_prompt: 'Answer only from this specialist wiki.',
      citations_required: true, streaming_enabled: true
    },
    { dataDir }
  )
  resetSpecialistRegistryForTests()

  const errors: CapturedError[] = []
  const app = createApp({
    onError: ({ statusCode, statusMessage, message, data }) => {
      errors.push({ statusCode, statusMessage, message, data })
    }
  })
  const router = createRouter()
  router.get('/api/specialists/:id/source-excerpt', await loadHandler())
  app.use(router)
  const webHandler = toWebHandler(app)

  return {
    dataDir,
    errors,
    fetchExcerpt: () =>
      withEnv(
        {
          UJIMU_DATA_DIR: dataDir,
          UJIMU_DB_PATH: join(dataDir, 'db', 'ujimu.sqlite'),
          UJIMU_SESSION_SECRET: 's84-excerpt-mapping-test-secret',
          UJIMU_ADMIN_CONTACTS: '',
          UJIMU_COMPANIES_ENABLED: 'true'
        },
        () => webHandler(new Request(REQUEST_URL))
      )
  }
}

async function expectUniform404(response: Response, errors: CapturedError[], hiddenReason?: string): Promise<void> {
  expect(response.status).toBe(404)
  const raw = await response.text()
  const { stack: _stack, url: _url, ...body } = JSON.parse(raw) as Record<string, unknown>
  expect(body).toEqual({ statusCode: 404, statusMessage: UNIFORM_404 })
  if (hiddenReason) expect(raw).not.toContain(hiddenReason)
  expect(errors.at(-1)).toEqual({ statusCode: 404, statusMessage: UNIFORM_404, message: UNIFORM_404, data: undefined })
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(FIXED_NOW)
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  readSourceExcerptMock.mockReset()
  await Promise.all(tempDirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

describe('Slice 84 · S9a source excerpt counter mapping', () => {
  it('records one canonical daily open and preserves the exact slice 83 200 response', async () => {
    const harness = await newHarness()
    readSourceExcerptMock.mockResolvedValueOnce({ ok: true, key: '69-B', sourceFile: 'raw/lgt.original.md', excerpt: SAMPLE_EXCERPT })

    const response = await harness.fetchExcerpt()
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(await response.json()).toEqual({ excerpt: SAMPLE_EXCERPT })

    await withDatabase(harness.dataDir, (database) => {
      expect(database.prepare('SELECT specialist_id, source_file, article_key, day, opens FROM source_excerpt_daily_opens').all()).toEqual([
        { specialist_id: 'laboral', source_file: 'raw/lgt.original.md', article_key: '69-B', day: FIXED_DAY, opens: 1 }
      ])
      expect(database.prepare('SELECT * FROM source_excerpt_daily_failures').all()).toEqual([])
    })
  })

  it('maps all ten failure reasons to daily failure categories and preserves the uniform 404', async () => {
    const harness = await newHarness()
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)

    expect(ALL_FAILURE_REASONS).toHaveLength(10)
    for (const reason of ALL_FAILURE_REASONS) {
      readSourceExcerptMock.mockResolvedValueOnce({ ok: false, reason })
      await expectUniform404(await harness.fetchExcerpt(), harness.errors, reason)
    }

    await withDatabase(harness.dataDir, (database) => {
      const rows = database
        .prepare('SELECT reason, failures FROM source_excerpt_daily_failures WHERE specialist_id = ? AND day = ?')
        .all('laboral', FIXED_DAY) as Array<{ reason: string; failures: number }>
      expect(Object.fromEntries(rows.map((row) => [row.reason, row.failures]))).toEqual({
        unsupported_ref: 1,
        not_found: 1,
        ambiguous: 1,
        structure_unknown: 1,
        source_unavailable: 6
      })
      expect(database.prepare('SELECT * FROM source_excerpt_daily_opens').all()).toEqual([])
    })
  })

  it('isolates counter write failures (P1 / N3) while preserving 200 and 404 responses', async () => {
    const harness = await newHarness()
    await withDatabase(harness.dataDir, (database) => {
      database.exec('DROP TABLE IF EXISTS source_excerpt_daily_opens; DROP TABLE IF EXISTS source_excerpt_daily_failures;')
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    readSourceExcerptMock.mockResolvedValueOnce({ ok: true, key: '69-B', sourceFile: 'raw/lgt.original.md', excerpt: SAMPLE_EXCERPT })
    const openResponse = await harness.fetchExcerpt()
    expect(openResponse.status).toBe(200)
    expect(openResponse.headers.get('cache-control')).toBe('private, no-store')
    expect(await openResponse.json()).toEqual({ excerpt: SAMPLE_EXCERPT })
    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(errorSpy).toHaveBeenCalledWith('[ujimu] source excerpt counter failed', { code: 'SOURCE_EXCERPT_COUNTER_WRITE_FAILED' })

    errorSpy.mockClear()
    readSourceExcerptMock.mockResolvedValueOnce({ ok: false, reason: 'not_found' })
    await expectUniform404(await harness.fetchExcerpt(), harness.errors, 'not_found')
    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(errorSpy).toHaveBeenCalledWith('[ujimu] source excerpt counter failed', { code: 'SOURCE_EXCERPT_COUNTER_WRITE_FAILED' })
  })

  it('does not count thrown readSourceExcerpt errors and preserves SOURCE_EXCERPT_READ_FAILED (N2)', async () => {
    const harness = await newHarness()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    readSourceExcerptMock.mockRejectedValueOnce(new Error('unexpected io failure'))

    await expectUniform404(await harness.fetchExcerpt(), harness.errors)
    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(errorSpy).toHaveBeenCalledWith('[ujimu] source excerpt unavailable', { code: 'SOURCE_EXCERPT_READ_FAILED' })
    await withDatabase(harness.dataDir, (database) => {
      expect(database.prepare('SELECT * FROM source_excerpt_daily_opens').all()).toEqual([])
      expect(database.prepare('SELECT * FROM source_excerpt_daily_failures').all()).toEqual([])
    })
  })
})
