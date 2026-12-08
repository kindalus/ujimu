import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { isUsableCitationSource } from './citations'
import { toConvertedMarkdownPath } from '../ingestion/detect'
import { readIngestionState } from '../ingestion/state'
import type { IngestionSourceRecord } from '../ingestion/types'
import type { SpecialistRuntime } from '../specialists/schema'
import {
  normalizeArticleText,
  readLeadingArticleToken,
  stripAccents,
  type ParsedArticleRef
} from '../../../utils/article-refs'

/** Maximum number of code points returned for one excerpt. */
export const SOURCE_EXCERPT_MAX_CHARACTERS = 8000

/** Maximum converted file size read from disk, in bytes. */
export const SOURCE_EXCERPT_MAX_BYTES = 16 * 1024 * 1024

export type ArticleExcerptResult =
  | { status: 'found'; key: string; text: string; truncated: boolean }
  | { status: 'not_found' | 'ambiguous' | 'structure_unknown' }

/** Internal reasons for an unavailable excerpt. They never reach the response body. */
export type SourceExcerptFailureReason =
  | 'unsupported_ref'
  | 'not_found'
  | 'ambiguous'
  | 'structure_unknown'
  | 'source_not_usable'
  | 'converted_missing'
  | 'path_outside'
  | 'too_large'
  | 'read_failed'
  | 'state_failed'

export interface SourceExcerpt {
  sourceTitle: string
  sourceFile: string
  article: string
  articleRef: string
  text: string
  truncated: boolean
}

export type SourceExcerptResult =
  | { ok: true; key: string; sourceFile: string; excerpt: SourceExcerpt }
  | { ok: false; reason: SourceExcerptFailureReason }

export interface ReadSourceExcerptInput {
  /** The sourceFile of the request, compared after NFC with raw/<raw_path> from the state. */
  sourceFile: string
  /** The reference text of the request, echoed in the excerpt for display only. */
  articleRef: string
  /** parseArticleRef(articleRef); null means unsupported_ref and no disk access. */
  ref: ParsedArticleRef | null
}

const MIN_LINE_CUT_CHARACTERS = 6000
const PAGE_HEADER_PREFIXES = ['diario da republica', 'orgao oficial da republica', 'sumario']
const PART_START_WORDS = ['capitulo', 'titulo', 'parte', 'livro', 'anexo', 'codigo']

interface SourceTitle {
  /** Index into PreparedSource.lines. */
  line: number
  level: number
  /** Accent-free normalised text. */
  plain: string
  /** Normalised text, still with accents. */
  normalized: string
  /** Canonical key when the title is an article title with a supported key. */
  articleKey: string | null
  isArticle: boolean
}

/** The cleaned text of a converted file and its titles. Cacheable by file identity. */
export interface PreparedSource {
  lines: string[]
  titles: SourceTitle[]
  /** Law and Code parts, found once when the source is prepared. */
  structure: Structure
}

function stripComments(text: string): string {
  let out = ''
  let cursor = 0
  // Once a search for the closing marker fails, no later comment can close either.
  let closable = true
  while (cursor < text.length) {
    const open = text.indexOf('<!--', cursor)
    if (open < 0) {
      out += text.slice(cursor)
      break
    }
    out += text.slice(cursor, open)
    const close = closable ? text.indexOf('-->', open + 4) : -1
    if (close >= 0) {
      cursor = close + 3
      continue
    }
    closable = false
    // An unterminated comment only reaches the end of its line.
    const lineEnd = text.indexOf('\n', open)
    cursor = lineEnd < 0 ? text.length : lineEnd
  }
  return out
}

/**
 * Removes the images of one line. Every search is bounded by the line, and a
 * failed search for a closing character is remembered, so the work stays linear.
 */
function stripImagesFromLine(line: string, labels: Set<string>): string {
  let nextBang = line.indexOf('![')
  let nextTag = line.indexOf('<img')
  if (nextBang < 0 && nextTag < 0) return line

  let out = ''
  let cursor = 0
  let noBracket = false
  let noParenthesis = false
  while (cursor < line.length) {
    if (nextBang >= 0 && nextBang < cursor) nextBang = line.indexOf('![', cursor)
    if (nextTag >= 0 && nextTag < cursor) nextTag = line.indexOf('<img', cursor)
    const next = nextBang < 0 ? nextTag : nextTag < 0 ? nextBang : Math.min(nextBang, nextTag)
    if (next < 0) {
      out += line.slice(cursor)
      break
    }
    out += line.slice(cursor, next)
    if (next === nextTag) {
      const close = line.indexOf('>', next)
      cursor = close < 0 ? line.length : close + 1
      continue
    }
    const altEnd = noBracket ? -1 : line.indexOf(']', next + 2)
    if (altEnd < 0) {
      noBracket = true
      out += '!['
      cursor = next + 2
    } else if (line[altEnd + 1] === '(') {
      const close: number = noParenthesis ? -1 : line.indexOf(')', altEnd)
      noParenthesis = close < 0
      cursor = close < 0 ? altEnd + 1 : close + 1
    } else if (line[altEnd + 1] === '[') {
      const close = line.indexOf(']', altEnd + 2)
      if (close < 0) {
        noBracket = true
        cursor = altEnd + 1
      } else {
        labels.add(line.slice(altEnd + 2, close).trim().toLowerCase() || line.slice(next + 2, altEnd).trim().toLowerCase())
        cursor = close + 1
      }
    } else {
      cursor = altEnd + 1
    }
  }
  return out
}

function stripImages(text: string): string {
  const labels = new Set<string>()
  const lines = text.split('\n').map((line) => stripImagesFromLine(line, labels))
  if (labels.size === 0) return lines.join('\n')
  return lines
    .filter((line) => {
      const trimmed = line.trimStart()
      if (line.length - trimmed.length > 3 || !trimmed.startsWith('[')) return true
      const close = trimmed.indexOf(']:')
      return close < 0 || !labels.has(trimmed.slice(1, close).trim().toLowerCase())
    })
    .join('\n')
}

function stripFrontmatter(text: string): string {
  if (!text.startsWith('---\n')) return text
  const close = text.indexOf('\n---', 3)
  if (close < 0) return text
  const lineEnd = text.indexOf('\n', close + 4)
  return lineEnd < 0 ? '' : text.slice(lineEnd + 1)
}

function readTitleLine(line: string): { level: number; text: string } | null {
  let indent = 0
  while (indent < line.length && line[indent] === ' ') indent += 1
  if (indent > 3) return null
  let level = 0
  while (line[indent + level] === '#') level += 1
  if (level < 1 || level > 6) return null
  const rest = line.slice(indent + level)
  if (rest !== '' && rest[0] !== ' ' && rest[0] !== '\t') return null
  let text = rest.trim()
  while (text.endsWith('#')) text = text.slice(0, -1)
  return { level, text: text.trim() }
}

/** Cleans the converted markdown and finds its titles. Pure and linear. */
export function prepareSource(markdown: string): PreparedSource {
  let text = markdown.charCodeAt(0) === 0xfeff ? markdown.slice(1) : markdown
  text = text.split('\r\n').join('\n').split('\r').join('\n')
  text = stripImages(stripComments(stripFrontmatter(text)))

  const lines: string[] = []
  const titles: SourceTitle[] = []
  let inFence = false
  for (const line of text.split('\n')) {
    const trimmed = line.trimStart()
    if (line.length - trimmed.length <= 3 && trimmed.startsWith('```')) {
      inFence = !inFence
      lines.push(line)
      continue
    }
    const title = inFence ? null : readTitleLine(line)
    if (title) {
      const normalized = normalizeArticleText(title.text)
      const plain = stripAccents(normalized)
      if (PAGE_HEADER_PREFIXES.some((prefix) => plain.startsWith(prefix))) continue
      const token = readLeadingArticleToken(normalized)
      titles.push({
        line: lines.length,
        level: title.level,
        plain,
        normalized,
        isArticle: token !== null,
        articleKey: token?.supported ? `${token.number}${token.suffix ? `-${token.suffix}` : ''}` : null
      })
    }
    lines.push(line)
  }
  return { lines, titles, structure: analyzeStructure({ lines, titles }) }
}

interface Range {
  start: number
  end: number
}

interface Structure {
  kind: 'none' | 'republication' | 'approval'
  determined: boolean
  law: Range | null
  code: Range | null
}

function titleWords(title: SourceTitle): string[] {
  return title.plain.split(/[^a-z0-9]+/).filter(Boolean)
}

function analyzeStructure(source: Pick<PreparedSource, 'lines' | 'titles'>): Structure {
  const none: Structure = { kind: 'none', determined: false, law: null, code: null }
  const candidates = source.titles.filter((title) => !title.isArticle)
  const republications = candidates.filter((title) =>
    title.level <= 2 && titleWords(title).some((word) => word.startsWith('republicac') || word.startsWith('republicad'))
  )
  const approvals = candidates.filter((title) => {
    const words = titleWords(title)
    return words.includes('aprova') && words.includes('codigo')
  })
  const total = source.lines.length
  const hasArticles = (range: Range | null) => range !== null &&
    source.titles.some((title) => title.isArticle && title.line >= range.start && title.line < range.end)

  if (republications.length > 0) {
    if (republications.length !== 1) return { kind: 'republication', determined: false, law: null, code: null }
    const marker = republications[0]!
    const after = source.titles.find((title) => title.line > marker.line && title.level <= marker.level)
    const law = { start: 0, end: marker.line }
    const code = { start: marker.line, end: after?.line ?? total }
    return { kind: 'republication', determined: hasArticles(law) && hasArticles(code), law, code }
  }

  if (approvals.length > 0) {
    if (approvals.length !== 1) return { kind: 'approval', determined: false, law: null, code: null }
    const marker = approvals[0]!
    const firstArticle = source.titles.find((title) => title.isArticle && title.line > marker.line)
    const boundary = firstArticle && source.titles.find((title) =>
      title.line > firstArticle.line &&
      (title.level <= marker.level || PART_START_WORDS.some((word) => title.plain.startsWith(word)))
    )
    if (!boundary) return { kind: 'approval', determined: false, law: null, code: null }
    const law = { start: marker.line, end: boundary.line }
    const code = { start: boundary.line, end: total }
    return { kind: 'approval', determined: hasArticles(law) && hasArticles(code), law, code }
  }
  return none
}

function inRange(title: SourceTitle, range: Range | null): boolean {
  return range !== null && title.line >= range.start && title.line < range.end
}

type ArticlePick = { status: 'found'; title: SourceTitle } | { status: 'not_found' | 'ambiguous' | 'structure_unknown' }

function pickFrom(titles: SourceTitle[]): ArticlePick {
  if (titles.length === 1) return { status: 'found', title: titles[0]! }
  return { status: titles.length === 0 ? 'not_found' : 'ambiguous' }
}

function pickArticle(source: PreparedSource, ref: ParsedArticleRef): ArticlePick {
  const matches = source.titles.filter((title) => title.articleKey === ref.key)
  const { structure } = source
  if (structure.kind === 'none') {
    return matches.length > 1 ? { status: 'structure_unknown' } : pickFrom(matches)
  }

  const inCode = () => pickFrom(matches.filter((title) => inRange(title, structure.code)))
  if (ref.target === 'law') {
    if (structure.determined) return pickFrom(matches.filter((title) => inRange(title, structure.law)))
    return matches.length > 1 ? { status: 'structure_unknown' } : pickFrom(matches)
  }
  if (ref.target === 'code' || ref.target === 'republished' || ref.target === 'original') {
    const kindMatches = ref.target === 'code' ||
      (ref.target === 'republished' && structure.kind === 'republication') ||
      (ref.target === 'original' && structure.kind === 'approval')
    return structure.determined && kindMatches ? inCode() : { status: 'structure_unknown' }
  }
  if (matches.length <= 1) return pickFrom(matches)
  return structure.determined ? inCode() : { status: 'structure_unknown' }
}

function cutText(text: string): { text: string; truncated: boolean } {
  const points = Array.from(text)
  if (points.length <= SOURCE_EXCERPT_MAX_CHARACTERS) return { text, truncated: false }
  const head = points.slice(0, SOURCE_EXCERPT_MAX_CHARACTERS)
  const lastBreak = head.lastIndexOf('\n')
  const kept = lastBreak >= MIN_LINE_CUT_CHARACTERS ? head.slice(0, lastBreak) : head
  return { text: kept.join('').trimEnd(), truncated: true }
}

/** Finds and cuts the referenced article in an already prepared source. */
export function findArticleInPrepared(source: PreparedSource, ref: ParsedArticleRef): ArticleExcerptResult {
  const picked = pickArticle(source, ref)
  if (picked.status !== 'found') return { status: picked.status }
  const title = picked.title
  const { structure } = source
  const part = [structure.law, structure.code].find((range) => inRange(title, range)) ?? null

  const index = source.titles.indexOf(title)
  let next = index + 1
  // An epigraph title right after the article title belongs to the article.
  const epigraph = source.titles[next]
  if (epigraph && epigraph.normalized.startsWith('(') &&
    source.lines.slice(title.line + 1, epigraph.line).every((line) => line.trim() === '')) {
    next += 1
  }
  const bodyStart = (next > index + 1 ? source.titles[next - 1]!.line : title.line) + 1
  const ender = source.titles.slice(next).find((candidate) => candidate.level <= title.level)
  const end = Math.min(ender?.line ?? source.lines.length, part?.end ?? source.lines.length)

  const hasDeeperArticle = source.titles.some((candidate) =>
    candidate.isArticle && candidate.line > title.line && candidate.line < end && candidate.level > title.level
  )
  if (hasDeeperArticle) return { status: 'ambiguous' }
  if (source.lines.slice(bodyStart, end).every((line) => line.trim() === '')) return { status: 'structure_unknown' }

  const cut = cutText(source.lines.slice(title.line, end).join('\n').trimEnd())
  return { status: 'found', key: ref.key, text: cut.text, truncated: cut.truncated }
}

/** Pure: structure, parts and cut. */
export function findArticleExcerpt(markdown: string, ref: ParsedArticleRef): ArticleExcerptResult {
  return findArticleInPrepared(prepareSource(markdown), ref)
}

const MAX_CACHE_BYTES = 64 * 1024 * 1024

interface CachedSource {
  mtimeMs: number
  size: number
  /** Approximate memory: file bytes plus the line array. */
  weight: number
  prepared: PreparedSource
}

// Keyed by realpath; insertion order is the eviction order (oldest first).
const preparedCache = new Map<string, CachedSource>()
let preparedCacheBytes = 0

function cacheGet(path: string, mtimeMs: number, size: number): PreparedSource | undefined {
  const cached = preparedCache.get(path)
  return cached && cached.mtimeMs === mtimeMs && cached.size === size ? cached.prepared : undefined
}

function cacheSet(path: string, entry: CachedSource): void {
  const previous = preparedCache.get(path)
  if (previous) {
    preparedCacheBytes -= previous.weight
    preparedCache.delete(path)
  }
  preparedCache.set(path, entry)
  preparedCacheBytes += entry.weight
  for (const [key, value] of preparedCache) {
    if (preparedCacheBytes <= MAX_CACHE_BYTES || key === path) break
    preparedCache.delete(key)
    preparedCacheBytes -= value.weight
  }
}

function fail(reason: SourceExcerptFailureReason): SourceExcerptResult {
  return { ok: false, reason }
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
}

function findUsableSource(sources: Record<string, IngestionSourceRecord>, sourceFile: string): IngestionSourceRecord | undefined {
  const wanted = sourceFile.normalize('NFC')
  return Object.values(sources).find((source) =>
    isUsableCitationSource(source) && `raw/${source.raw_path}`.normalize('NFC') === wanted
  )
}

/**
 * Reads the cited article of a usable source. Never reads raw/ or wiki/, never
 * logs: the handler logs from the reason.
 */
export async function readSourceExcerpt(
  specialist: SpecialistRuntime,
  input: ReadSourceExcerptInput
): Promise<SourceExcerptResult> {
  // The reference is checked before any disk access.
  if (!input.ref) return fail('unsupported_ref')

  let sources: Record<string, IngestionSourceRecord>
  try {
    sources = (await readIngestionState(specialist.paths.ingestState)).sources
  } catch {
    return fail('state_failed')
  }

  const source = findUsableSource(sources, input.sourceFile)
  if (!source) return fail('source_not_usable')
  const rawPath = source.raw_path

  // Lexical containment first, without touching the disk.
  const convertedRoot = resolve(specialist.paths.converted)
  if (rawPath.includes('\0')) return fail('path_outside')
  const target = resolve(convertedRoot, toConvertedMarkdownPath(rawPath))
  if (!target.startsWith(convertedRoot + sep)) return fail('path_outside')

  let realTarget: string
  try {
    realTarget = await realpath(target)
    const realRoot = await realpath(convertedRoot)
    if (!realTarget.startsWith(realRoot + sep)) return fail('path_outside')
  } catch (error) {
    return fail(isMissing(error) ? 'converted_missing' : 'read_failed')
  }

  let prepared: PreparedSource
  try {
    const handle = await open(realTarget, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      const details = await handle.stat()
      if (!details.isFile()) return fail('read_failed')
      if (details.size > SOURCE_EXCERPT_MAX_BYTES) return fail('too_large')
      const cached = cacheGet(realTarget, details.mtimeMs, details.size)
      if (cached) {
        prepared = cached
      } else {
        // Read at most the size checked above, even if the file grows meanwhile.
        const buffer = Buffer.alloc(details.size)
        let total = 0
        while (total < buffer.length) {
          const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total)
          if (bytesRead === 0) break
          total += bytesRead
        }
        prepared = prepareSource(buffer.toString('utf8', 0, total))
        cacheSet(realTarget, {
          mtimeMs: details.mtimeMs,
          size: details.size,
          weight: details.size + prepared.lines.length * 8,
          prepared
        })
      }
    } finally {
      await handle.close()
    }
  } catch (error) {
    return fail(isMissing(error) ? 'converted_missing' : 'read_failed')
  }

  const result = findArticleInPrepared(prepared, input.ref)
  if (result.status !== 'found') return fail(result.status)

  const sourceFile = `raw/${rawPath}`.normalize('NFC')
  const citation = source.ingestion?.citations?.find((candidate) => candidate.source_file.normalize('NFC') === sourceFile)
  return {
    ok: true,
    key: result.key,
    sourceFile,
    excerpt: {
      sourceTitle: citation?.source_title ?? source.title,
      sourceFile,
      article: result.key,
      articleRef: input.articleRef,
      text: result.text,
      truncated: result.truncated
    }
  }
}

/** Empties the converted-index cache between tests. */
export function resetSourceExcerptCacheForTests(): void {
  preparedCache.clear()
  preparedCacheBytes = 0
}
