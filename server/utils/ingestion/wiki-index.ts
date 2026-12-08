import { spawn as nodeSpawn, type SpawnOptions } from 'node:child_process'
import { access, constants, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { getWikiIndexSyncState } from '../chat/wiki-excerpts'
import { modelDir } from '../chat/semantic-retrieval'
import { resolveAppConfig } from '../config'
import { writeOperationalEventSafely } from '../ops/logger'
import { resolveUjimuPiBundleDir } from '../pi/paths'
import type { SpecialistRuntime } from '../specialists/schema'
import { loadSpecialistsFromDisk } from '../specialists/loader'

export const DEFAULT_WIKI_INDEX_TIMEOUT_MS = 1_800_000
export const DEFAULT_WIKI_INDEX_MAX_RSS_MB = 1000
export const DEFAULT_WIKI_INDEX_BATCH_SIZE = 4

export type WikiIndexTrigger = 'ingestion' | 'derivation' | 'derived_repair' | 'startup' | 'manual'

export type WikiIndexErrorCode =
  | 'WIKI_INDEX_UNAVAILABLE'
  | 'WIKI_INDEX_MODEL_MISSING'
  | 'WIKI_INDEX_SETTINGS_MISMATCH'
  | 'WIKI_INDEX_TIMEOUT'
  | 'WIKI_INDEX_KILLED'
  | 'WIKI_INDEX_FAILED'

export interface WikiIndexRequest {
  specialistId: string
  dataDir: string
  trigger: WikiIndexTrigger
  full: boolean
}

/** `disabled` when the flag is off; otherwise the request was accepted behind the global queue. */
export type WikiIndexEnqueueResult = { status: 'disabled' } | { status: 'queued' | 'running' }

/** Final result of one run, as stored in `<specialist>/ingest/wiki-index.json`. */
export interface WikiIndexState {
  version: 1
  status: 'succeeded' | 'failed'
  trigger: WikiIndexTrigger
  full: boolean
  started_at: string
  finished_at: string
  duration_ms: number
  exit_code: number | null
  signal: string | null
  error_code?: WikiIndexErrorCode
  kill_reason?: 'rss_limit'
  peak_rss_mb?: number
  indexed_pages?: number
  indexed_sections?: number
  removed_pages?: number
  total_pages?: number
}

export interface WikiIndexAdminPayload {
  status: 'disabled' | 'none' | 'queued' | 'running' | 'succeeded' | 'failed'
  last?: WikiIndexState
  in_sync: boolean | null
  hint?: string
}

export interface WikiIndexChild {
  pid?: number
  stdout: Readable | null
  stderr: Readable | null
  on(event: 'close', listener: (code: number | null, signal: string | null) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
}

export type WikiIndexSpawn = (command: string, args: string[], options: SpawnOptions) => WikiIndexChild

/** Process-level hooks, injectable so signal handling can be observed without real signals. */
export interface WikiIndexProc {
  pid: number
  once(event: 'exit', listener: () => void): unknown
  on(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown
  removeListener(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown
  listenerCount(event: 'exit' | 'SIGINT' | 'SIGTERM'): number
  kill(pid: number, signal: 'SIGINT' | 'SIGTERM'): unknown
}

export interface WikiIndexerDeps {
  env?: Record<string, string | undefined>
  spawn?: WikiIndexSpawn
  writeOomScoreAdj?: (pid: number, value: number) => Promise<void> | void
  /** Resident set size of the child in kB, or null when it cannot be read (no /proc). */
  readRssKb?: (pid: number) => Promise<number | null> | number | null
  sampleIntervalMs?: number
  now?: () => Date
  loadSpecialist?: (dataDir: string, specialistId: string) => Promise<Pick<SpecialistRuntime, 'id' | 'status' | 'paths'> | undefined>
  proc?: WikiIndexProc
}

export interface WikiIndexer {
  /** Never rejects because of the index itself; `{ status: 'disabled' }` without the flag. */
  enqueue(request: WikiIndexRequest): Promise<WikiIndexEnqueueResult>
  /** Drops queued entries for the specialist, kills its process group, resolves after the child closed. */
  cancel(specialistId: string): Promise<void>
  /** In-memory view: queued, running or idle. */
  status(specialistId: string): 'queued' | 'running' | 'idle'
  isEnabled(): boolean
  /** Resolves when the queue is empty and nothing runs. */
  drain(): Promise<void>
  shutdown(): Promise<void>
}

export type WikiIndexQueueLike = Pick<WikiIndexer, 'enqueue' | 'drain'>

const HINTS: Record<WikiIndexErrorCode, string> = {
  WIKI_INDEX_MODEL_MISSING: 'Modelo em falta no volume de dados.',
  WIKI_INDEX_SETTINGS_MISMATCH: 'Índice com definições antigas: use Reindexar wiki.',
  WIKI_INDEX_TIMEOUT: 'Indexação interrompida (tempo ou memória).',
  WIKI_INDEX_KILLED: 'Indexação interrompida (tempo ou memória).',
  WIKI_INDEX_UNAVAILABLE: 'Python ou script de indexação em falta na imagem.',
  WIKI_INDEX_FAILED: 'Consulte os registos do servidor.'
}

const NICE_LEVEL = '10'
const OOM_SCORE_ADJ = 1000
const DEFAULT_SAMPLE_INTERVAL_MS = 500
const STDERR_TAIL_BYTES = 4096
const STDOUT_TAIL_BYTES = 65_536
const SUMMARY = /indexed (\d+) page\(s\), (\d+) section\(s\); removed (\d+); (\d+) page\(s\) in/
const ERROR_CLASS = /^([A-Za-z_][A-Za-z0-9_.]{0,79}(?:Error|Exception|Interrupt))(?::|$)/

/** Process groups of the live children, so the exit and signal listeners can kill them synchronously. */
const liveGroups = new Set<number>()

interface RequestSnapshot {
  python: string
  bundleDir: string
  timeoutMs: number
  maxRssMb: number
  batchSize: number
  env: { PATH?: string; HOME?: string }
}

interface QueueEntry {
  request: WikiIndexRequest
  snapshot: RequestSnapshot
}

interface RunningEntry {
  specialistId: string
  cancelled: boolean
  killGroup: () => void
  done: Promise<void>
}

let instance: WikiIndexer | undefined

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const text = raw?.trim() ?? ''
  if (!/^\d+$/.test(text)) return fallback
  const value = Number(text)
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function parseBatchSize(raw: string | undefined): number {
  const value = parsePositiveInt(raw, DEFAULT_WIKI_INDEX_BATCH_SIZE)
  return value >= 1 && value <= 256 ? value : DEFAULT_WIKI_INDEX_BATCH_SIZE
}

function isEligible(specialist: { status: string } | undefined): boolean {
  return Boolean(specialist) && specialist!.status !== 'initializing' && specialist!.status !== 'failed'
}

function killGroup(pid: number | undefined, signal: NodeJS.Signals = 'SIGKILL'): void {
  if (!pid) return
  try {
    process.kill(-pid, signal)
  } catch {
    // The group is already gone.
  }
}

async function defaultWriteOomScoreAdj(pid: number, value: number): Promise<void> {
  if (process.platform !== 'linux') return
  await writeFile(`/proc/${pid}/oom_score_adj`, String(value))
}

async function defaultReadRssKb(pid: number): Promise<number | null> {
  if (process.platform !== 'linux') return null
  try {
    const status = await readFile(`/proc/${pid}/status`, 'utf8')
    const match = /^VmRSS:\s+(\d+)\s+kB/m.exec(status)
    return match ? Number(match[1]) : null
  } catch {
    return null
  }
}

async function defaultLoadSpecialist(dataDir: string, specialistId: string) {
  const snapshot = await loadSpecialistsFromDisk({ dataDir })
  return snapshot.specialists.find((specialist) => specialist.id === specialistId)
}

export function createWikiIndexer(deps: WikiIndexerDeps = {}): WikiIndexer {
  const currentEnv = () => deps.env ?? process.env
  const spawnChild: WikiIndexSpawn = deps.spawn ?? ((command, args, options) => nodeSpawn(command, args, options) as unknown as WikiIndexChild)
  const writeOomScoreAdj = deps.writeOomScoreAdj ?? defaultWriteOomScoreAdj
  const readRssKb = deps.readRssKb ?? defaultReadRssKb
  const sampleIntervalMs = deps.sampleIntervalMs ?? DEFAULT_SAMPLE_INTERVAL_MS
  const now = deps.now ?? (() => new Date())
  const loadSpecialist = deps.loadSpecialist ?? defaultLoadSpecialist

  const pending = new Map<string, QueueEntry>()
  let running: RunningEntry | undefined
  let stopped = false
  let idleWaiters: Array<() => void> = []

  const isEnabled = () => currentEnv().UJIMU_WIKI_INDEX_ENABLED === 'true'

  function notifyIdle(): void {
    if (running || pending.size > 0) return
    const waiters = idleWaiters
    idleWaiters = []
    for (const resolve of waiters) resolve()
  }

  function pump(): void {
    if (running || stopped) return
    const next = pending.entries().next()
    if (next.done) {
      notifyIdle()
      return
    }
    const [specialistId, entry] = next.value
    pending.delete(specialistId)
    const control: RunningEntry = { specialistId, cancelled: false, killGroup: () => undefined, done: Promise.resolve() }
    running = control
    control.done = runEntry(entry, control)
      .catch(() => undefined)
      .finally(() => {
        running = undefined
        pump()
        notifyIdle()
      })
  }

  async function runEntry(entry: QueueEntry, control: RunningEntry): Promise<void> {
    const { request, snapshot } = entry
    const specialist = await loadSpecialist(request.dataDir, request.specialistId).catch(() => undefined)
    if (control.cancelled || !specialist || !isEligible(specialist)) return
    const root = specialist.paths.root
    const script = join(snapshot.bundleDir, 'skills', 'llm-wiki', 'scripts', 'wiki_index.py')
    const startedAt = now()

    const unavailable = await Promise.all([
      access(snapshot.python, constants.X_OK),
      access(script, constants.R_OK)
    ]).then(() => false, () => true)
    if (control.cancelled) return
    if (unavailable) {
      await finish(root, request, startedAt, { status: 'failed', exit_code: null, signal: null, error_code: 'WIKI_INDEX_UNAVAILABLE' })
      return
    }

    const model = modelDir(request.dataDir)
    const args = ['-n', NICE_LEVEL, snapshot.python, '-I', script, 'index', '--root', root, '--model-dir', model, '--offline']
    if (request.full) args.push('--all')
    const childEnv: Record<string, string> = {
      ...(snapshot.env.PATH !== undefined ? { PATH: snapshot.env.PATH } : {}),
      ...(snapshot.env.HOME !== undefined ? { HOME: snapshot.env.HOME } : {}),
      LLM_WIKI_OFFLINE: '1',
      LLM_WIKI_MODEL_DIR: model,
      LLM_WIKI_BATCH_SIZE: String(snapshot.batchSize)
    }

    let child: WikiIndexChild
    try {
      child = spawnChild('nice', args, { cwd: request.dataDir, detached: true, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch {
      await finish(root, request, startedAt, { status: 'failed', exit_code: null, signal: null, error_code: 'WIKI_INDEX_UNAVAILABLE' })
      return
    }

    // Listeners come first: a child that exits during an await must not lose its close event.
    const closedPromise = new Promise<{ code: number | null; signal: string | null; failedToStart: boolean }>((resolve) => {
      child.on('error', () => resolve({ code: null, signal: null, failedToStart: true }))
      child.on('close', (code, signal) => resolve({ code, signal, failedToStart: false }))
    })
    let stdoutTail = ''
    let stderrTail = ''
    child.stdout?.on('data', (chunk: Buffer | string) => { stdoutTail = (stdoutTail + chunk.toString()).slice(-STDOUT_TAIL_BYTES) })
    child.stderr?.on('data', (chunk: Buffer | string) => { stderrTail = (stderrTail + chunk.toString()).slice(-STDERR_TAIL_BYTES) })

    const pid = child.pid
    if (pid) liveGroups.add(pid)
    control.killGroup = () => killGroup(pid)
    if (pid) {
      try {
        await writeOomScoreAdj(pid, OOM_SCORE_ADJ)
      } catch {
        // Best effort, Linux only.
      }
    }

    let timedOut = false
    let killReason: 'rss_limit' | undefined
    let peakKb = 0
    let sampling = false
    const timeout = setTimeout(() => { timedOut = true; killGroup(pid) }, snapshot.timeoutMs)
    const sampler = setInterval(() => {
      if (!pid || sampling) return
      sampling = true
      Promise.resolve(readRssKb(pid)).then((kb) => {
        if (typeof kb !== 'number' || !Number.isFinite(kb)) return
        peakKb = Math.max(peakKb, kb)
        if (kb > snapshot.maxRssMb * 1024 && !killReason) {
          killReason = 'rss_limit'
          killGroup(pid)
        }
      }).catch(() => undefined).finally(() => { sampling = false })
    }, sampleIntervalMs)

    const closed = await closedPromise
    clearTimeout(timeout)
    clearInterval(sampler)
    if (pid) liveGroups.delete(pid)
    if (control.cancelled) return

    const peak = peakKb > 0 ? Math.round(peakKb / 1024) : undefined
    const base = { exit_code: closed.code, signal: closed.signal, ...(peak !== undefined ? { peak_rss_mb: peak } : {}) }
    if (closed.failedToStart) {
      await finish(root, request, startedAt, { ...base, status: 'failed', error_code: 'WIKI_INDEX_UNAVAILABLE' })
      return
    }
    if (timedOut) {
      await finish(root, request, startedAt, { ...base, status: 'failed', error_code: 'WIKI_INDEX_TIMEOUT' })
      return
    }
    if (killReason) {
      await finish(root, request, startedAt, { ...base, status: 'failed', error_code: 'WIKI_INDEX_KILLED', kill_reason: killReason })
      return
    }
    if (closed.signal) {
      await finish(root, request, startedAt, { ...base, status: 'failed', error_code: 'WIKI_INDEX_KILLED' })
      return
    }
    if (closed.code === 0) {
      const summary = SUMMARY.exec(stdoutTail)
      await finish(root, request, startedAt, {
        ...base,
        status: 'succeeded',
        ...(summary ? {
          indexed_pages: Number(summary[1]),
          indexed_sections: Number(summary[2]),
          removed_pages: Number(summary[3]),
          total_pages: Number(summary[4])
        } : {})
      })
      return
    }
    const errorCode: WikiIndexErrorCode = closed.code === 2 && stderrTail.includes('model file missing')
      ? 'WIKI_INDEX_MODEL_MISSING'
      : closed.code === 2 && stderrTail.includes('different settings')
        ? 'WIKI_INDEX_SETTINGS_MISMATCH'
        : 'WIKI_INDEX_FAILED'
    await finish(root, request, startedAt, { ...base, status: 'failed', error_code: errorCode }, classifyStderr(stderrTail))
  }

  async function finish(
    root: string,
    request: WikiIndexRequest,
    startedAt: Date,
    result: Pick<WikiIndexState, 'status' | 'exit_code' | 'signal'> & Partial<WikiIndexState>,
    errorClass?: string
  ): Promise<void> {
    const finishedAt = now()
    const state: WikiIndexState = {
      version: 1,
      trigger: request.trigger,
      full: request.full,
      started_at: startedAt.toISOString(),
      finished_at: finishedAt.toISOString(),
      duration_ms: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
      ...result
    }
    await writeState(root, state)
    if (state.status === 'failed') {
      await writeOperationalEventSafely({
        category: 'ingestion',
        event: 'wiki_index_failed',
        severity: 'warn',
        specialistId: request.specialistId,
        metadata: {
          code: state.error_code,
          trigger: state.trigger,
          exit_code: state.exit_code,
          signal: state.signal,
          ...(errorClass ? { error_class: errorClass } : {}),
          ...(state.kill_reason ? { kill_reason: state.kill_reason } : {})
        }
      }, { dataDir: request.dataDir })
    }
  }

  return {
    async enqueue(request) {
      if (!isEnabled() || stopped) return { status: 'disabled' }
      const env = currentEnv()
      const snapshot: RequestSnapshot = {
        python: env.UJIMU_WIKI_INDEX_PYTHON || '/opt/llm-wiki-index/bin/python',
        bundleDir: resolveUjimuPiBundleDir({ env }),
        timeoutMs: parsePositiveInt(env.UJIMU_WIKI_INDEX_TIMEOUT_MS, DEFAULT_WIKI_INDEX_TIMEOUT_MS),
        maxRssMb: parsePositiveInt(env.UJIMU_WIKI_INDEX_MAX_RSS_MB, DEFAULT_WIKI_INDEX_MAX_RSS_MB),
        batchSize: parseBatchSize(env.UJIMU_WIKI_INDEX_BATCH_SIZE),
        env: { PATH: env.PATH, HOME: env.HOME }
      }
      const existing = pending.get(request.specialistId)
      pending.set(request.specialistId, {
        request: { ...request, full: request.full || Boolean(existing?.request.full) },
        snapshot
      })
      const status = running?.specialistId === request.specialistId ? 'running' : 'queued'
      pump()
      return { status }
    },
    async cancel(specialistId) {
      pending.delete(specialistId)
      const current = running
      if (current?.specialistId === specialistId) {
        current.cancelled = true
        current.killGroup()
        await current.done
      }
      notifyIdle()
    },
    status(specialistId) {
      if (running?.specialistId === specialistId) return 'running'
      return pending.has(specialistId) ? 'queued' : 'idle'
    },
    isEnabled,
    drain() {
      if (!running && pending.size === 0) return Promise.resolve()
      return new Promise<void>((resolve) => { idleWaiters.push(resolve) })
    },
    async shutdown() {
      stopped = true
      pending.clear()
      const current = running
      if (current) {
        current.cancelled = true
        current.killGroup()
        await current.done
      }
      notifyIdle()
    }
  }
}

function classifyStderr(tail: string): string | undefined {
  const lines = tail.split('\n').map((line) => line.trim()).filter(Boolean)
  const last = lines[lines.length - 1]
  if (!last) return undefined
  const match = ERROR_CLASS.exec(last)
  if (match) return match[1]
  return last.startsWith('error:') ? 'error' : undefined
}

async function writeState(root: string, state: WikiIndexState): Promise<void> {
  const ingest = join(root, 'ingest')
  const temporary = join(ingest, `.wiki-index.${process.pid}.${Date.now()}.tmp`)
  try {
    await writeFile(temporary, `${JSON.stringify(state)}\n`)
    await rename(temporary, join(ingest, 'wiki-index.json'))
  } catch {
    // ingest/ vanished (specialty deleted or reset): nothing is created.
    await rm(temporary, { force: true }).catch(() => undefined)
  }
}

async function readState(root: string): Promise<WikiIndexState | undefined> {
  try {
    const parsed = JSON.parse(await readFile(join(root, 'ingest', 'wiki-index.json'), 'utf8')) as Partial<WikiIndexState>
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) return undefined
    if (parsed.status !== 'succeeded' && parsed.status !== 'failed') return undefined
    return parsed as WikiIndexState
  } catch {
    return undefined
  }
}

/** The single indexer shared by the job cycle, the admin routes and the startup pass. */
export function getWikiIndexer(): WikiIndexer {
  instance ??= createWikiIndexer()
  return instance
}

export async function shutdownWikiIndexer(): Promise<void> {
  const current = instance
  instance = undefined
  await current?.shutdown()
}

export async function cancelWikiIndex(specialistId: string): Promise<void> {
  await getWikiIndexer().cancel(specialistId)
}

/** `wiki_index` of the admin specialist payload. Never opens the index when the flag is off. */
export async function buildWikiIndexPayload(
  specialist: Pick<SpecialistRuntime, 'id' | 'paths'>,
  indexer: Pick<WikiIndexer, 'status' | 'isEnabled'> = getWikiIndexer()
): Promise<WikiIndexAdminPayload> {
  if (!indexer.isEnabled()) return { status: 'disabled', in_sync: null }
  const [inSync, last] = await Promise.all([
    getWikiIndexSyncState(specialist.paths.root),
    readState(specialist.paths.root)
  ])
  const queued = indexer.status(specialist.id)
  const status = queued !== 'idle' ? queued : last ? last.status : 'none'
  return {
    status,
    ...(last ? { last } : {}),
    in_sync: inSync,
    ...(status === 'failed' && last?.error_code ? { hint: HINTS[last.error_code] } : {})
  }
}

/** Startup pass: one `startup` entry per eligible specialist; a settings mismatch comes back once with `full`. */
export async function reconcileWikiIndexes(options: { dataDir: string; indexer?: WikiIndexQueueLike }): Promise<void> {
  const indexer = options.indexer ?? getWikiIndexer()
  const snapshot = await loadSpecialistsFromDisk({ dataDir: options.dataDir })
  const eligible = snapshot.specialists.filter(isEligible)
  for (const specialist of eligible) {
    await indexer.enqueue({ specialistId: specialist.id, dataDir: options.dataDir, trigger: 'startup', full: false })
  }
  await indexer.drain()
  let retried = false
  for (const specialist of eligible) {
    const last = await readState(specialist.paths.root)
    if (last?.error_code === 'WIKI_INDEX_SETTINGS_MISMATCH' && last.trigger === 'startup' && !last.full) {
      await indexer.enqueue({ specialistId: specialist.id, dataDir: options.dataDir, trigger: 'startup', full: true })
      retried = true
    }
  }
  if (retried) await indexer.drain()
}

/** Waits for the model warm-up, then reconciles. Does nothing under NODE_ENV=test or VITEST. */
export async function scheduleWikiIndexStartup(options: {
  env?: Record<string, string | undefined>
  waitForWarmup: () => Promise<void>
  dataDir?: string
  indexer?: WikiIndexQueueLike
}): Promise<void> {
  const env = options.env ?? process.env
  if (env.NODE_ENV === 'test' || env.VITEST) return
  if (!options.indexer && env.UJIMU_WIKI_INDEX_ENABLED !== 'true') return
  try {
    await options.waitForWarmup()
    await reconcileWikiIndexes({
      dataDir: options.dataDir ?? resolveAppConfig({ env }).dataDir,
      ...(options.indexer ? { indexer: options.indexer } : {})
    })
  } catch {
    console.error('[ujimu] wiki index startup pass failed', { code: 'WIKI_INDEX_STARTUP_FAILED' })
  }
}

function killAllGroups(): void {
  for (const pid of liveGroups) killGroup(pid)
}

const registeredProcs = new WeakSet<object>()

/** Registers the Nitro close hook and, once per process object, the exit and signal listeners. */
export function registerWikiIndexerShutdown(
  nitroApp: { hooks: { hook(name: 'close', listener: () => unknown): unknown } },
  proc: WikiIndexProc = process as unknown as WikiIndexProc
): void {
  nitroApp.hooks.hook('close', () => shutdownWikiIndexer())
  if (registeredProcs.has(proc)) return
  registeredProcs.add(proc)
  proc.once('exit', killAllGroups)
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    const listener = () => {
      killAllGroups()
      // Keep the default exit behaviour when ours was the only listener.
      if (proc.listenerCount(signal) === 1) {
        proc.removeListener(signal, listener)
        proc.kill(proc.pid, signal)
      }
    }
    proc.on(signal, listener)
  }
}
