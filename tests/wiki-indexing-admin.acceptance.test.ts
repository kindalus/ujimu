import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createApp, createRouter, toWebHandler } from 'h3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import adminCompanyDetailHandler from '../server/api/admin/companies/[id].get'
import adminSpecialistDeleteHandler from '../server/api/admin/specialists/[id].delete'
import adminSourcesReloadHandler from '../server/api/admin/specialists/[id]/sources/reload.post'
import adminWikiIndexRunHandler from '../server/api/admin/specialists/[id]/wiki-index/run.post'
import adminSpecialistPatchHandler from '../server/api/admin/specialists/[id].patch'
import adminSpecialistsListHandler from '../server/api/admin/specialists/index.get'
import adminSpecialistsCreateHandler from '../server/api/admin/specialists/index.post'
import { createSessionToken } from '../server/utils/auth/session'
import { createCompany, replaceCompanyMemberships, upsertCorporateSubscription } from '../server/utils/companies/repository'
import { getWikiIndexer, shutdownWikiIndexer } from '../server/utils/ingestion/wiki-index'
import { enqueueSpecialistHardResetJob, runDueBackgroundJobs } from '../server/utils/jobs/background'
import {
  createDataDir,
  createFakeIndexerBundle,
  enabledIndexEnv,
  fileExists,
  openDatabase,
  pidAlive,
  readStateFile,
  sampleState,
  seedSpecialist,
  setEnv,
  stateFile,
  SYNTHETIC_PAGES,
  waitFor,
  writeStateFile,
  writeWikiIndex,
  writeWikiPages,
  indexPath,
  type FakeIndexerBundle
} from './wiki-indexing-fixtures'

const SECRET = 'admin-test-secret'
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0

let restoreEnv: (() => void) | undefined
let dataDir: string
let bundle: FakeIndexerBundle
let fetchAdmin: (request: Request) => Promise<Response>

beforeEach(async () => {
  dataDir = await createDataDir('ujimu-wiki-index-admin-')
  bundle = await createFakeIndexerBundle()
  restoreEnv = setEnv({
    ...enabledIndexEnv(bundle, dataDir),
    UJIMU_SESSION_SECRET: SECRET,
    UJIMU_ADMIN_CONTACTS: 'admin@example.com',
    UJIMU_COMPANIES_ENABLED: 'true',
    UJIMU_PI_INGESTION_ENABLED: undefined
  })
  const database = await openDatabase(dataDir)
  seedUser(database, 'admin-user', 'admin@example.com')
  seedUser(database, 'plain-user', 'plain@example.com')
  database.close()

  const app = createApp()
  const router = createRouter()
  router.get('/api/admin/specialists', adminSpecialistsListHandler)
  router.post('/api/admin/specialists', adminSpecialistsCreateHandler)
  router.patch('/api/admin/specialists/:id', adminSpecialistPatchHandler)
  router.get('/api/admin/companies/:id', adminCompanyDetailHandler)
  router.post('/api/admin/specialists/:id/sources/reload', adminSourcesReloadHandler)
  router.delete('/api/admin/specialists/:id', adminSpecialistDeleteHandler)
  router.post('/api/admin/specialists/:id/wiki-index/run', adminWikiIndexRunHandler)
  app.use(router)
  fetchAdmin = toWebHandler(app)
})

afterEach(async () => {
  await shutdownWikiIndexer()
  restoreEnv?.()
})

function seedUser(database: DatabaseSync, userId: string, contact: string): void {
  database.prepare('INSERT INTO users (id, created_at) VALUES (?, ?)').run(userId, '2026-12-08T00:00:00.000Z')
  database.prepare('INSERT INTO user_identities (id, user_id, channel, contact, verified_at) VALUES (?, ?, ?, ?, ?)')
    .run(`${userId}-identity`, userId, 'email', contact, '2026-12-08T00:00:00.000Z')
}

function cookie(userId: string): Headers {
  return new Headers({ cookie: `ujimu_session=${createSessionToken(userId, { sessionSecret: SECRET })}` })
}

function post(path: string, userId: string | undefined, extra: Record<string, string> = {}): Request {
  const headers = userId ? cookie(userId) : new Headers()
  headers.set('origin', 'http://local')
  headers.set('host', 'local')
  for (const [key, value] of Object.entries(extra)) headers.set(key, value)
  return new Request(`http://local${path}`, { method: 'POST', headers })
}

interface ListedSpecialist { id: string; wiki_index?: Record<string, any> }

async function listSpecialists(): Promise<ListedSpecialist[]> {
  const response = await fetchAdmin(new Request('http://local/api/admin/specialists', { headers: cookie('admin-user') }))
  expect(response.status).toBe(200)
  return (await response.json() as { specialists: ListedSpecialist[] }).specialists
}

async function wikiIndexOf(id: string): Promise<Record<string, any> | undefined> {
  return (await listSpecialists()).find((specialist) => specialist.id === id)?.wiki_index
}

const rootOf = (id: string) => join(dataDir, 'specialties', id)

async function seedSyncedIndex(id = 'iva') {
  const specialist = await seedSpecialist(dataDir, id, 'active')
  await writeWikiPages(specialist.paths.root, SYNTHETIC_PAGES)
  await writeWikiIndex(specialist.paths.root, SYNTHETIC_PAGES)
  return specialist
}

async function auditActions(): Promise<string[]> {
  const database = await openDatabase(dataDir)
  const rows = database.prepare('SELECT action FROM admin_audit_events ORDER BY occurred_at, id').all() as Array<{ action: string }>
  database.close()
  return rows.map((row) => row.action)
}

describe('S13: wiki_index in the admin payload', () => {
  it('shows the last failure, a hint and an out-of-date index in the list and in sources/reload', async () => {
    const specialist = await seedSyncedIndex()
    await writeFile(join(specialist.paths.wiki, 'articles', 'art-1.md'), '# Artigo sintetico 1\n\nEditado.\n')
    await writeStateFile(specialist.paths.root, sampleState({
      status: 'failed', trigger: 'derivation', exit_code: 2, error_code: 'WIKI_INDEX_MODEL_MISSING'
    }))
    const expected = {
      status: 'failed',
      last: expect.objectContaining({ error_code: 'WIKI_INDEX_MODEL_MISSING', trigger: 'derivation' }),
      in_sync: false,
      hint: 'Modelo em falta no volume de dados.'
    }

    expect(await wikiIndexOf('iva')).toEqual(expected)

    const reload = await fetchAdmin(post('/api/admin/specialists/iva/sources/reload', 'admin-user'))
    expect(reload.status).toBe(200)
    expect((await reload.json() as { wiki_index?: unknown }).wiki_index).toEqual(expected)
  })

  it('reports in_sync true for a valid index and false after a page is edited', async () => {
    const specialist = await seedSyncedIndex()
    expect((await wikiIndexOf('iva'))?.in_sync).toBe(true)
    await writeFile(join(specialist.paths.wiki, 'topics', 'tema.md'), '# Tema sintetico\n\nOutra coisa.\n')
    expect((await wikiIndexOf('iva'))?.in_sync).toBe(false)
  })

  it('does not read the vectors: invalid vectors in sections still count as in sync', async () => {
    const specialist = await seedSpecialist(dataDir, 'iva', 'active')
    await writeWikiPages(specialist.paths.root, SYNTHETIC_PAGES)
    await writeWikiIndex(specialist.paths.root, SYNTHETIC_PAGES, { badVectors: true })
    expect((await wikiIndexOf('iva'))?.in_sync).toBe(true)
  })

  it('answers 200 with in_sync false for an index with other settings', async () => {
    const specialist = await seedSpecialist(dataDir, 'iva', 'active')
    await writeWikiPages(specialist.paths.root, SYNTHETIC_PAGES)
    await writeWikiIndex(specialist.paths.root, SYNTHETIC_PAGES, { meta: { chunker_version: '2' } })
    expect((await wikiIndexOf('iva'))?.in_sync).toBe(false)
  })

  it('answers 200 with in_sync false for an index with empty meta (first build in progress)', async () => {
    const specialist = await seedSpecialist(dataDir, 'iva', 'active')
    await writeWikiPages(specialist.paths.root, SYNTHETIC_PAGES)
    await writeWikiIndex(specialist.paths.root, SYNTHETIC_PAGES, { emptyMeta: true })
    expect((await wikiIndexOf('iva'))?.in_sync).toBe(false)
  })

  it('answers 200 with in_sync false while another connection holds an exclusive lock', async () => {
    const specialist = await seedSyncedIndex()
    const writer = new DatabaseSync(indexPath(specialist.paths.root))
    writer.exec('BEGIN EXCLUSIVE')
    try {
      expect((await wikiIndexOf('iva'))?.in_sync).toBe(false)
    } finally {
      writer.exec('ROLLBACK')
      writer.close()
    }
  })

  it.skipIf(isRoot)('answers 200 with in_sync false for an unreadable index file', async () => {
    const specialist = await seedSyncedIndex()
    await chmod(indexPath(specialist.paths.root), 0o000)
    try {
      expect((await wikiIndexOf('iva'))?.in_sync).toBe(false)
    } finally {
      await chmod(indexPath(specialist.paths.root), 0o600)
    }
  })

  it('answers 200 with in_sync false for a file that is not a database', async () => {
    const specialist = await seedSpecialist(dataDir, 'iva', 'active')
    await mkdir(join(specialist.paths.root, 'db'), { recursive: true })
    await writeFile(indexPath(specialist.paths.root), 'this is not sqlite '.repeat(200))
    expect((await wikiIndexOf('iva'))?.in_sync).toBe(false)
  })

  it('reports in_sync null without an index and none without a state file or with a malformed one', async () => {
    await seedSpecialist(dataDir, 'iva', 'active')
    expect(await wikiIndexOf('iva')).toEqual({ status: 'none', in_sync: null })
    await writeStateFile(rootOf('iva'), '{ not json')
    expect(await wikiIndexOf('iva')).toEqual({ status: 'none', in_sync: null })
  })

  it('reports the last successful result', async () => {
    await seedSyncedIndex()
    await writeStateFile(rootOf('iva'), sampleState())
    expect(await wikiIndexOf('iva')).toEqual({
      status: 'succeeded',
      last: expect.objectContaining({ status: 'succeeded', indexed_pages: 2, total_pages: 2 }),
      in_sync: true
    })
  })

  it('shows disabled without opening the index when the flag is off', async () => {
    const specialist = await seedSpecialist(dataDir, 'iva', 'active')
    await mkdir(join(specialist.paths.root, 'db'), { recursive: true })
    await writeFile(indexPath(specialist.paths.root), 'garbage')
    restoreEnv?.()
    restoreEnv = setEnv({ ...enabledIndexEnv(bundle, dataDir), UJIMU_WIKI_INDEX_ENABLED: undefined, UJIMU_SESSION_SECRET: SECRET, UJIMU_ADMIN_CONTACTS: 'admin@example.com' })
    expect(await wikiIndexOf('iva')).toEqual({ status: 'disabled', in_sync: null })
    if (!isRoot) {
      await chmod(indexPath(specialist.paths.root), 0o000)
      try {
        expect(await wikiIndexOf('iva')).toEqual({ status: 'disabled', in_sync: null })
      } finally {
        await chmod(indexPath(specialist.paths.root), 0o600)
      }
    }
  })

  it('maps every error code to its hint', async () => {
    await seedSpecialist(dataDir, 'iva', 'active')
    const hints: Record<string, string> = {
      WIKI_INDEX_MODEL_MISSING: 'Modelo em falta no volume de dados.',
      WIKI_INDEX_SETTINGS_MISMATCH: 'Índice com definições antigas: use Reindexar wiki.',
      WIKI_INDEX_TIMEOUT: 'Indexação interrompida (tempo ou memória).',
      WIKI_INDEX_KILLED: 'Indexação interrompida (tempo ou memória).',
      WIKI_INDEX_UNAVAILABLE: 'Python ou script de indexação em falta na imagem.',
      WIKI_INDEX_FAILED: 'Consulte os registos do servidor.'
    }
    for (const [code, hint] of Object.entries(hints)) {
      await writeStateFile(rootOf('iva'), sampleState({ status: 'failed', exit_code: 1, error_code: code }))
      expect((await wikiIndexOf('iva'))?.hint).toBe(hint)
    }
  })

  it('shows running and queued from the in-memory queue', async () => {
    await seedSpecialist(dataDir, 'iva', 'active')
    await seedSpecialist(dataDir, 'laboral', 'active')
    await bundle.setMode('sleep', 'iva')
    await getWikiIndexer().enqueue({ specialistId: 'iva', dataDir, trigger: 'manual', full: false })
    await getWikiIndexer().enqueue({ specialistId: 'laboral', dataDir, trigger: 'manual', full: false })
    await waitFor(() => fileExists(join(bundle.dir, 'sleep.iva.pid')))
    expect((await wikiIndexOf('iva'))?.status).toBe('running')
    expect((await wikiIndexOf('laboral'))?.status).toBe('queued')
  })

  it('keeps wiki_index out of the company payload', async () => {
    const database = await openDatabase(dataDir)
    const company = createCompany(database, { nif: '5003332221', name: 'Empresa Admin', phone: '+244923000000', address: 'Rua Principal' })
    upsertCorporateSubscription(database, {
      companyId: company.id, seats: 10, currentPeriodStart: '2026-05-16T12:00:00.000Z', currentPeriodEnd: '2027-12-12T12:00:00.000Z'
    })
    replaceCompanyMemberships(database, { companyId: company.id, admins: ['company-admin@example.com'], members: [] })
    database.close()
    await seedSpecialist(dataDir, 'iva', 'active', company.id)

    const response = await fetchAdmin(new Request(`http://local/api/admin/companies/${company.id}`, { headers: cookie('admin-user') }))
    expect(response.status).toBe(200)
    const body = await response.json() as { specialists: Array<Record<string, unknown>> }
    expect(body.specialists).toHaveLength(1)
    expect(body.specialists[0]).not.toHaveProperty('wiki_index')
  })

  it('renders the card, states, hint and button texts on the specialist page', async () => {
    const page = await readFile('pages/admin/specialists/[id].vue', 'utf8')
    for (const text of [
      'Reindexar wiki', 'Índice actualizado em', 'Na fila…', 'A indexar…', 'A indexação falhou',
      'Ainda sem índice', 'Indexação desactivada neste ambiente', 'Sincronizado com a wiki',
      'Desactualizado: os excertos estão desligados'
    ]) {
      expect(page).toContain(text)
    }
  })
})

describe('S13: wiki_index in the other admin responses', () => {
  function jsonRequest(method: string, path: string, body: unknown): Request {
    const headers = cookie('admin-user')
    headers.set('content-type', 'application/json')
    return new Request(`http://local${path}`, { method, headers, body: JSON.stringify(body) })
  }

  it('carries wiki_index in the PATCH response', async () => {
    await seedSpecialist(dataDir, 'iva', 'active')
    const response = await fetchAdmin(jsonRequest('PATCH', '/api/admin/specialists/iva', { description: 'Descricao nova.' }))
    expect(response.status).toBe(200)
    expect((await response.json() as { specialist: { wiki_index?: unknown } }).specialist.wiki_index).toEqual({ status: 'none', in_sync: null })
  })

  it('carries wiki_index in the creation response', async () => {
    const response = await fetchAdmin(jsonRequest('POST', '/api/admin/specialists', {
      id: 'nova', name: 'Especialidade nova', description: 'Especialista nova.', wiki_type: 'legislation-regulatory',
      citations_required: true, streaming_enabled: true
    }))
    expect(response.status).toBe(202)
    expect((await response.json() as { specialist: { wiki_index?: unknown } }).specialist.wiki_index).toEqual({ status: 'none', in_sync: null })
  })
})

describe('S14: manual reindex', () => {
  it('accepts an admin on the same origin and runs a full rebuild with one audit event', async () => {
    await seedSpecialist(dataDir, 'iva', 'active')
    const response = await fetchAdmin(post('/api/admin/specialists/iva/wiki-index/run', 'admin-user'))
    expect(response.status).toBe(202)
    const body = await response.json() as { status: string; wiki_index?: { status: string } }
    expect(['queued', 'running']).toContain(body.status)
    expect(['queued', 'running']).toContain(body.wiki_index?.status)

    await getWikiIndexer().drain()
    const runs = await bundle.runs()
    expect(runs).toHaveLength(1)
    expect(runs[0]).toContain('--all')
    expect((await auditActions()).filter((action) => action === 'wiki_index_requested')).toHaveLength(1)
  })

  it('returns 401 without a session and 403 for a user without the admin role, with no audit', async () => {
    await seedSpecialist(dataDir, 'iva', 'active')
    expect((await fetchAdmin(post('/api/admin/specialists/iva/wiki-index/run', undefined))).status).toBe(401)
    expect((await fetchAdmin(post('/api/admin/specialists/iva/wiki-index/run', 'plain-user'))).status).toBe(403)
    expect(await auditActions()).not.toContain('wiki_index_requested')
    expect(await bundle.runs()).toEqual([])
  })

  it('returns 404 for an unknown specialty', async () => {
    const response = await fetchAdmin(post('/api/admin/specialists/xpto/wiki-index/run', 'admin-user'))
    expect(response.status).toBe(404)
    expect(await auditActions()).not.toContain('wiki_index_requested')
  })

  it('returns 403 CROSS_ORIGIN_REJECTED for a foreign Origin', async () => {
    await seedSpecialist(dataDir, 'iva', 'active')
    const response = await fetchAdmin(post('/api/admin/specialists/iva/wiki-index/run', 'admin-user', { origin: 'https://evil.example' }))
    expect(response.status).toBe(403)
    expect(JSON.stringify(await response.json())).toContain('CROSS_ORIGIN_REJECTED')
    expect(await bundle.runs()).toEqual([])
    expect(await auditActions()).not.toContain('wiki_index_requested')
  })

  it('returns 409 WIKI_INDEX_DISABLED when the flag is off', async () => {
    await seedSpecialist(dataDir, 'iva', 'active')
    restoreEnv?.()
    restoreEnv = setEnv({ ...enabledIndexEnv(bundle, dataDir), UJIMU_WIKI_INDEX_ENABLED: undefined, UJIMU_SESSION_SECRET: SECRET, UJIMU_ADMIN_CONTACTS: 'admin@example.com' })
    const response = await fetchAdmin(post('/api/admin/specialists/iva/wiki-index/run', 'admin-user'))
    expect(response.status).toBe(409)
    const text = JSON.stringify(await response.json())
    expect(text).toContain('WIKI_INDEX_DISABLED')
    expect(text).toContain('A indexação da wiki não está activa neste ambiente.')
    expect(await auditActions()).not.toContain('wiki_index_requested')
  })

  it('returns 409 WIKI_INDEX_RUNNING while that specialty runs, but not while another one runs', async () => {
    await seedSpecialist(dataDir, 'iva', 'active')
    await seedSpecialist(dataDir, 'laboral', 'active')
    await bundle.setMode('sleep')
    await getWikiIndexer().enqueue({ specialistId: 'iva', dataDir, trigger: 'manual', full: false })
    await waitFor(() => fileExists(join(bundle.dir, 'sleep.iva.pid')))

    const running = await fetchAdmin(post('/api/admin/specialists/iva/wiki-index/run', 'admin-user'))
    expect(running.status).toBe(409)
    const text = JSON.stringify(await running.json())
    expect(text).toContain('WIKI_INDEX_RUNNING')
    expect(text).toContain('Já existe uma indexação em curso para esta especialidade.')
    expect(await auditActions()).not.toContain('wiki_index_requested')

    const other = await fetchAdmin(post('/api/admin/specialists/laboral/wiki-index/run', 'admin-user'))
    expect(other.status).toBe(202)
  })

  for (const status of ['initializing', 'failed'] as const) {
    it(`returns 409 SPECIALIST_NOT_READY while the specialty is ${status}`, async () => {
      await seedSpecialist(dataDir, 'iva', status)
      const response = await fetchAdmin(post('/api/admin/specialists/iva/wiki-index/run', 'admin-user'))
      expect(response.status).toBe(409)
      const text = JSON.stringify(await response.json())
      expect(text).toContain('SPECIALIST_NOT_READY')
      expect(text).toContain('Aguarde pela conclusão da inicialização.')
      expect(await auditActions()).not.toContain('wiki_index_requested')
    })
  }

  it('promotes a pending incremental entry of the same specialty to a full rebuild', async () => {
    await seedSpecialist(dataDir, 'iva', 'active')
    await seedSpecialist(dataDir, 'laboral', 'active')
    await bundle.setMode('slow', 'laboral')
    await getWikiIndexer().enqueue({ specialistId: 'laboral', dataDir, trigger: 'ingestion', full: false })
    await getWikiIndexer().enqueue({ specialistId: 'iva', dataDir, trigger: 'ingestion', full: false })
    const response = await fetchAdmin(post('/api/admin/specialists/iva/wiki-index/run', 'admin-user'))
    expect(response.status).toBe(202)
    await getWikiIndexer().drain()
    const ivaRuns = (await bundle.runs()).filter((line) => line.includes('specialties/iva'))
    expect(ivaRuns).toHaveLength(1)
    expect(ivaRuns[0]).toContain('--all')
  })
})

describe('S10: deleting and resetting cancel the indexing', () => {
  it('deletes a specialty while it indexes: kills the group, stores nothing, and the next specialty runs', async () => {
    await seedSpecialist(dataDir, 'iva', 'active')
    await seedSpecialist(dataDir, 'laboral', 'active')
    await bundle.setMode('sleep', 'iva')
    await getWikiIndexer().enqueue({ specialistId: 'iva', dataDir, trigger: 'manual', full: false })
    await getWikiIndexer().enqueue({ specialistId: 'laboral', dataDir, trigger: 'manual', full: false })
    await waitFor(() => fileExists(join(bundle.dir, 'sleep.iva.pid')))
    const pids = await bundle.pids('iva')

    const real = getWikiIndexer()
    const original = real.cancel.bind(real)
    const seen: boolean[] = []
    vi.spyOn(real, 'cancel').mockImplementation(async (id) => {
      seen.push(await fileExists(rootOf(id)))
      await original(id)
    })

    const headers = cookie('admin-user')
    headers.set('content-type', 'application/json')
    const response = await fetchAdmin(new Request('http://local/api/admin/specialists/iva', {
      method: 'DELETE', headers, body: JSON.stringify({ confirmationId: 'iva' })
    }))
    expect(response.status).toBe(200)
    // One cancellation before the directory goes to the trash and one after.
    expect(seen).toEqual([true, false])

    expect(pidAlive(pids.sh)).toBe(false)
    await waitFor(() => !pidAlive(pids.sleep), 1_000)
    await getWikiIndexer().drain()
    expect(await readStateFile(rootOf('laboral'))).toMatchObject({ status: 'succeeded' })
    const stray = (await readdir(dataDir, { recursive: true })).filter((path) => path.endsWith('wiki-index.json') && !path.includes('laboral'))
    expect(stray).toEqual([])
  })

  it('cancels before and after wiping the workspace on a hard reset and leaves no process or state', async () => {
    const specialist = await seedSpecialist(dataDir, 'iva', 'active')
    await writeFile(join(specialist.paths.wiki, 'old.md'), 'ANTIGA')
    await bundle.setMode('sleep', 'iva')
    const real = getWikiIndexer()
    await real.enqueue({ specialistId: 'iva', dataDir, trigger: 'manual', full: false })
    await waitFor(() => fileExists(join(bundle.dir, 'sleep.iva.pid')))
    const pids = await bundle.pids('iva')

    const database = await openDatabase(dataDir)
    enqueueSpecialistHardResetJob(database, { specialistId: 'iva', requestedByUserId: 'admin-user', requestedByContact: 'admin@example.com' })
    const cancels: Array<{ id: string; oldPageStillThere: boolean }> = []
    const wikiIndexer = {
      enqueue: (request: Parameters<typeof real.enqueue>[0]) => real.enqueue(request),
      async cancel(id: string) {
        cancels.push({ id, oldPageStillThere: await fileExists(join(specialist.paths.wiki, 'old.md')) })
        await real.cancel(id)
        // A request that slips in between the two cancellations must not survive the second one.
        if (cancels.length === 1) await real.enqueue({ specialistId: 'iva', dataDir, trigger: 'manual', full: false })
      }
    }

    const result = await runDueBackgroundJobs({
      database,
      dataDir,
      wikiIndexer,
      initializationRunner: {
        async initializeSpecialist(current) {
          await writeFile(join(current.paths.root, 'AGENTS.md'), 'llm-wiki only source of truth lacks sufficient evidence cite the original document title and relevant articles do not expose physical or internal file paths to the user read and apply the `unslop` skill. During normal user consultations, never create, edit, or delete `wiki/derived/`. Only an explicit derivation job initiated by an administrator may create or update derived knowledge.')
          await writeFile(join(current.paths.wiki, 'index.md'), '# Indice\n')
          await writeFile(join(current.paths.wiki, 'log.md'), '# Log\n')
        }
      }
    })

    expect(result).toEqual({ processed: 1, succeeded: 1, failed: 0 })
    expect(cancels).toEqual([
      { id: 'iva', oldPageStillThere: true },
      { id: 'iva', oldPageStillThere: false }
    ])
    await real.drain()
    expect((await bundle.events()).filter((line) => line === 'start iva').length).toBeLessThanOrEqual(2)
    const latest = await bundle.pids('iva')
    for (const pid of [pids.sh, latest.sh]) expect(pidAlive(pid)).toBe(false)
    await waitFor(() => !pidAlive(latest.sleep), 1_000)
    expect(pidAlive(pids.sh)).toBe(false)
    await waitFor(() => !pidAlive(pids.sleep), 1_000)
    expect(await fileExists(stateFile(specialist.paths.root))).toBe(false)
    database.close()
  })
})
