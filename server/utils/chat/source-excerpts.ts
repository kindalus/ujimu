import type { SpecialistRuntime } from '../specialists/schema'
import type { ParsedArticleRef } from '../../../utils/article-refs'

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

/** Contract skeleton: fails closed. Pure; structure, parts and cut. */
export function findArticleExcerpt(_markdown: string, _ref: ParsedArticleRef): ArticleExcerptResult {
  return { status: 'not_found' }
}

/** Contract skeleton: fails closed. Does not log; the handler logs from the reason. */
export async function readSourceExcerpt(
  _specialist: SpecialistRuntime,
  _input: ReadSourceExcerptInput
): Promise<SourceExcerptResult> {
  return { ok: false, reason: 'not_found' }
}

/** Contract skeleton: empties the converted-index cache between tests. */
export function resetSourceExcerptCacheForTests(): void {
  // Nothing is cached yet.
}
