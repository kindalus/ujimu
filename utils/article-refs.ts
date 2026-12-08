/**
 * Shared article reference parser (slice 83).
 *
 * Used by the page, to decide which citation articles become buttons, and by the
 * server, to find the cited article in the converted source. Pure: no disk, no
 * database, and never a RegExp built from the request.
 */

/** Which document the citation qualifies the article against. */
export type ArticleRefTarget = 'law' | 'code' | 'republished' | 'original' | 'none'

export interface ParsedArticleRef {
  /** Canonical article key, such as "1" or "69-B". */
  key: string
  number: number
  /** Upper-case suffix letter, or null. */
  suffix: string | null
  target: ArticleRefTarget
}

/** Contract skeleton: fails closed, so every reference is unsupported. */
export function parseArticleRef(_articleRef: string): ParsedArticleRef | null {
  return null
}
