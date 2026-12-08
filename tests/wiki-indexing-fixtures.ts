import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { initializeDatabase } from '../server/utils/db'
import { createSpecialist } from '../server/utils/specialists/manager'
import { resetSpecialistRegistryForTests } from '../server/utils/specialists/registry'
import type { SpecialistRuntime, SpecialistStatus } from '../server/utils/specialists/schema'

export const MODEL_DIR_SUFFIX = join('models', 'transformers', 'Xenova', 'multilingual-e5-small')

export const WIKI_INDEX_ENV_KEYS = [
  'UJIMU_WIKI_INDEX_ENABLED',
  'UJIMU_WIKI_INDEX_PYTHON',
  'UJIMU_WIKI_INDEX_TIMEOUT_MS',
  'UJIMU_WIKI_INDEX_MAX_RSS_MB',
  'UJIMU_WIKI_INDEX_BATCH_SIZE',
  'UJIMU_PI_BUNDLE_DIR',
  'UJIMU_DATA_DIR',
  'UJIMU_SESSION_SECRET',
  'UJIMU_ADMIN_CONTACTS',
  'UJIMU_COMPANIES_ENABLED',
  'UJIMU_PI_INGESTION_ENABLED',
  'UJIMU_SEMANTIC_RETRIEVAL_ENABLED'
] as const

/** Sets process.env keys for one test and returns the function that restores the previous values. */
export function setEnv(values: Partial<Record<string, string | undefined>>): () => void {
  const previous = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

export async function createDataDir(prefix = 'ujimu-wiki-index-'): Promise<string> {
  resetSpecialistRegistryForTests()
  return mkdtemp(join(tmpdir(), prefix))
}

export async function openDatabase(dataDir: string): Promise<DatabaseSync> {
  return initializeDatabase({ dataDir, dbPath: join(dataDir, 'db', 'ujimu.sqlite') })
}

export function validSpecialist(id: string, status: SpecialistStatus = 'active', companyId?: string) {
  return {
    id,
    name: `Especialidade ${id}`,
    description: `Especialista ${id}.`,
    wiki_type: 'legislation-regulatory' as const,
    system_prompt: 'Answer only from this specialist wiki.',
    citations_required: true,
    streaming_enabled: true,
    status,
    ...(companyId ? { company_id: companyId } : {})
  }
}

export async function seedSpecialist(
  dataDir: string,
  id: string,
  status: SpecialistStatus = 'active',
  companyId?: string
): Promise<SpecialistRuntime> {
  return createSpecialist(validSpecialist(id, status, companyId), { dataDir })
}

export interface FakeIndexerBundle {
  /** Value for UJIMU_PI_BUNDLE_DIR; holds skills/llm-wiki/scripts/wiki_index.py. */
  bundleDir: string
  scriptPath: string
  /** Executable `#!/bin/sh` stand-in for the venv Python. */
  python: string
  dir: string
  setMode(mode: string, specialistId?: string): Promise<void>
  runs(): Promise<string[]>
  batches(): Promise<string[]>
  events(): Promise<string[]>
  pids(specialistId: string): Promise<{ sh: number; sleep: number }>
}

const FAKE_PYTHON = `#!/bin/sh
D=$(dirname "$0")
ROOT=$(printf '%s' "$*" | sed -n 's/.*--root \\([^ ]*\\).*/\\1/p')
ID=$(basename "$ROOT")
printf '%s\\n' "$*" >> "$D/runs.log"
printf '%s %s\\n' "$ID" "$LLM_WIKI_BATCH_SIZE" >> "$D/batch.log"
printf 'start %s\\n' "$ID" >> "$D/events.log"
MODE=$(cat "$D/mode.$ID" 2>/dev/null || cat "$D/mode" 2>/dev/null || echo ok)
case "$MODE" in
  ok)
    printf 'end %s\\n' "$ID" >> "$D/events.log"
    echo "indexed 1 page(s), 2 section(s); removed 0; 1 page(s) in $ROOT/db/wiki-index.sqlite (0.1s)"
    exit 0 ;;
  slow)
    sleep 0.3
    printf 'end %s\\n' "$ID" >> "$D/events.log"
    echo "indexed 1 page(s), 2 section(s); removed 0; 1 page(s) in $ROOT/db/wiki-index.sqlite (0.3s)"
    exit 0 ;;
  model_missing)
    echo "error: model file missing: /somewhere/model_int8.onnx" >&2
    exit 2 ;;
  settings_mismatch)
    echo "error: the index was built with different settings (model); rebuild with --all" >&2
    exit 2 ;;
  traceback)
    printf 'Traceback (most recent call last):\\n  File "wiki_index.py", line 1, in <module>\\nsqlite3.OperationalError: attempt to write a readonly database\\n' >&2
    exit 1 ;;
  kill)
    kill -9 $$ ;;
  sleep)
    echo $$ > "$D/sh.$ID.pid"
    sleep 30 &
    echo $! > "$D/sleep.$ID.pid"
    wait ;;
  stderr1m)
    head -c 1048576 /dev/zero | tr '\\0' 'x' >&2
    echo >&2
    exit 0 ;;
  rm_ingest)
    rm -rf "$ROOT/ingest"
    exit 0 ;;
  rm_root)
    rm -rf "$ROOT"
    exit 0 ;;
esac
`

export async function createFakeIndexerBundle(): Promise<FakeIndexerBundle> {
  const dir = await mkdtemp(join(tmpdir(), 'ujimu-fake-indexer-'))
  const bundleDir = join(dir, 'bundle')
  const scriptPath = join(bundleDir, 'skills', 'llm-wiki', 'scripts', 'wiki_index.py')
  await mkdir(dirname(scriptPath), { recursive: true })
  await writeFile(scriptPath, '# stand-in for wiki_index.py; the fake python ignores it\n')
  const python = join(dir, 'fake-python')
  await writeFile(python, FAKE_PYTHON)
  await chmod(python, 0o755)
  const readLines = async (name: string) =>
    (await readFile(join(dir, name), 'utf8').catch(() => '')).split('\n').filter(Boolean)
  return {
    bundleDir,
    scriptPath,
    python,
    dir,
    async setMode(mode, specialistId) {
      await writeFile(join(dir, specialistId ? `mode.${specialistId}` : 'mode'), mode)
    },
    runs: () => readLines('runs.log'),
    batches: () => readLines('batch.log'),
    events: () => readLines('events.log'),
    async pids(specialistId) {
      const sh = Number((await readFile(join(dir, `sh.${specialistId}.pid`), 'utf8')).trim())
      const sleep = Number((await readFile(join(dir, `sleep.${specialistId}.pid`), 'utf8')).trim())
      return { sh, sleep }
    }
  }
}

export function enabledIndexEnv(bundle: FakeIndexerBundle, dataDir?: string): Partial<Record<string, string | undefined>> {
  return {
    UJIMU_WIKI_INDEX_ENABLED: 'true',
    UJIMU_WIKI_INDEX_PYTHON: bundle.python,
    UJIMU_WIKI_INDEX_TIMEOUT_MS: undefined,
    UJIMU_WIKI_INDEX_MAX_RSS_MB: undefined,
    UJIMU_WIKI_INDEX_BATCH_SIZE: undefined,
    UJIMU_PI_BUNDLE_DIR: bundle.bundleDir,
    UJIMU_SEMANTIC_RETRIEVAL_ENABLED: undefined,
    ...(dataDir ? { UJIMU_DATA_DIR: dataDir } : {})
  }
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export async function waitFor<T>(
  read: () => Promise<T | undefined | false> | T | undefined | false,
  timeoutMs = 5_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value) return value
    if (Date.now() > deadline) throw new Error('Timed out waiting for a condition.')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

export async function fileExists(path: string): Promise<boolean> {
  return Boolean(await stat(path).catch(() => undefined))
}

export function stateFile(root: string): string {
  return join(root, 'ingest', 'wiki-index.json')
}

export async function readStateFile(root: string): Promise<Record<string, unknown> | undefined> {
  const text = await readFile(stateFile(root), 'utf8').catch(() => undefined)
  return text === undefined ? undefined : JSON.parse(text) as Record<string, unknown>
}

export async function readOperationalEvents(dataDir: string): Promise<Array<Record<string, any>>> {
  const directory = join(dataDir, 'logs', 'operational')
  const names = await readdir(directory).catch(() => [] as string[])
  const events: Array<Record<string, any>> = []
  for (const name of names) {
    const text = await readFile(join(directory, name), 'utf8')
    for (const line of text.split('\n').filter(Boolean)) events.push(JSON.parse(line))
  }
  return events
}

export async function readOperationalLogText(dataDir: string): Promise<string> {
  const directory = join(dataDir, 'logs', 'operational')
  const names = await readdir(directory).catch(() => [] as string[])
  const parts = await Promise.all(names.map((name) => readFile(join(directory, name), 'utf8')))
  return parts.join('')
}

// Synthetic wiki and index, shaped like the index slice 80 reads. No real wiki text.

export interface FixturePage {
  path: string
  title: string
  sections: Array<{ heading: string; text: string }>
}

export const DIMENSIONS = 384

export function pageMarkdown(page: FixturePage): string {
  return `# ${page.title}\n\n${page.sections.map(({ heading, text }) => `## ${heading}\n\n${text}\n`).join('\n')}`
}

export async function writeWikiPages(root: string, pages: FixturePage[]): Promise<void> {
  await writeFile(join(root, 'wiki', 'index.md'), '# Indice\n')
  for (const page of pages) {
    const file = join(root, 'wiki', page.path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, pageMarkdown(page))
  }
}

export const SYNTHETIC_PAGES: FixturePage[] = [
  { path: 'articles/art-1.md', title: 'Artigo sintetico 1', sections: [{ heading: 'Texto', text: 'Texto sintetico um.' }] },
  { path: 'topics/tema.md', title: 'Tema sintetico', sections: [{ heading: 'A', text: 'Texto A.' }, { heading: 'B', text: 'Texto B.' }] }
]

export function indexPath(root: string): string {
  return join(root, 'db', 'wiki-index.sqlite')
}

export async function writeWikiIndex(
  root: string,
  pages: FixturePage[],
  options: { meta?: Record<string, string>; emptyMeta?: boolean; badVectors?: boolean } = {}
): Promise<string> {
  const path = indexPath(root)
  await mkdir(dirname(path), { recursive: true })
  const index = new DatabaseSync(path)
  index.exec(`
    CREATE TABLE meta(key text primary key, value text not null);
    CREATE TABLE pages(
      path text primary key, sha256 text not null, type text, title text,
      description text, citations text, cited_sources text not null default '[]',
      source_title text, source_file text, indexed_at text not null
    );
    CREATE TABLE sections(
      id integer primary key, path text not null references pages(path) on delete cascade,
      ord integer not null, heading text, text text not null, vector blob not null
    );
  `)
  const meta: Record<string, string> = {
    schema_version: '1',
    chunker_version: '1',
    model: 'Xenova/multilingual-e5-small',
    model_sha256: '4d24e2bc01a447951524466ef533e52944bf48509e6552810bcee1a2711cb02c',
    dimensions: '384',
    query_prefix: 'query: ',
    passage_prefix: 'passage: ',
    indexed_at: '2026-11-10T10:00:00Z',
    ...options.meta
  }
  if (!options.emptyMeta) {
    for (const [key, value] of Object.entries(meta)) index.prepare('INSERT INTO meta VALUES (?, ?)').run(key, value)
  }
  for (const page of pages) {
    const sha256 = createHash('sha256').update(pageMarkdown(page)).digest('hex')
    index.prepare(`INSERT INTO pages VALUES (?, ?, 'page', ?, '', '', '[]', NULL, NULL, ?)`)
      .run(page.path, sha256, page.title, meta.indexed_at ?? '')
    page.sections.forEach(({ heading, text }, ord) => {
      const vector = options.badVectors ? new Uint8Array(3) : new Uint8Array(new Float32Array(DIMENSIONS).buffer)
      index.prepare('INSERT INTO sections (path, ord, heading, text, vector) VALUES (?, ?, ?, ?, ?)')
        .run(page.path, ord, heading, text, vector)
    })
  }
  index.close()
  return path
}

export function sampleState(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    status: 'succeeded',
    trigger: 'ingestion',
    full: false,
    started_at: '2026-12-08T10:00:00.000Z',
    finished_at: '2026-12-08T10:00:02.000Z',
    duration_ms: 2000,
    exit_code: 0,
    signal: null,
    indexed_pages: 2,
    indexed_sections: 3,
    removed_pages: 0,
    total_pages: 2,
    ...overrides
  }
}

export async function writeStateFile(root: string, state: Record<string, unknown> | string): Promise<void> {
  await mkdir(join(root, 'ingest'), { recursive: true })
  await writeFile(stateFile(root), typeof state === 'string' ? state : JSON.stringify(state))
}
