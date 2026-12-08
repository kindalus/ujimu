import type { SpawnOptions } from 'node:child_process'
import type { Readable } from 'node:stream'
import type { SpecialistRuntime } from '../specialists/schema'

// Contract skeleton for slice 81 (automatic wiki indexing). Every behaviour body fails closed.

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

export class WikiIndexNotImplementedError extends Error {
  constructor(what: string) {
    super(`${what} is not implemented.`)
    this.name = 'WikiIndexNotImplementedError'
  }
}

let instance: WikiIndexer | undefined

export function createWikiIndexer(_deps: WikiIndexerDeps = {}): WikiIndexer {
  throw new WikiIndexNotImplementedError('createWikiIndexer')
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
  _specialist: Pick<SpecialistRuntime, 'id' | 'paths'>,
  _indexer: Pick<WikiIndexer, 'status' | 'isEnabled'> = getWikiIndexer()
): Promise<WikiIndexAdminPayload> {
  throw new WikiIndexNotImplementedError('buildWikiIndexPayload')
}

/** Startup pass: one `startup` entry per eligible specialist; a settings mismatch comes back once with `full`. */
export async function reconcileWikiIndexes(_options: { dataDir: string; indexer?: WikiIndexQueueLike }): Promise<void> {
  throw new WikiIndexNotImplementedError('reconcileWikiIndexes')
}

/** Waits for the model warm-up, then reconciles. Does nothing under NODE_ENV=test or VITEST. */
export async function scheduleWikiIndexStartup(_options: {
  env?: Record<string, string | undefined>
  waitForWarmup: () => Promise<void>
  dataDir?: string
  indexer?: WikiIndexQueueLike
}): Promise<void> {
  throw new WikiIndexNotImplementedError('scheduleWikiIndexStartup')
}

/** Registers the Nitro close hook and, once per process object, the exit and signal listeners. */
export function registerWikiIndexerShutdown(
  _nitroApp: { hooks: { hook(name: 'close', listener: () => unknown): unknown } },
  _proc?: WikiIndexProc
): void {
  throw new WikiIndexNotImplementedError('registerWikiIndexerShutdown')
}
