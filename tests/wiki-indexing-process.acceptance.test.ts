import { EventEmitter } from 'node:events'
import { chmod, copyFile, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createWikiIndexer,
  DEFAULT_WIKI_INDEX_TIMEOUT_MS,
  getWikiIndexer,
  registerWikiIndexerShutdown,
  shutdownWikiIndexer,
  type WikiIndexChild,
  type WikiIndexProc,
  type WikiIndexRequest,
  type WikiIndexSpawn,
  type WikiIndexerDeps
} from '../server/utils/ingestion/wiki-index'
import { editSpecialist } from '../server/utils/specialists/manager'
import { modelDir } from '../server/utils/chat/semantic-retrieval'
import {
  createDataDir,
  createFakeIndexerBundle,
  enabledIndexEnv,
  fileExists,
  MODEL_DIR_SUFFIX,
  pidAlive,
  readOperationalEvents,
  readOperationalLogText,
  readStateFile,
  seedSpecialist,
  setEnv,
  stateFile,
  waitFor,
  type FakeIndexerBundle
} from './wiki-indexing-fixtures'

let restoreEnv: (() => void) | undefined
let dataDir: string
let bundle: FakeIndexerBundle

const rootOf = (id: string) => join(dataDir, 'specialties', id)

beforeEach(async () => {
  dataDir = await createDataDir()
  bundle = await createFakeIndexerBundle()
  restoreEnv = setEnv(enabledIndexEnv(bundle, dataDir))
  await seedSpecialist(dataDir, 'iva', 'active')
})

afterEach(async () => {
  await shutdownWikiIndexer()
  restoreEnv?.()
})

function request(overrides: Partial<WikiIndexRequest> = {}): WikiIndexRequest {
  return { specialistId: 'iva', dataDir, trigger: 'manual', full: false, ...overrides }
}

async function runOnce(deps: WikiIndexerDeps = {}, overrides: Partial<WikiIndexRequest> = {}) {
  const indexer = createWikiIndexer(deps)
  await indexer.enqueue(request(overrides))
  await indexer.drain()
  return indexer
}

function fakeChild(stdout: string, exitCode: number) {
  const child = Object.assign(new EventEmitter(), { pid: 4242, stdout: new PassThrough(), stderr: new PassThrough() })
  setTimeout(() => {
    child.stdout.end(stdout)
    child.stderr.end()
    setTimeout(() => child.emit('close', exitCode, null), 10)
  }, 5)
  return child as unknown as WikiIndexChild
}

describe('S6: process contract', () => {
  it('spawns nice with the exact command, options, clean environment and oom score', async () => {
    restoreEnv?.()
    restoreEnv = setEnv({ ...enabledIndexEnv(bundle, dataDir), UJIMU_SESSION_SECRET: 'segredo' })
    const calls: Array<{ command: string; args: string[]; options: unknown }> = []
    const spawn: WikiIndexSpawn = (command, args, options) => {
      calls.push({ command, args, options })
      return fakeChild('indexed 2 page(s), 5 section(s); removed 0; 2 page(s) in /x/db/wiki-index.sqlite (0.1s)\n', 0)
    }
    const writeOomScoreAdj = vi.fn(async (_pid: number, _value: number) => undefined)

    await runOnce({ spawn, writeOomScoreAdj, readRssKb: () => null })

    const expectedModelDir = join(dataDir, 'models', 'transformers', 'Xenova', 'multilingual-e5-small')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.command).toBe('nice')
    expect(calls[0]!.args).toEqual([
      '-n', '10', bundle.python, '-I', join(bundle.bundleDir, 'skills', 'llm-wiki', 'scripts', 'wiki_index.py'),
      'index', '--root', join(dataDir, 'specialties', 'iva'), '--model-dir', expectedModelDir, '--offline'
    ])
    expect(calls[0]!.options).toStrictEqual({
      cwd: dataDir,
      detached: true,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        LLM_WIKI_OFFLINE: '1',
        LLM_WIKI_MODEL_DIR: expectedModelDir,
        LLM_WIKI_BATCH_SIZE: '4'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    expect(writeOomScoreAdj).toHaveBeenCalledWith(4242, 1000)
    expect(await readStateFile(rootOf('iva'))).toMatchObject({
      version: 1, status: 'succeeded', trigger: 'manual', full: false, exit_code: 0, signal: null,
      indexed_pages: 2, indexed_sections: 5, removed_pages: 0, total_pages: 2
    })
  })

  it('adds --all for a full request', async () => {
    const calls: string[][] = []
    const spawn: WikiIndexSpawn = (_command, args) => {
      calls.push(args)
      return fakeChild('indexed 0 page(s), 0 section(s); removed 0; 2 page(s) in /x (0.1s)\n', 0)
    }
    await runOnce({ spawn, writeOomScoreAdj: async () => undefined, readRssKb: () => null }, { full: true })
    expect(calls[0]).toContain('--all')
  })

  it('exposes the model directory as a literal path', () => {
    expect(modelDir('/data')).toBe(join('/data', MODEL_DIR_SUFFIX))
  })
})

describe('S7: codes, classification and environment', () => {
  it('classifies a missing model', async () => {
    await bundle.setMode('model_missing')
    await runOnce()
    expect(await readStateFile(rootOf('iva'))).toMatchObject({ status: 'failed', error_code: 'WIKI_INDEX_MODEL_MISSING', exit_code: 2 })
  })

  it('still closes when the child exits while the oom score is being written', { timeout: 4_000 }, async () => {
    await bundle.setMode('model_missing')
    // Hold the oom write until the child is gone, so its close event fires before any later await resumes.
    const slowOom = async (pid: number) => {
      await waitFor(() => !pidAlive(pid), 2_500)
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    await runOnce({ writeOomScoreAdj: slowOom, readRssKb: () => null })
    expect(await readStateFile(rootOf('iva'))).toMatchObject({ status: 'failed', error_code: 'WIKI_INDEX_MODEL_MISSING', exit_code: 2 })
  })

  it('classifies settings that differ from the index', async () => {
    await bundle.setMode('settings_mismatch')
    await runOnce()
    expect(await readStateFile(rootOf('iva'))).toMatchObject({ status: 'failed', error_code: 'WIKI_INDEX_SETTINGS_MISMATCH', exit_code: 2 })
  })

  it('classifies any other failure and logs only the sanitized exception class', async () => {
    await bundle.setMode('traceback')
    await runOnce()
    expect(await readStateFile(rootOf('iva'))).toMatchObject({ status: 'failed', error_code: 'WIKI_INDEX_FAILED', exit_code: 1 })
    const events = (await readOperationalEvents(dataDir)).filter((event) => event.event === 'wiki_index_failed')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      category: 'ingestion',
      severity: 'warn',
      specialistId: 'iva',
      metadata: { code: 'WIKI_INDEX_FAILED', trigger: 'manual', exit_code: 1, error_class: 'sqlite3.OperationalError' }
    })
    const text = await readOperationalLogText(dataDir)
    expect(text).not.toContain('readonly')
    expect(text).not.toContain('Traceback')
    expect(text).not.toContain(dataDir)
  })

  it('classifies a signal that was not ours as killed', async () => {
    await bundle.setMode('kill')
    await runOnce()
    expect(await readStateFile(rootOf('iva'))).toMatchObject({ status: 'failed', error_code: 'WIKI_INDEX_KILLED', signal: 'SIGKILL' })
  })

  it('times out, killing the whole process group', async () => {
    restoreEnv?.()
    restoreEnv = setEnv({ ...enabledIndexEnv(bundle, dataDir), UJIMU_WIKI_INDEX_TIMEOUT_MS: '1500' })
    await bundle.setMode('sleep')
    await runOnce()
    expect(await readStateFile(rootOf('iva'))).toMatchObject({ status: 'failed', error_code: 'WIKI_INDEX_TIMEOUT' })
    expect(await fileExists(join(bundle.dir, 'sleep.iva.pid'))).toBe(true)
    const pids = await bundle.pids('iva')
    expect(pidAlive(pids.sh)).toBe(false)
    await waitFor(() => !pidAlive(pids.sleep), 1_000)
  })

  it('reports an unavailable python without spawning', async () => {
    const notExecutable = join(bundle.dir, 'not-executable-python')
    await copyFile(bundle.python, notExecutable)
    await chmod(notExecutable, 0o644)
    restoreEnv?.()
    restoreEnv = setEnv({ ...enabledIndexEnv(bundle, dataDir), UJIMU_WIKI_INDEX_PYTHON: notExecutable })
    const spawn = vi.fn<WikiIndexSpawn>(() => { throw new Error('must not spawn') })
    await runOnce({ spawn })
    expect(await readStateFile(rootOf('iva'))).toMatchObject({ status: 'failed', error_code: 'WIKI_INDEX_UNAVAILABLE' })
    expect(spawn).not.toHaveBeenCalled()
    expect(await bundle.runs()).toEqual([])
  })

  it('reports a missing script without spawning', async () => {
    await rm(bundle.scriptPath)
    const spawn = vi.fn<WikiIndexSpawn>(() => { throw new Error('must not spawn') })
    await runOnce({ spawn })
    expect(await readStateFile(rootOf('iva'))).toMatchObject({ status: 'failed', error_code: 'WIKI_INDEX_UNAVAILABLE' })
    expect(spawn).not.toHaveBeenCalled()
    expect(await bundle.runs()).toEqual([])
  })

  it('uses a valid timeout and falls back to 30 minutes otherwise', async () => {
    // With a fallback of zero or NaN the 0.3 s run would be cut off at once.
    await bundle.setMode('slow')
    for (const value of ['', 'abc', '0']) {
      restoreEnv?.()
      restoreEnv = setEnv({ ...enabledIndexEnv(bundle, dataDir), UJIMU_WIKI_INDEX_TIMEOUT_MS: value })
      await runOnce()
      expect(await readStateFile(rootOf('iva'))).toMatchObject({ status: 'succeeded' })
      await rm(stateFile(rootOf('iva')))
    }
    restoreEnv?.()
    restoreEnv = setEnv({ ...enabledIndexEnv(bundle, dataDir), UJIMU_WIKI_INDEX_TIMEOUT_MS: '150' })
    await runOnce()
    expect(await readStateFile(rootOf('iva'))).toMatchObject({ status: 'failed', error_code: 'WIKI_INDEX_TIMEOUT' })
    expect(DEFAULT_WIKI_INDEX_TIMEOUT_MS).toBe(1_800_000)
  })

  it('passes a batch size from 1 to 256 and falls back to 4 otherwise', async () => {
    const cases: Array<[string | undefined, string]> = [['16', '16'], ['1', '1'], ['256', '256'], [undefined, '4'], ['0', '4'], ['257', '4'], ['abc', '4']]
    for (const [value, expected] of cases) {
      restoreEnv?.()
      restoreEnv = setEnv({ ...enabledIndexEnv(bundle, dataDir), UJIMU_WIKI_INDEX_BATCH_SIZE: value })
      await runOnce()
      const batches = await bundle.batches()
      expect(batches[batches.length - 1]).toBe(`iva ${expected}`)
    }
  })

  it('kills above the RSS limit with the default of 1000 MiB', async () => {
    await bundle.setMode('sleep')
    for (const value of ['', 'abc', '0']) {
      restoreEnv?.()
      restoreEnv = setEnv({ ...enabledIndexEnv(bundle, dataDir), UJIMU_WIKI_INDEX_MAX_RSS_MB: value })
      await runOnce({ readRssKb: async () => 1_050_000, sampleIntervalMs: 20 })
      expect(await readStateFile(rootOf('iva'))).toMatchObject({ error_code: 'WIKI_INDEX_KILLED', kill_reason: 'rss_limit' })
      await rm(stateFile(rootOf('iva')))
    }
  })

  it('does not kill at 1 000 000 kB with the default limit', async () => {
    await bundle.setMode('slow')
    for (const value of [undefined, '', 'abc', '0']) {
      restoreEnv?.()
      restoreEnv = setEnv({ ...enabledIndexEnv(bundle, dataDir), UJIMU_WIKI_INDEX_MAX_RSS_MB: value })
      await runOnce({ readRssKb: async () => 1_000_000, sampleIntervalMs: 20 })
      expect(await readStateFile(rootOf('iva'))).toMatchObject({ status: 'succeeded' })
      await rm(stateFile(rootOf('iva')))
    }
  })
})

describe('S8: flag off', () => {
  for (const value of [undefined, 'false', 'TRUE', '1']) {
    it(`does nothing with UJIMU_WIKI_INDEX_ENABLED=${String(value)}`, async () => {
      restoreEnv?.()
      restoreEnv = setEnv({ ...enabledIndexEnv(bundle, dataDir), UJIMU_WIKI_INDEX_ENABLED: value })
      const indexer = createWikiIndexer()
      await expect(indexer.enqueue(request())).resolves.toEqual({ status: 'disabled' })
      await indexer.drain()
      expect(await bundle.runs()).toEqual([])
      expect(await fileExists(stateFile(rootOf('iva')))).toBe(false)
    })
  }
})

describe('S9: state file', () => {
  it('leaves only the final state in ingest/', async () => {
    await runOnce()
    expect((await readdir(join(rootOf('iva'), 'ingest'))).sort()).toEqual(['state.json', 'wiki-index.json'])
  })

  it('does not recreate ingest/ when it vanished during the run', async () => {
    await bundle.setMode('rm_ingest')
    await runOnce()
    expect(await fileExists(join(rootOf('iva'), 'ingest'))).toBe(false)
  })

  it('does not bring the specialty directory back when it vanished during the run', async () => {
    await bundle.setMode('rm_root')
    await runOnce()
    expect(await fileExists(rootOf('iva'))).toBe(false)
  })
})

describe('S10: cancellation', () => {
  it('kills the group, resolves after the child closed, stores nothing and lets the next specialty run', async () => {
    await seedSpecialist(dataDir, 'laboral', 'active')
    await bundle.setMode('sleep', 'iva')
    await bundle.setMode('ok', 'laboral')
    const indexer = createWikiIndexer()
    await indexer.enqueue(request())
    await indexer.enqueue(request({ specialistId: 'laboral' }))
    await waitFor(() => fileExists(join(bundle.dir, 'sleep.iva.pid')))
    const pids = await bundle.pids('iva')

    await indexer.cancel('iva')

    expect(pidAlive(pids.sh)).toBe(false)
    await waitFor(() => !pidAlive(pids.sleep), 1_000)
    await indexer.drain()
    expect(await fileExists(stateFile(rootOf('iva')))).toBe(false)
    expect(await readStateFile(rootOf('laboral'))).toMatchObject({ status: 'succeeded' })
  })

  it('drops queued entries of the cancelled specialty', async () => {
    await seedSpecialist(dataDir, 'laboral', 'active')
    await bundle.setMode('slow', 'laboral')
    const indexer = createWikiIndexer()
    await indexer.enqueue(request({ specialistId: 'laboral' }))
    await indexer.enqueue(request())
    await indexer.cancel('iva')
    await indexer.drain()
    expect((await bundle.events()).filter((line) => line === 'start iva')).toEqual([])
    expect(await fileExists(stateFile(rootOf('iva')))).toBe(false)
  })
})

describe('S11: queue', () => {
  beforeEach(async () => {
    await seedSpecialist(dataDir, 'laboral', 'active')
  })

  it('merges two waiting requests of one specialty into one run', async () => {
    await bundle.setMode('slow', 'laboral')
    const indexer = createWikiIndexer()
    await indexer.enqueue(request({ specialistId: 'laboral' }))
    await indexer.enqueue(request())
    await indexer.enqueue(request())
    await indexer.drain()
    expect((await bundle.events()).filter((line) => line === 'start iva')).toHaveLength(1)
  })

  it('merges a full request with a waiting incremental one into a single --all run', async () => {
    await bundle.setMode('slow', 'laboral')
    const indexer = createWikiIndexer()
    await indexer.enqueue(request({ specialistId: 'laboral' }))
    await indexer.enqueue(request())
    await indexer.enqueue(request({ full: true }))
    await indexer.drain()
    const runs = (await bundle.runs()).filter((line) => line.includes('specialties/iva'))
    expect(runs).toHaveLength(1)
    expect(runs[0]).toContain('--all')
  })

  it('never overlaps two specialties', async () => {
    await bundle.setMode('slow')
    const indexer = createWikiIndexer()
    await indexer.enqueue(request())
    await indexer.enqueue(request({ specialistId: 'laboral' }))
    await indexer.drain()
    expect(await bundle.events()).toEqual(['start iva', 'end iva', 'start laboral', 'end laboral'])
  })

  it('does not let a failed run block the next one', async () => {
    await bundle.setMode('traceback', 'iva')
    const indexer = createWikiIndexer()
    await indexer.enqueue(request())
    await indexer.enqueue(request({ specialistId: 'laboral' }))
    await indexer.drain()
    expect(await readStateFile(rootOf('iva'))).toMatchObject({ status: 'failed' })
    expect(await readStateFile(rootOf('laboral'))).toMatchObject({ status: 'succeeded' })
  })

  it('runs exactly twice when a request arrives during a run of the same specialty', async () => {
    await bundle.setMode('slow')
    const indexer = createWikiIndexer()
    await indexer.enqueue(request())
    await waitFor(async () => (await bundle.events()).includes('start iva'))
    await indexer.enqueue(request())
    await indexer.drain()
    expect(await bundle.events()).toEqual(['start iva', 'end iva', 'start iva', 'end iva'])
  })

  it('still runs exactly twice when two requests arrive during the run', async () => {
    await bundle.setMode('slow')
    const indexer = createWikiIndexer()
    await indexer.enqueue(request())
    await waitFor(async () => (await bundle.events()).includes('start iva'))
    await indexer.enqueue(request())
    await indexer.enqueue(request())
    await indexer.drain()
    expect((await bundle.events()).filter((line) => line === 'start iva')).toHaveLength(2)
  })

  it('gives the follow-up run --all when a full request arrives during the run', async () => {
    await bundle.setMode('slow')
    const indexer = createWikiIndexer()
    await indexer.enqueue(request())
    await waitFor(async () => (await bundle.events()).includes('start iva'))
    await indexer.enqueue(request({ full: true }))
    await indexer.drain()
    const runs = await bundle.runs()
    expect(runs).toHaveLength(2)
    expect(runs[0]).not.toContain('--all')
    expect(runs[1]).toContain('--all')
  })

  for (const status of ['initializing', 'failed'] as const) {
    it(`ignores a queued specialty that became ${status} behind a running one, without spawn or state`, async () => {
      await bundle.setMode('slow', 'laboral')
      const indexer = createWikiIndexer()
      await indexer.enqueue(request({ specialistId: 'laboral' }))
      await waitFor(async () => (await bundle.events()).includes('start laboral'))
      await indexer.enqueue(request())
      await editSpecialist('iva', { status }, { dataDir })
      await indexer.drain()
      expect((await bundle.events()).filter((line) => line === 'start iva')).toEqual([])
      expect(await fileExists(stateFile(rootOf('iva')))).toBe(false)
    })

    it(`ignores a specialty that is ${status} when its turn comes, without spawn or state`, async () => {
      await seedSpecialist(dataDir, `fora-${status}`, status)
      const indexer = createWikiIndexer()
      await indexer.enqueue(request({ specialistId: `fora-${status}` }))
      await indexer.drain()
      expect(await bundle.runs()).toEqual([])
      expect(await fileExists(stateFile(rootOf(`fora-${status}`)))).toBe(false)
    })
  }
})

describe('S15: isolation', () => {
  it('writes only into the reindexed specialty and leaves the others untouched', async () => {
    await seedSpecialist(dataDir, 'laboral', 'active')
    const before = await snapshotTree(rootOf('laboral'))
    await new Promise((resolve) => setTimeout(resolve, 20))

    await runOnce()

    const runs = await bundle.runs()
    expect(runs).toHaveLength(1)
    expect(runs[0]).toContain(`--root ${rootOf('iva')} `)
    expect(runs[0]).not.toContain('specialties/laboral')
    expect(await fileExists(stateFile(rootOf('iva')))).toBe(true)
    expect(await fileExists(stateFile(rootOf('laboral')))).toBe(false)
    expect(await snapshotTree(rootOf('laboral'))).toEqual(before)
  })
})

describe('S18: shutdown', () => {
  function fakeProc(): WikiIndexProc & { emit(event: string): void; kill: ReturnType<typeof vi.fn> } {
    const listeners = new Map<string, Array<() => void>>()
    const add = (event: string, listener: () => void) => { listeners.set(event, [...(listeners.get(event) ?? []), listener]) }
    return {
      pid: 999_999,
      once: (event, listener) => { add(event, listener) },
      on: (event, listener) => { add(event, listener) },
      removeListener: (event, listener) => { listeners.set(event, (listeners.get(event) ?? []).filter((item) => item !== listener)) },
      listenerCount: (event) => (listeners.get(event) ?? []).length,
      kill: vi.fn(),
      emit(event) { for (const listener of [...(listeners.get(event) ?? [])]) listener() }
    }
  }

  async function startSleeping() {
    await bundle.setMode('sleep')
    await getWikiIndexer().enqueue(request())
    await waitFor(() => fileExists(join(bundle.dir, 'sleep.iva.pid')))
    return bundle.pids('iva')
  }

  it('kills the running group on shutdown()', async () => {
    const indexer = createWikiIndexer()
    await bundle.setMode('sleep')
    await indexer.enqueue(request())
    await waitFor(() => fileExists(join(bundle.dir, 'sleep.iva.pid')))
    const pids = await bundle.pids('iva')
    await indexer.shutdown()
    expect(pidAlive(pids.sh)).toBe(false)
    await waitFor(() => !pidAlive(pids.sleep), 1_000)
  })

  it('shuts the shared indexer down from the Nitro close hook', async () => {
    const pids = await startSleeping()
    let close: (() => unknown) | undefined
    registerWikiIndexerShutdown({ hooks: { hook: (name, listener) => { if (name === 'close') close = listener } } }, fakeProc())
    expect(close).toBeTypeOf('function')
    await close!()
    expect(pidAlive(pids.sh)).toBe(false)
    await waitFor(() => !pidAlive(pids.sleep), 1_000)
  })

  it('kills the group, removes its own listener and re-sends SIGTERM when it was the only one', async () => {
    const pids = await startSleeping()
    const proc = fakeProc()
    registerWikiIndexerShutdown({ hooks: { hook: () => undefined } }, proc)
    expect(proc.listenerCount('SIGTERM')).toBe(1)

    proc.emit('SIGTERM')

    await waitFor(() => !pidAlive(pids.sleep))
    expect(pidAlive(pids.sh)).toBe(false)
    expect(proc.listenerCount('SIGTERM')).toBe(0)
    expect(proc.kill).toHaveBeenCalledWith(proc.pid, 'SIGTERM')
  })

  it('does not re-send the signal when another listener is present', async () => {
    const pids = await startSleeping()
    const proc = fakeProc()
    proc.on('SIGTERM', () => undefined)
    registerWikiIndexerShutdown({ hooks: { hook: () => undefined } }, proc)

    proc.emit('SIGTERM')

    await waitFor(() => !pidAlive(pids.sleep))
    expect(proc.kill).not.toHaveBeenCalled()
  })

  it('registers one listener per event even when called twice', () => {
    const proc = fakeProc()
    registerWikiIndexerShutdown({ hooks: { hook: () => undefined } }, proc)
    registerWikiIndexerShutdown({ hooks: { hook: () => undefined } }, proc)
    expect(proc.listenerCount('exit')).toBe(1)
    expect(proc.listenerCount('SIGINT')).toBe(1)
    expect(proc.listenerCount('SIGTERM')).toBe(1)
  })
})

describe('S24: RSS watchdog', () => {
  it('kills the group above the limit and records the peak', async () => {
    restoreEnv?.()
    restoreEnv = setEnv({ ...enabledIndexEnv(bundle, dataDir), UJIMU_WIKI_INDEX_MAX_RSS_MB: '500' })
    await bundle.setMode('sleep')
    // Report the high RSS only once the fake runs its sleep child, so the group kill has something to take down.
    await runOnce({ readRssKb: async () => ((await fileExists(join(bundle.dir, 'sleep.iva.pid'))) ? 600_000 : null), sampleIntervalMs: 20 })
    expect(await readStateFile(rootOf('iva'))).toMatchObject({
      status: 'failed', error_code: 'WIKI_INDEX_KILLED', signal: 'SIGKILL', kill_reason: 'rss_limit', peak_rss_mb: 586
    })
    const pids = await bundle.pids('iva')
    expect(pidAlive(pids.sh)).toBe(false)
    await waitFor(() => !pidAlive(pids.sleep), 1_000)
  })

  it('does not kill when the RSS cannot be read', async () => {
    restoreEnv?.()
    restoreEnv = setEnv({ ...enabledIndexEnv(bundle, dataDir), UJIMU_WIKI_INDEX_MAX_RSS_MB: '500' })
    await bundle.setMode('slow')
    await runOnce({ readRssKb: async () => null, sampleIntervalMs: 20 })
    expect(await readStateFile(rootOf('iva'))).toMatchObject({ status: 'succeeded' })
  })
})

describe('S25: stderr is always drained', () => {
  it('finishes a child that writes 1 MiB to stderr without timing out', async () => {
    restoreEnv?.()
    restoreEnv = setEnv({ ...enabledIndexEnv(bundle, dataDir), UJIMU_WIKI_INDEX_TIMEOUT_MS: '5000' })
    await bundle.setMode('stderr1m')
    const started = Date.now()
    await runOnce()
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(await readStateFile(rootOf('iva'))).toMatchObject({ status: 'succeeded', exit_code: 0 })
  })
})

async function snapshotTree(root: string): Promise<Record<string, number>> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  const snapshot: Record<string, number> = {}
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const path = join(entry.parentPath, entry.name)
    snapshot[path] = (await stat(path)).mtimeMs
  }
  return snapshot
}
