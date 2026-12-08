/**
 * Shared article reference parser (slice 83).
 *
 * Used by the page, to decide which citation articles become buttons, and by the
 * server, to find the cited article in the converted source. Pure: no disk, no
 * database, and never a RegExp built from the request. All scanning is linear.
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

export interface ArticleToken {
  number: number
  suffix: string | null
  /** Index in the normalised text right after the token and its suffix. */
  end: number
}

const DASHES = new Set(['-', '‐', '‑', '‒', '–', '—'])
const ORDINAL_PREFIX_WORDS = ['n.º', 'n.°', 'n.os', 'n.o', 'número', 'numero', 'alínea', 'alinea']

function isDigit(char: string | undefined): boolean {
  return char !== undefined && char >= '0' && char <= '9'
}

function isLetter(char: string | undefined): boolean {
  return char !== undefined && /\p{L}/u.test(char)
}

function isAsciiLetter(char: string | undefined): boolean {
  return char !== undefined && ((char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z'))
}

function isAsciiPunctuation(char: string): boolean {
  return '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~'.includes(char)
}

/**
 * Normalisation shared by references and source titles: NFC, no-break spaces to
 * spaces, backslash escapes before punctuation removed, `*` and `_` removed,
 * collapsed spaces, lower case.
 */
export function normalizeArticleText(value: string): string {
  const source = value.normalize('NFC')
  let out = ''
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!
    if (char === '\u00a0' || char === '\u202f') {
      out += ' '
    } else if (char === '\\' && index + 1 < source.length && isAsciiPunctuation(source[index + 1]!)) {
      continue
    } else if (char === '*' || char === '_') {
      continue
    } else {
      out += char
    }
  }
  return out.split(/\s+/).filter(Boolean).join(' ').toLowerCase()
}

/** Accents removed; used to compare titles and qualifiers. */
export function stripAccents(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC')
}

/** Words of letters only, in order. */
function wordsOf(value: string): string[] {
  const words: string[] = []
  let current = ''
  for (const char of value) {
    if (isLetter(char)) {
      current += char
    } else if (current) {
      words.push(current)
      current = ''
    }
  }
  if (current) words.push(current)
  return words
}

/**
 * Reads an ordinal marker at `index`: `º`, `°`, or `.o`, with an optional dot and
 * at most one space between dot and ordinal. Returns the index after it, or -1.
 */
function readOrdinal(text: string, index: number): number {
  let cursor = index
  if (text[cursor] === 'º' || text[cursor] === '°') return cursor + 1
  if (text[cursor] !== '.') return -1
  cursor += 1
  if (text[cursor] === 'º' || text[cursor] === '°') return cursor + 1
  if (text[cursor] === 'o' && !isLetter(text[cursor + 1])) return cursor + 1
  if (text[cursor] === ' ' && (text[cursor + 1] === 'º' || text[cursor + 1] === '°')) return cursor + 2
  return -1
}

/** Reads 1 to 4 digits at `index`; returns the digits and the next index. */
function readNumber(text: string, index: number): { value: number; end: number } | null {
  let cursor = index
  while (isDigit(text[cursor])) cursor += 1
  const length = cursor - index
  if (length < 1 || length > 4) return null
  return { value: Number(text.slice(index, cursor)), end: cursor }
}

/** Finds every `artigo N.º` / `art. N.º` token start in already normalised text. */
function readArticleWordAt(text: string, index: number): number {
  if (isLetter(text[index - 1])) return -1
  for (const word of ['artigo ', 'art. ']) {
    if (text.startsWith(word, index)) return index + word.length
  }
  return -1
}

function readSuffix(text: string, index: number): { suffix: string | null; end: number } | null {
  const first = text[index]
  // A letter glued to the ordinal («5.ºA») is outside the grammar.
  if (isLetter(first)) return null
  if (first !== undefined && DASHES.has(first)) {
    const letter = text[index + 1]
    // A non-ASCII letter or a digit after the dash («5.º-É») is outside the grammar.
    if (isLetter(letter) && !isAsciiLetter(letter)) return null
    if (isDigit(letter)) return null
    if (!isAsciiLetter(letter)) return { suffix: null, end: index }
    const after = text[index + 2]
    if (isLetter(after) || isDigit(after)) return null
    return { suffix: letter!.toUpperCase(), end: index + 2 }
  }
  // A spaced dash glued to the letter («12.º -A») is outside the grammar.
  if (first === ' ' && text[index + 1] !== undefined && DASHES.has(text[index + 1]!) && (isLetter(text[index + 2]) || isDigit(text[index + 2]))) {
    return null
  }
  if (first === ' ' && text[index + 1] !== undefined && DASHES.has(text[index + 1]!) && text[index + 2] === ' ') {
    const letter = text[index + 3]
    if (isAsciiLetter(letter)) {
      const after = text[index + 4]
      if (after === undefined || (after === ' ' && (text[index + 5] === undefined || text[index + 5] === '(')) || after === '(') {
        return { suffix: letter!.toUpperCase(), end: index + 4 }
      }
    }
  }
  return { suffix: null, end: index }
}

/**
 * Reads the single article token of a normalised text. Returns null when there
 * is no token, a second article word, or an unsupported suffix.
 */
function readArticleToken(text: string): ArticleToken | null {
  const words = wordsOf(text).filter((word) => word === 'artigo' || word === 'art' || word === 'artigos')
  if (words.length > 1 || words.includes('artigos')) return null
  for (let index = 0; index < text.length; index += 1) {
    const afterWord = readArticleWordAt(text, index)
    if (afterWord < 0) continue
    const number = readNumber(text, afterWord)
    if (!number) continue
    const afterOrdinal = readOrdinal(text, number.end)
    if (afterOrdinal < 0) continue
    const suffix = readSuffix(text, afterOrdinal)
    if (!suffix) return null
    return { number: number.value, suffix: suffix.suffix, end: suffix.end }
  }
  return null
}

/**
 * Reads the article token at the very start of a normalised title. A suffix that
 * is not supported still returns the number, with `supported: false`.
 */
export function readLeadingArticleToken(text: string): { number: number; suffix: string | null; supported: boolean } | null {
  const afterWord = readArticleWordAt(text, 0)
  if (afterWord < 0) return null
  const number = readNumber(text, afterWord)
  if (!number) return null
  const afterOrdinal = readOrdinal(text, number.end)
  if (afterOrdinal < 0) return null
  const suffix = readSuffix(text, afterOrdinal)
  return { number: number.value, suffix: suffix?.suffix ?? null, supported: suffix !== null }
}

/** True when, after the token, another ordinal number is not introduced by n.º, número or alínea. */
function hasFurtherArticleNumbers(text: string, from: number): boolean {
  for (let index = from; index < text.length; index += 1) {
    if (!isDigit(text[index]) || isDigit(text[index - 1]) || isLetter(text[index - 1])) continue
    const number = readNumber(text, index)
    if (!number) continue
    if (readOrdinal(text, number.end) < 0) {
      index = number.end
      continue
    }
    const before = text.slice(0, index).trimEnd()
    const lastWord = before.slice(before.lastIndexOf(' ') + 1)
    if (!ORDINAL_PREFIX_WORDS.includes(lastWord)) return true
    index = number.end
  }
  return false
}

function readTarget(text: string): ArticleRefTarget | 'unsupported' {
  const words = wordsOf(stripAccents(text))
  if (words.some((word) => word.startsWith('republicad') || word.startsWith('republicac'))) return 'republished'
  if (words.some((word) => word.startsWith('originari'))) return 'original'
  const hasLawWord = words.some((word) => word === 'lei' || word === 'decreto' || word === 'diploma')
  if (words.includes('codigo')) return hasLawWord ? 'unsupported' : 'code'
  return hasLawWord ? 'law' : 'none'
}

export function parseArticleRef(articleRef: string): ParsedArticleRef | null {
  const text = normalizeArticleText(articleRef)
  const token = readArticleToken(text)
  if (!token) return null
  if (hasFurtherArticleNumbers(text, token.end)) return null
  const target = readTarget(text)
  if (target === 'unsupported') return null

  return {
    key: token.suffix ? `${token.number}-${token.suffix}` : String(token.number),
    number: token.number,
    suffix: token.suffix,
    target
  }
}
