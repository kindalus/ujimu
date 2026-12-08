import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, truncate, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { createApp, createRouter, toWebHandler } from 'h3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import sourceExcerptHandler from '../server/api/specialists/[id]/source-excerpt.get'
import { createSessionToken } from '../server/utils/auth/session'
import {
  findArticleExcerpt,
  readSourceExcerpt,
  resetSourceExcerptCacheForTests,
  type SourceExcerptFailureReason
} from '../server/utils/chat/source-excerpts'
import { createCompany, replaceCompanyMemberships, setActiveCompanyForUser, upsertCorporateSubscription } from '../server/utils/companies/repository'
import { initializeDatabase } from '../server/utils/db'
import { readIngestionState, writeIngestionState } from '../server/utils/ingestion/state'
import type { IngestionCitationState, IngestionSourceRecord } from '../server/utils/ingestion/types'
import { resolveQuotaPolicy } from '../server/utils/quota/policy'
import { createSpecialist } from '../server/utils/specialists/manager'
import { resetSpecialistRegistryForTests } from '../server/utils/specialists/registry'
import type { SpecialistRuntime } from '../server/utils/specialists/schema'
import { parseArticleRef, type ArticleRefTarget, type ParsedArticleRef } from '../utils/article-refs'
import { renderExcerptToSafeHtml } from '../utils/markdown'

const SESSION_SECRET = 'source-excerpt-test-secret'
const LOG_MESSAGE = '[ujimu] source excerpt unavailable'
const UNIFORM_404 = 'Source excerpt not found'
const MAX_BYTES = 16 * 1024 * 1024
const NBSP = ' '

const tempDirs: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(tempDirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

// ---------------------------------------------------------------------------
// Fixtures. All synthetic: no real legislation text.
// ---------------------------------------------------------------------------

// Page header block C. None of its titles is a marker.
const C = [
  '# DIÁRIO DA REPÚBLICA',
  '## ÓRGÃO OFICIAL DA REPÚBLICA DE ANGOLA',
  '## SUMÁRIO · Lei n.º 1/26 — Aprova o Código de Teste'
].join('\n')

// F: a file without law markers.
const F = [
  '---',
  'title: Lei de Teste',
  '#### ARTIGO 1.º',
  '---',
  C,
  '# LEI DE TESTE',
  '## CAPÍTULO I',
  '### Princípios',
  '#### ARTIGO 1.º',
  '##### (Âmbito)',
  'SENTINELA_A1',
  '<!-- raw/secret.pdf -->',
  '![selo](/x.png)',
  '![logo][r]',
  '',
  '[r]: /y.png',
  'Continuação do artigo um.',
  '#### ARTIGO 2.º',
  'texto dois inicio',
  '# DIÁRIO DA REPÚBLICA',
  'SENTINELA_A2_FIM',
  '### ARTIGO 3.º (Definições)',
  ...Array.from({ length: 90 }, () => 'A'.repeat(100)),
  '### ARTIGO 4.º',
  'texto quatro',
  '## CAPÍTULO II',
  '#### ARTIGO 5.º - Disposições',
  'texto cinco',
  `#### ARTIGO${NBSP}6\\.º`,
  'texto seis',
  '#### **ARTIGO 7.º**',
  'texto sete',
  '#### ARTIGO 8.º',
  '',
  '#### (Epígrafe)',
  'texto oito',
  '#### ARTIGO 9.º',
  '#### Título sem parênteses',
  '#### ARTIGO 10.º (Dez)',
  'texto dez',
  '#### ARTIGO 12.º - A Comissão',
  'texto doze',
  '#### ARTIGO 69.º (Base)',
  'texto base',
  '#### ARTIGO 69.º-B (Regime especial)',
  'texto regime',
  '#### SUBSECÇÃO I - Menores',
  '#### ARTIGO 70.º',
  'texto setenta',
  '## ANEXO',
  'texto anexo',
  ''
].join('\n')

// R: republication. Law part before the marker, Code part after it.
const R = [
  C,
  '##### ARTIGO 1.º',
  'corpo LEI_A1',
  '##### ARTIGO 3.º',
  'corpo LEI_A3',
  '##### ARTIGO 4.º (Republicação do Código)',
  'corpo quatro',
  '# Parte II — Republicação do Código de Teste',
  '### CAPÍTULO I',
  '##### ARTIGO 3.º',
  'corpo COD_A3',
  ''
].join('\n')

// R2: R with repeated and cited articles inside the law part.
const R2 = [
  C,
  '##### ARTIGO 1.º',
  'corpo LEI_A1',
  '##### ARTIGO 2.º (Alteração)',
  'corpo dois',
  '##### ARTIGO 19.º',
  'corpo LEI_Q19',
  '##### ARTIGO 3.º',
  'corpo LEI_A3',
  '##### ARTIGO 3.º',
  'corpo LEI_A3_REPETIDO',
  '##### ARTIGO 4.º (Republicação do Código)',
  'corpo quatro',
  '# Parte II — Republicação do Código de Teste',
  '### CAPÍTULO I',
  '##### ARTIGO 3.º',
  'corpo COD_A3',
  '##### ARTIGO 19.º',
  'corpo COD_A19',
  ''
].join('\n')

// A: approval law followed by the Code.
const A_LINES = [
  C,
  '## LEI QUE APROVA O CÓDIGO DE TESTE',
  '##### ARTIGO 1.º',
  'corpo LEI_A1',
  '##### ARTIGO 2.º',
  'corpo LEI_A2',
  '### CAPÍTULO I',
  '##### ARTIGO 1.º',
  'corpo COD_A1',
  '##### ARTIGO 2.º',
  'corpo COD_A2',
  ''
]
const A = A_LINES.join('\n')
// A1: A with a level 1 Code title before the chapter.
const A1 = [...A_LINES.slice(0, 6), '# CÓDIGO DE TESTE', ...A_LINES.slice(6)].join('\n')

// D: a deeper article title inside the cut of a shallower one.
const D = ['### ARTIGO 3.º', 'corpo tres', '#### ARTIGO 4.º', 'corpo quatro', '### ARTIGO 5.º', 'corpo cinco', ''].join('\n')

// L17: shape of lei_17_19 (amending law whose epigraph mentions the Code).
const L17 = [
  C,
  '## LEI QUE ALTERA A LEI QUE APROVA O CÓDIGO DE TESTE',
  '##### ARTIGO 1.º (Alteração da Lei n.º 1/26, que Aprova o Código de Teste)',
  'corpo L17_A1',
  '##### ARTIGO 2.º',
  'corpo dois',
  '##### ARTIGO 3.º',
  'corpo tres',
  '##### ARTIGO 4.º',
  'corpo quatro',
  ''
].join('\n')
const L17b = L17.replace('## LEI QUE ALTERA A LEI QUE APROVA O CÓDIGO DE TESTE\n', '')

function ref(key: string, target: ArticleRefTarget = 'none'): ParsedArticleRef {
  const [number, suffix] = key.split('-')
  return { key, number: Number(number), suffix: suffix ?? null, target }
}

function find(markdown: string, articleRef: ParsedArticleRef) {
  return findArticleExcerpt(markdown, articleRef)
}

function foundText(markdown: string, articleRef: ParsedArticleRef): string {
  const result = find(markdown, articleRef)
  expect(result.status).toBe('found')
  return result.status === 'found' ? result.text : ''
}

// ---------------------------------------------------------------------------
// S1-S3: parseArticleRef
// ---------------------------------------------------------------------------

describe('S1-S3 · parseArticleRef', () => {
  it('S1 · reads the article key from every supported spelling', () => {
    for (const text of [
      'Artigo 69.º-B',
      'artigo 69.º–B',
      'Artigo 69.°-b',
      'Artigo 69.o-B',
      'Artigo 69\\.º-B',
      `Artigo${NBSP}69.º-B`,
      'Código republicado, artigo 69.º - B',
      'Artigo 69.º - B (Regime)'
    ]) {
      expect(parseArticleRef(text), text).toMatchObject({ key: '69-B' })
    }
    for (const text of [
      'Artigo 1.º',
      'ARTIGO 1º',
      'Artigo 1. º',
      'Artigo 1.º, n.º 2, alínea a)',
      'n.º 2 do artigo 1.º',
      'alínea a) do n.º 1 do artigo 1.º'
    ]) {
      expect(parseArticleRef(text), text).toMatchObject({ key: '1', target: 'none' })
    }
    expect(parseArticleRef('Artigo 69.º-B')).toEqual({ key: '69-B', number: 69, suffix: 'B', target: 'none' })
    expect(parseArticleRef('Artigo 1.º')).toEqual({ key: '1', number: 1, suffix: null, target: 'none' })
    // The spaced suffix form is an epigraph here, not a suffix.
    expect(parseArticleRef('Artigo 12.º - A Comissão')).toMatchObject({ key: '12' })
  })

  it('S2 · refuses several articles, missing numbers and unsupported suffixes', () => {
    for (const text of [
      'Artigos 1.º e 2.º',
      'Artigo 185.º e 188.º',
      'Artigo 37.º a 42.º',
      'artigo 12.º, n.º 2, e artigo 13.º',
      'Artigo 12.º, n.º 1, e 13.º',
      'Pontos 22 e 23',
      'Artigo único',
      'Artigo 69.º-AA',
      'Artigo 69.º-A1',
      'artigo 19.º do Código, na redacção da Lei n.º 14/23'
    ]) {
      expect(parseArticleRef(text), text).toBeNull()
    }
  })

  it('S2 (derivado) · forms outside the grammar are unsupported, not the base article', () => {
    for (const text of [
      'Artigo 5.º e artigo 6',
      'Artigo 5.º e art. 6',
      'artigo 5.º do artigo anterior',
      'Artigo 5.º-É',
      'Artigo 5.ºA',
      'Artigo 12.º -A'
    ]) {
      expect(parseArticleRef(text), text).toBeNull()
    }
  })

  it('S2 (derivado) · a parenthesised remark about the wording keeps the article supported', () => {
    expect(parseArticleRef('Artigo 5.º (redacção actual)')).toMatchObject({ key: '5', target: 'none' })
  })

  it('S3 (derivado) · a reference naming both the Code and a law is unsupported', () => {
    expect(parseArticleRef('Artigo 3.º do Código aprovado pela Lei n.º 7/19')).toBeNull()
    expect(parseArticleRef('artigo 19.º do Código, na redacção da Lei n.º 14/23')).toBeNull()
  })

  it('S3 · derives the qualifier target', () => {
    const cases: Array<[string, ArticleRefTarget]> = [
      ['Lei n.º 14/23, artigo 3.º', 'law'],
      ['Código do IVA, artigo 3.º', 'code'],
      ['Código republicado, artigo 3.º', 'republished'],
      ['Artigo 3.º da republicação do Código', 'republished'],
      ['Código republicado pela Lei n.º 14/23, artigo 3.º', 'republished'],
      ['Artigo 19.º do Código originário', 'original'],
      ['Artigo 3.º', 'none']
    ]
    for (const [text, target] of cases) {
      expect(parseArticleRef(text), text).toMatchObject({ target })
    }
  })
})

// ---------------------------------------------------------------------------
// S4-S14, S37, S38: findArticleExcerpt
// ---------------------------------------------------------------------------

describe('S4-S14, S37, S38 · findArticleExcerpt', () => {
  it('S4 · cuts the article from its title, cleaned of comments, images and metadata', () => {
    const result = find(F, ref('1'))
    expect(result).toMatchObject({ status: 'found', key: '1', truncated: false })
    const text = result.status === 'found' ? result.text : ''
    expect(text.startsWith('#### ARTIGO 1.º')).toBe(true)
    expect(text).toContain('##### (Âmbito)')
    expect(text).toContain('SENTINELA_A1')
    expect(text).toContain('Continuação do artigo um.')
    for (const forbidden of ['ARTIGO 2.º', '<!--', 'raw/secret', '![', '/y.png', '[r]:']) {
      expect(text, forbidden).not.toContain(forbidden)
    }
    expect(foundText('#### ARTIGO 1.º\n<img src="/z.png" alt="selo">\ncorpo um\n', ref('1'))).not.toContain('<img')
  })

  it('S4 (derivado) · preparation stays linear on hostile input', () => {
    const tail = '#### ARTIGO 1.º\ncorpo\n'
    const inputs = {
      comments: `${'<!-- x\n'.repeat(30_000)}${tail}`,
      images: `${'![a](b)\n'.repeat(60_000)}${tail}`,
      tags: `${'<img a>\n'.repeat(60_000)}${tail}`,
      openImages: `${'![a](\n'.repeat(60_000)}${tail}`,
      oneLineBrackets: `${'![a'.repeat(500_000)}\n${tail}`,
      oneLineImages: `${'![a]('.repeat(200_000)}\n${tail}`
    }
    for (const [name, markdown] of Object.entries(inputs)) {
      const started = performance.now()
      const result = find(markdown, ref('1'))
      const elapsed = performance.now() - started
      expect(result.status, name).toBe('found')
      expect(elapsed, name).toBeLessThan(1000)
    }
  })

  it('S5 · page headers in the middle do not end the article; the next title of same or lower level does', () => {
    const two = foundText(F, ref('2'))
    expect(two).toContain('SENTINELA_A2_FIM')
    expect(two).not.toContain('ARTIGO 3.º')
    expect(two).not.toContain('DIÁRIO DA REPÚBLICA')
    const four = foundText(F, ref('4'))
    expect(four).toContain('texto quatro')
    expect(four).not.toContain('CAPÍTULO II')
  })

  it('S6 · recognises article titles with decoration and never mixes numbers or suffixes', () => {
    const one = foundText(F, ref('1'))
    expect(one).not.toContain('(Dez)')
    expect(foundText(F, ref('10'))).toContain('(Dez)')
    expect(foundText(F, ref('69-B'))).toContain('(Regime especial)')
    const sixtyNine = foundText(F, ref('69'))
    expect(sixtyNine).toContain('(Base)')
    expect(sixtyNine).not.toContain('ARTIGO 69.º-B')
    expect(foundText(F, ref('5'))).toContain('ARTIGO 5.º - Disposições')
    expect(foundText(F, ref('6'))).toContain('texto seis')
    expect(foundText(F, ref('7'))).toContain('texto sete')
    expect(foundText(F, ref('12'))).toContain('ARTIGO 12.º - A Comissão')
    expect(find(F, ref('12-A')).status).toBe('not_found')
  })

  it('S7 · stops at the next title, runs to the end of file, keeps epigraphs and flags empty bodies', () => {
    expect(foundText(F, ref('69-B'))).not.toContain('SUBSECÇÃO')
    expect(foundText(F, ref('70'))).not.toContain('ANEXO')
    const last = foundText('# TESTE\n#### ARTIGO 1.º\ncorpo um\nfim do ficheiro', ref('1'))
    expect(last).toContain('fim do ficheiro')
    const eight = foundText(F, ref('8'))
    expect(eight).toContain('(Epígrafe)')
    expect(eight).toContain('texto oito')
    expect(find(F, ref('9')).status).toBe('structure_unknown')
  })

  it('S8 · a deeper article title inside the cut makes the reference ambiguous', () => {
    expect(find(D, ref('3')).status).toBe('ambiguous')
  })

  it('S9 · cuts long articles at a line break, a code point count, and never splits a surrogate pair', () => {
    const three = find(F, ref('3'))
    expect(three.status).toBe('found')
    if (three.status === 'found') {
      expect(three.truncated).toBe(true)
      const length = [...three.text].length
      expect(length).toBeGreaterThanOrEqual(6000)
      expect(length).toBeLessThanOrEqual(8000)
      expect(three.text.split('\n').slice(1).every((line) => line === 'A'.repeat(100))).toBe(true)
    }

    const huge = find(`#### ARTIGO 1.º\n${'B'.repeat(9000)}\n`, ref('1'))
    expect(huge).toMatchObject({ status: 'found', truncated: true })
    expect(huge.status === 'found' ? [...huge.text].length : 0).toBe(8000)

    const emoji = find(`#### ARTIGO 1.º\n${'B'.repeat(7983)}😀${'B'.repeat(1000)}\n`, ref('1'))
    expect(emoji).toMatchObject({ status: 'found', truncated: true })
    if (emoji.status === 'found') {
      expect([...emoji.text].length).toBe(8000)
      expect(emoji.text.endsWith('😀')).toBe(true)
      expect(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(emoji.text)).toBe(false)
    }

    // A hard cut leaves no trailing spaces.
    const spaced = find(`#### ARTIGO 1.º\n${'B'.repeat(7000)}${' '.repeat(1500)}${'C'.repeat(10)}\n`, ref('1'))
    expect(spaced).toMatchObject({ status: 'found', truncated: true })
    expect(spaced.status === 'found' ? spaced.text.endsWith('B') : false).toBe(true)

    // The limit counts the prepared text: comments do not count.
    const commented = find(`#### ARTIGO 1.º\n${'D'.repeat(5000)}<!-- ${'x'.repeat(6000)} -->${'E'.repeat(2000)}\n`, ref('1'))
    expect(commented).toMatchObject({ status: 'found', truncated: false })
    expect(commented.status === 'found' ? commented.text : '').not.toContain('<!--')

    const exact = find(`#### ARTIGO 1.º\n${'C'.repeat(7984)}\n\n\n`, ref('1'))
    expect(exact).toMatchObject({ status: 'found', truncated: false })
    expect(exact.status === 'found' ? [...exact.text].length : 0).toBe(8000)
  })

  it('S10 · handles CRLF, BOM, code fences, indentation and unterminated comments', () => {
    const crlf = `﻿${F.replace(/\n/g, '\r\n')}`
    for (const key of ['1', '2', '5', '10']) {
      expect(find(crlf, ref(key)).status, key).toBe('found')
      expect(find(crlf, ref(key)), key).toEqual(find(F, ref(key)))
    }
    expect(find('```\n#### ARTIGO 7.º\ncorpo\n```\n', ref('7')).status).toBe('not_found')
    expect(find('   #### ARTIGO 7.º\ncorpo sete\n', ref('7')).status).toBe('found')
    expect(find('    #### ARTIGO 7.º\ncorpo sete\n', ref('7')).status).toBe('not_found')
    expect(find('texto <!-- sem fim\n#### ARTIGO 2.º\ncorpo dois\n', ref('2')).status).toBe('found')
  })

  it('S11 · unknown articles and paragraph lines are not found', () => {
    expect(find(F, ref('999')).status).toBe('not_found')
    expect(find('# TESTE\nartigo 7.º do corpo\ncontinua\n', ref('7')).status).toBe('not_found')
  })

  it('S12 · republication: the law part and the Code part are told apart', () => {
    const lawThree = foundText(R, ref('3', 'law'))
    expect(lawThree.startsWith('##### ARTIGO 3.º')).toBe(true)
    expect(lawThree).toContain('LEI_A3')
    expect(lawThree).not.toContain('COD_')
    for (const target of ['republished', 'code', 'none'] as const) {
      const codeThree = foundText(R, ref('3', target))
      expect(codeThree.startsWith('##### ARTIGO 3.º'), target).toBe(true)
      expect(codeThree, target).toContain('COD_A3')
      expect(codeThree, target).not.toContain('LEI_')
    }
    expect(find(R, ref('3', 'original')).status).toBe('structure_unknown')
    expect(find(R, ref('1', 'republished')).status).toBe('not_found')
    expect(foundText(R, ref('1'))).toContain('LEI_A1')
    expect(foundText(R, ref('1', 'law'))).toContain('LEI_A1')
    expect(foundText(R, ref('4', 'law'))).not.toContain('Parte II')

    expect(foundText(R2, ref('19', 'law'))).toContain('LEI_Q19')
    expect(foundText(R2, ref('19'))).toContain('COD_A19')
    expect(find(R2, ref('3', 'law')).status).toBe('ambiguous')
  })

  it('S13 · approval: the law part ends where the Code starts', () => {
    for (const target of ['none', 'code', 'original'] as const) {
      const code = foundText(A, ref('2', target))
      expect(code.startsWith('##### ARTIGO 2.º'), target).toBe(true)
      expect(code, target).toContain('COD_A2')
      expect(code, target).not.toContain('LEI_')
    }
    const law = foundText(A, ref('2', 'law'))
    expect(law).toContain('LEI_A2')
    expect(law).not.toContain('CAPÍTULO I')
    expect(law).not.toContain('COD_')
    expect(find(A, ref('2', 'republished')).status).toBe('structure_unknown')
    expect(foundText(A1, ref('2'))).toContain('COD_A2')
  })

  it('S13 (derivado) · the part boundary ends the cut of a law article', () => {
    // Law articles at level 3, the Code starting at a level 4 chapter: only the boundary can end the cut.
    const boundary = [
      '## LEI QUE APROVA O CÓDIGO DE TESTE',
      '### ARTIGO 1.º',
      'corpo LEI_B1',
      '### ARTIGO 2.º',
      'corpo LEI_B2',
      '#### CAPÍTULO I',
      '##### ARTIGO 1.º',
      'corpo COD_B1',
      '##### ARTIGO 2.º',
      'corpo COD_B2',
      ''
    ].join('\n')
    const law = foundText(boundary, ref('2', 'law'))
    expect(law).toContain('LEI_B2')
    expect(law).not.toContain('CAPÍTULO I')
    expect(law).not.toContain('COD_B2')
    expect(foundText(boundary, ref('2', 'code'))).toContain('COD_B2')
  })

  it('S14 · repeated articles without a determined structure are structure_unknown', () => {
    const twoRepublications = [
      '# LEI DE TESTE',
      '##### ARTIGO 1.º',
      'corpo um',
      '# Parte I — Republicação A',
      '##### ARTIGO 2.º',
      'corpo dois',
      '# Parte II — Republicação B',
      '##### ARTIGO 1.º',
      'corpo um bis',
      ''
    ].join('\n')
    expect(find(twoRepublications, ref('1')).status).toBe('structure_unknown')

    const approvalWithoutBoundary = [
      '## LEI QUE APROVA O CÓDIGO DE TESTE',
      '##### ARTIGO 1.º',
      'corpo um',
      '##### ARTIGO 1.º',
      'corpo um bis',
      ''
    ].join('\n')
    expect(find(approvalWithoutBoundary, ref('1')).status).toBe('structure_unknown')

    const noMarkers = ['# TESTE', '#### ARTIGO 12.º', 'corpo', '#### ARTIGO 12.º', 'corpo bis', ''].join('\n')
    expect(find(noMarkers, ref('12')).status).toBe('structure_unknown')
  })

  it('S37 · without markers the qualifier is ignored and the single article opens', () => {
    for (const target of ['law', 'code', 'republished'] as const) {
      expect(foundText(F, ref('1', target)), target).toContain('SENTINELA_A1')
    }
  })

  it('S38 · the lei_17_19 shape: an article title is never a marker', () => {
    expect(foundText(L17, ref('2', 'law'))).toContain('corpo dois')
    expect(foundText(L17, ref('2'))).toContain('corpo dois')
    expect(find(L17, ref('2', 'code')).status).toBe('structure_unknown')
    const one = foundText(L17, ref('1'))
    expect(one.startsWith('##### ARTIGO 1.º (Alteração da Lei n.º 1/26, que Aprova o Código de Teste)')).toBe(true)
    expect(one).toContain('L17_A1')
    expect(foundText(L17b, ref('2', 'code'))).toContain('corpo dois')
  })
})

// ---------------------------------------------------------------------------
// Endpoint harness
// ---------------------------------------------------------------------------

interface CapturedError {
  statusCode: number | undefined
  statusMessage: string | undefined
  message: string
  data: unknown
}

interface Harness {
  dataDir: string
  /** Every error h3 handled, as the framework sees it (production adds the message to the body). */
  errors: CapturedError[]
  fetchApp: (request: Request, env?: Record<string, string | undefined>) => Promise<Response>
}

const DEFAULT_RAW = 'lgt.original.md'

function validSpecialist(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    name: 'Legislação de Teste',
    description: 'Especialista de teste.',
    wiki_type: 'legislation-regulatory' as const,
    system_prompt: 'Answer only from this specialist wiki.',
    citations_required: true,
    streaming_enabled: true,
    ...extra
  }
}

async function newHarness(): Promise<Harness> {
  resetSpecialistRegistryForTests()
  resetSourceExcerptCacheForTests()
  const dataDir = await mkdtemp(join(tmpdir(), 'ujimu-source-excerpt-'))
  tempDirs.push(dataDir)
  const errors: CapturedError[] = []
  const app = createApp({
    onError: (error) => {
      errors.push({ statusCode: error.statusCode, statusMessage: error.statusMessage, message: error.message, data: error.data })
    }
  })
  const router = createRouter()
  router.get('/api/specialists/:id/source-excerpt', sourceExcerptHandler)
  app.use(router)
  const handler = toWebHandler(app)

  return {
    dataDir,
    errors,
    fetchApp: (request, env = {}) => withEnv({
      UJIMU_DATA_DIR: dataDir,
      UJIMU_DB_PATH: join(dataDir, 'db', 'ujimu.sqlite'),
      UJIMU_SESSION_SECRET: SESSION_SECRET,
      UJIMU_ADMIN_CONTACTS: '',
      UJIMU_COMPANIES_ENABLED: 'true',
      ...env
    }, () => handler(request))
  }
}

async function addSpecialist(
  harness: Harness,
  id = 'laboral',
  extra: Record<string, unknown> = {}
): Promise<SpecialistRuntime> {
  const specialist = await createSpecialist(validSpecialist(id, extra), { dataDir: harness.dataDir })
  // The handler loads the registry from disk, as in production.
  resetSpecialistRegistryForTests()
  return specialist
}

interface AddSourceOptions {
  rawPath?: string
  /** Markdown of converted/<rawPath>.md; null leaves the converted file out. */
  converted?: string | null
  title?: string
  sourceTitle?: string
  status?: 'ingested' | 'pending'
  citations?: IngestionCitationState[] | null
}

async function addSource(specialist: SpecialistRuntime, options: AddSourceOptions = {}): Promise<string> {
  const rawPath = options.rawPath ?? DEFAULT_RAW
  const convertedPath = join(specialist.paths.converted, `${rawPath}.md`)
  if (options.converted !== null) {
    await mkdir(join(convertedPath, '..'), { recursive: true })
    await writeFile(convertedPath, options.converted ?? F)
  }

  const status = options.status ?? 'ingested'
  const citations = options.citations === undefined
    ? [{ source_file: `raw/${rawPath}`, source_title: options.sourceTitle ?? 'Lei Geral do Trabalho', article_refs: ['Artigo 1.º'] }]
    : options.citations ?? []
  const record: IngestionSourceRecord = {
    source_id: `src-${rawPath}`,
    specialist_id: specialist.id,
    raw_path: rawPath,
    checksum: 'checksum',
    status,
    title: options.title ?? 'Título da fonte',
    article_refs: [],
    detected_at: '2026-12-01T10:00:00.000Z',
    updated_at: '2026-12-01T10:00:00.000Z',
    ingestion: {
      status,
      source_path: rawPath,
      citations,
      wiki_pages: ['lgt.md']
    }
  }
  const state = await readIngestionState(specialist.paths.ingestState)
  state.sources[rawPath] = record
  await writeIngestionState(specialist.paths.ingestState, state)
  return convertedPath
}

function excerptUrl(query: { id?: string; sourceFile?: string; articleRef?: string }): string {
  const parameters = new URLSearchParams()
  if (query.sourceFile !== undefined) parameters.set('sourceFile', query.sourceFile)
  if (query.articleRef !== undefined) parameters.set('articleRef', query.articleRef)
  return `http://local/api/specialists/${query.id ?? 'laboral'}/source-excerpt?${parameters.toString()}`
}

function getExcerpt(
  harness: Harness,
  query: { id?: string; sourceFile?: string; articleRef?: string },
  init: { headers?: Headers; env?: Record<string, string | undefined> } = {}
): Promise<Response> {
  return harness.fetchApp(new Request(excerptUrl(query), { headers: init.headers }), init.env)
}

function getDefault(harness: Harness, init: { headers?: Headers; env?: Record<string, string | undefined> } = {}): Promise<Response> {
  return getExcerpt(harness, { sourceFile: `raw/${DEFAULT_RAW}`, articleRef: 'Artigo 1.º' }, init)
}

function spyLogs() {
  return {
    warn: vi.spyOn(console, 'warn').mockImplementation(() => undefined),
    error: vi.spyOn(console, 'error').mockImplementation(() => undefined)
  }
}

// The whole error must be the same for every cause: status, message and no data.
async function expectUniform404(harness: Harness, response: Response): Promise<string> {
  expect(response.status).toBe(404)
  const raw = await response.text()
  const { stack: _stack, url: _url, ...body } = JSON.parse(raw) as Record<string, unknown>
  expect(body).toEqual({ statusCode: 404, statusMessage: UNIFORM_404 })
  expect(response.headers.get('content-type')).toContain('application/json')
  expect(harness.errors.at(-1)).toEqual({
    statusCode: 404,
    statusMessage: UNIFORM_404,
    message: UNIFORM_404,
    data: undefined
  })
  return raw
}

function expectNoLogs(logs: ReturnType<typeof spyLogs>): void {
  expect(logs.warn).not.toHaveBeenCalled()
  expect(logs.error).not.toHaveBeenCalled()
}

function logCodes(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((call) => {
    expect(call).toHaveLength(2)
    expect(call[0]).toBe(LOG_MESSAGE)
    return (call[1] as { code: string }).code
  })
}

async function openDatabase(dataDir: string): Promise<DatabaseSync> {
  return initializeDatabase({ dataDir, dbPath: join(dataDir, 'db', 'ujimu.sqlite') })
}

async function seedUser(dataDir: string, userId: string, email: string): Promise<void> {
  const database = await openDatabase(dataDir)
  database.prepare('INSERT INTO users (id, created_at) VALUES (?, ?)').run(userId, new Date().toISOString())
  database
    .prepare('INSERT INTO user_identities (id, user_id, channel, contact, verified_at) VALUES (?, ?, ?, ?, ?)')
    .run(`${userId}-identity`, userId, 'email', email, new Date().toISOString())
  database.close()
}

async function seedCompany(dataDir: string, memberEmail: string): Promise<string> {
  const database = await openDatabase(dataDir)
  const company = createCompany(database, {
    nif: '500000001',
    name: 'Empresa de Teste',
    phone: '+244923000000',
    address: 'Rua Principal'
  })
  const day = 24 * 60 * 60 * 1000
  upsertCorporateSubscription(database, {
    companyId: company.id,
    seats: 10,
    currentPeriodStart: new Date(Date.now() - day).toISOString(),
    currentPeriodEnd: new Date(Date.now() + 365 * day).toISOString()
  })
  replaceCompanyMemberships(database, { companyId: company.id, admins: [memberEmail], members: [] })
  database.close()
  return company.id
}

async function activateCompany(dataDir: string, userId: string, companyId: string): Promise<void> {
  const database = await openDatabase(dataDir)
  setActiveCompanyForUser(database, { userId, companyId })
  database.close()
}

function sessionHeaders(userId: string): Headers {
  return new Headers({
    cookie: `ujimu_session=${createSessionToken(userId, { sessionSecret: SESSION_SECRET })}`
  })
}

async function withEnv<T>(env: Record<string, string | undefined>, action: () => Promise<T>): Promise<T> {
  const previous = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(env)) {
    previous.set(key, process.env[key])
    if (value === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = value
    }
  }

  try {
    return await action()
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
  }
}

// ---------------------------------------------------------------------------
// S15-S22: success and security
// ---------------------------------------------------------------------------

describe('S15-S22 · endpoint: success and security', () => {
  it('S15 · an anonymous visitor opens a cited article of a usable source', async () => {
    const harness = await newHarness()
    const specialist = await addSpecialist(harness)
    await addSource(specialist)

    const response = await harness.fetchApp(new Request(
      'http://local/api/specialists/laboral/source-excerpt?sourceFile=raw%2Flgt.original.md&articleRef=Artigo%201.%C2%BA'
    ))
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    const raw = await response.text()
    const body = JSON.parse(raw) as { excerpt: Record<string, unknown> }
    // The 200 body is a frozen contract for slice 84: exactly these fields.
    expect(Object.keys(body)).toEqual(['excerpt'])
    expect(Object.keys(body.excerpt).sort()).toEqual(['article', 'articleRef', 'sourceFile', 'sourceTitle', 'text', 'truncated'])
    expect(body.excerpt).toMatchObject({
      sourceTitle: 'Lei Geral do Trabalho',
      sourceFile: 'raw/lgt.original.md',
      article: '1',
      articleRef: 'Artigo 1.º',
      truncated: false
    })
    expect(String(body.excerpt.text)).toContain('SENTINELA_A1')
    expect(raw).not.toContain('converted')
    expect(raw).not.toContain(harness.dataDir)
    expect(raw).not.toContain('raw/secret')
  })

  it('S15 · sourceTitle is the first citation of the source file, else the source title', async () => {
    const harness = await newHarness()
    const specialist = await addSpecialist(harness)
    await addSource(specialist, {
      title: 'Título da fonte',
      citations: [
        { source_file: 'raw/outra.md', source_title: 'Outra', article_refs: [] },
        { source_file: `raw/${DEFAULT_RAW}`, source_title: 'Primeira', article_refs: ['Artigo 1.º'] },
        { source_file: `raw/${DEFAULT_RAW}`, source_title: 'Segunda', article_refs: ['Artigo 2.º'] }
      ]
    })
    await addSource(specialist, {
      rawPath: 'sem-citacao.original.md',
      title: 'Título da fonte sem citação',
      citations: [{ source_file: 'raw/outra.md', source_title: 'Outra', article_refs: [] }]
    })

    const first = await (await getDefault(harness)).json() as { excerpt: { sourceTitle: string } }
    expect(first.excerpt.sourceTitle).toBe('Primeira')
    const fallback = await (await getExcerpt(harness, { sourceFile: 'raw/sem-citacao.original.md', articleRef: 'Artigo 1.º' })).json() as { excerpt: { sourceTitle: string } }
    expect(fallback.excerpt.sourceTitle).toBe('Título da fonte sem citação')
  })

  it('S16 · the requested name is compared after NFC and answered in NFC', async () => {
    const harness = await newHarness()
    const specialist = await addSpecialist(harness)
    const rawPath = 'código.original.md'.normalize('NFC')
    await addSource(specialist, {
      rawPath,
      citations: [{ source_file: `raw/${rawPath}`, source_title: 'Código de Teste', article_refs: ['Artigo 1.º'] }]
    })

    const response = await getExcerpt(harness, { sourceFile: `raw/${rawPath.normalize('NFD')}`, articleRef: 'Artigo 1.º' })
    expect(response.status).toBe(200)
    const body = await response.json() as { excerpt: { sourceFile: string } }
    expect(body.excerpt.sourceFile).toBe(`raw/${rawPath}`)
    expect(body.excerpt.sourceFile).toBe(body.excerpt.sourceFile.normalize('NFC'))
  })

  it('S17 · free paths and traversal attempts are the uniform 404, silent, and never reach files outside', async () => {
    const logs = spyLogs()
    const harness = await newHarness()
    const specialist = await addSpecialist(harness)
    await addSource(specialist)
    const secret = '#### ARTIGO 1.º\nSENTINELA_FORA\n'
    // Planted both at the literal paths and at the .md-mapped converted targets.
    await mkdir(join(harness.dataDir, 'specialties', 'outside'), { recursive: true })
    for (const name of ['secret.md', 'secret.md.md']) {
      await writeFile(join(harness.dataDir, 'specialties', 'outside', name), secret)
      await mkdir(join(harness.dataDir, 'outside'), { recursive: true })
      await writeFile(join(harness.dataDir, 'outside', name), secret)
    }
    await writeFile(join(specialist.paths.wiki, 'index.md'), secret)
    await writeFile(join(specialist.paths.wiki, 'index.md.md'), secret)
    await writeFile(join(specialist.paths.ingest, 'state.json.md'), secret)

    const attempts = [
      'raw/../ingest/state.json',
      'raw/../../outside/secret.md',
      '../converted/lgt.original.md.md',
      '/etc/passwd',
      'raw/lgt.original.md/../../wiki/index.md'
    ]
    for (const sourceFile of attempts) {
      const response = await getExcerpt(harness, { sourceFile, articleRef: 'Artigo 1.º' })
      expect(await expectUniform404(harness, response), sourceFile).not.toContain('SENTINELA_FORA')
    }

    const encoded = await harness.fetchApp(new Request(
      'http://local/api/specialists/laboral/source-excerpt?sourceFile=raw%2F..%2F..%2Foutside%2Fsecret.md&articleRef=Artigo%201.%C2%BA'
    ))
    expect(await expectUniform404(harness, encoded)).not.toContain('SENTINELA_FORA')
    // The manifest comes before the path: no containment warning either.
    expectNoLogs(logs)
  })

  it('S18 · a raw_path that escapes converted/ is the uniform 404 with one warning carrying only the code', async () => {
    // plant: whether a file exists at the escaped target. Rejected lexically, it is not needed.
    for (const { rawPath, plant } of [
      { rawPath: '../../outside/secret.md', plant: true },
      { rawPath: '../../outside/secret.md', plant: false },
      { rawPath: 'a\u0000b.md', plant: true }
    ]) {
      const logs = spyLogs()
      const harness = await newHarness()
      const specialist = await addSpecialist(harness)
      if (plant) {
        await mkdir(join(harness.dataDir, 'specialties', 'outside'), { recursive: true })
        await writeFile(join(harness.dataDir, 'specialties', 'outside', 'secret.md.md'), '#### ARTIGO 1.º\nSENTINELA_FORA\n')
      }
      await addSource(specialist, {
        rawPath,
        converted: null,
        citations: [{ source_file: `raw/${rawPath}`, source_title: 'Fora', article_refs: ['Artigo 1.º'] }]
      })

      const response = await getExcerpt(harness, { sourceFile: `raw/${rawPath}`, articleRef: 'Artigo 1.º' })
      expect(await expectUniform404(harness, response)).not.toContain('SENTINELA_FORA')
      expect(logCodes(logs.warn), `${rawPath} ${plant}`).toEqual(['SOURCE_EXCERPT_PATH_OUTSIDE'])
      expect(logs.warn).toHaveBeenCalledWith(LOG_MESSAGE, { code: 'SOURCE_EXCERPT_PATH_OUTSIDE' })
      expect(logs.error).not.toHaveBeenCalled()
      logs.warn.mockRestore()
      logs.error.mockRestore()
    }
  })

  it('S18 · a converted directory or file linked outside converted/ is the uniform 404 with the path warning', async () => {
    const logs = spyLogs()
    const harness = await newHarness()
    const specialist = await addSpecialist(harness)
    const outside = join(harness.dataDir, 'outside')
    await mkdir(outside, { recursive: true })
    await writeFile(join(outside, 'x.md.md'), '#### ARTIGO 1.º\nSENTINELA_FORA\n')
    await writeFile(join(outside, 'secret.md'), '#### ARTIGO 1.º\nSENTINELA_FORA\n')
    await symlink(outside, join(specialist.paths.converted, 'sub'))
    await addSource(specialist, {
      rawPath: 'sub/x.md',
      converted: null,
      citations: [{ source_file: 'raw/sub/x.md', source_title: 'Ligada', article_refs: ['Artigo 1.º'] }]
    })
    await symlink(join(outside, 'secret.md'), join(specialist.paths.converted, `${DEFAULT_RAW}.md`))
    await addSource(specialist, { converted: null })

    for (const sourceFile of ['raw/sub/x.md', `raw/${DEFAULT_RAW}`]) {
      logs.warn.mockClear()
      const response = await getExcerpt(harness, { sourceFile, articleRef: 'Artigo 1.º' })
      expect(await expectUniform404(harness, response), sourceFile).not.toContain('SENTINELA_FORA')
      expect(logCodes(logs.warn), sourceFile).toEqual(['SOURCE_EXCERPT_PATH_OUTSIDE'])
    }
    expect(logs.error).not.toHaveBeenCalled()
  })

  it('S18 · a converted directory that is itself a link to another volume still opens', async () => {
    const harness = await newHarness()
    const specialist = await addSpecialist(harness)
    const volume = join(harness.dataDir, 'other-volume')
    await mkdir(volume, { recursive: true })
    await writeFile(join(volume, `${DEFAULT_RAW}.md`), F)
    await rm(specialist.paths.converted, { recursive: true, force: true })
    await symlink(volume, specialist.paths.converted)
    await addSource(specialist, { converted: null })

    const response = await getDefault(harness)
    expect(response.status).toBe(200)
    expect(JSON.stringify(await response.json())).toContain('SENTINELA_A1')
  })

  it('S19 · with the converted file missing the raw file is never a fallback', async () => {
    const logs = spyLogs()
    const harness = await newHarness()
    const specialist = await addSpecialist(harness)
    await addSource(specialist, { converted: null })
    await writeFile(join(specialist.paths.raw, DEFAULT_RAW), '#### ARTIGO 1.º\nSENTINELA_RAW\n')

    for (const sourceFile of [`raw/${DEFAULT_RAW}`, DEFAULT_RAW, `converted/${DEFAULT_RAW}.md`]) {
      const response = await getExcerpt(harness, { sourceFile, articleRef: 'Artigo 1.º' })
      expect(await expectUniform404(harness, response), sourceFile).not.toContain('SENTINELA_RAW')
    }
    expectNoLogs(logs)
  })

  it('S20 · wiki pages are never served', async () => {
    const logs = spyLogs()
    const harness = await newHarness()
    const specialist = await addSpecialist(harness)
    await addSource(specialist)
    await writeFile(join(specialist.paths.wiki, 'lgt.md'), '#### ARTIGO 1.º\nSENTINELA_WIKI\n')
    await writeFile(join(specialist.paths.wiki, 'lgt.md.md'), '#### ARTIGO 1.º\nSENTINELA_WIKI\n')

    const response = await getExcerpt(harness, { sourceFile: 'wiki/lgt.md', articleRef: 'Artigo 1.º' })
    expect(await expectUniform404(harness, response)).not.toContain('SENTINELA_WIKI')
    expectNoLogs(logs)
  })

  it('S21 · only sources of the manifest that are usable are served', async () => {
    const logs = spyLogs()
    const harness = await newHarness()
    const specialist = await addSpecialist(harness)
    await addSource(specialist)
    await mkdir(specialist.paths.raw, { recursive: true })
    // On disk only: no state entry.
    await writeFile(join(specialist.paths.converted, 'extra.original.md.md'), F)
    // In the state as pending.
    await addSource(specialist, { rawPath: 'pendente.original.md', status: 'pending' })
    // Ingested without citations.
    await addSource(specialist, { rawPath: 'semcitacoes.original.md', citations: null })

    for (const name of ['extra.original.md', 'pendente.original.md', 'semcitacoes.original.md']) {
      const response = await getExcerpt(harness, { sourceFile: `raw/${name}`, articleRef: 'Artigo 1.º' })
      expect(await expectUniform404(harness, response), name).not.toContain('SENTINELA_A1')
    }
    expectNoLogs(logs)
  })

  it('S22 · a source of one specialist is not served by another', async () => {
    const logs = spyLogs()
    const harness = await newHarness()
    const laboral = await addSpecialist(harness, 'laboral')
    const iva = await addSpecialist(harness, 'iva')
    await addSource(laboral)
    await addSource(iva, { rawPath: 'civa.original.md', sourceTitle: 'Código do IVA' })

    await expectUniform404(harness, await getExcerpt(harness, { id: 'laboral', sourceFile: 'raw/civa.original.md', articleRef: 'Artigo 1.º' }))
    await expectUniform404(harness, await getExcerpt(harness, { id: 'iva', sourceFile: `raw/${DEFAULT_RAW}`, articleRef: 'Artigo 1.º' }))
    expectNoLogs(logs)
  })
})

// ---------------------------------------------------------------------------
// S23-S32, S39: access, failures, limits, logs and cache
// ---------------------------------------------------------------------------

describe('S23-S32, S39 · endpoint: access, failures, limits, logs and cache', () => {
  async function companyHarness(): Promise<{ harness: Harness; companyId: string }> {
    const harness = await newHarness()
    await seedUser(harness.dataDir, 'other-user', 'other@example.com')
    await seedUser(harness.dataDir, 'member-user', 'member@example.com')
    const companyId = await seedCompany(harness.dataDir, 'member@example.com')
    const specialist = await addSpecialist(harness, 'laboral', { company_id: companyId })
    await addSource(specialist)
    return { harness, companyId }
  }

  it('S23 · a company specialist is closed to anonymous, other users and members without an active company', async () => {
    const { harness } = await companyHarness()

    await expectUniform404(harness, await getDefault(harness))
    await expectUniform404(harness, await getDefault(harness, { headers: sessionHeaders('other-user') }))
    await expectUniform404(harness, await getDefault(harness, { headers: sessionHeaders('member-user') }))
  })

  it('S23 · a member with the company active opens the excerpt', async () => {
    const { harness, companyId } = await companyHarness()
    await activateCompany(harness.dataDir, 'member-user', companyId)

    const response = await getDefault(harness, { headers: sessionHeaders('member-user') })
    expect(response.status).toBe(200)
    expect(JSON.stringify(await response.json())).toContain('SENTINELA_A1')
  })

  it('S23 · with the companies flag off nobody opens a company specialist', async () => {
    const { harness, companyId } = await companyHarness()
    await activateCompany(harness.dataDir, 'member-user', companyId)

    const response = await getDefault(harness, {
      headers: sessionHeaders('member-user'),
      env: { UJIMU_COMPANIES_ENABLED: 'false' }
    })
    await expectUniform404(harness, response)
  })

  it('S24 · a suspended or unknown specialist is 404', async () => {
    const harness = await newHarness()
    const suspended = await addSpecialist(harness, 'laboral', { status: 'suspended' })
    await addSource(suspended)

    await expectUniform404(harness, await getDefault(harness))
    await expectUniform404(harness, await getExcerpt(harness, { id: 'inexistente', sourceFile: `raw/${DEFAULT_RAW}`, articleRef: 'Artigo 1.º' }))
  })

  it('S25 · every 404 is the same whole error, and only the coded causes log', async () => {
    const logs = spyLogs()
    const harness = await newHarness()
    const base = await addSpecialist(harness, 'laboral')
    await addSource(base)
    await writeFile(join(base.paths.wiki, 'lgt.md'), '#### ARTIGO 1.º\nSENTINELA_WIKI\n')

    const suspended = await addSpecialist(harness, 'suspensa', { status: 'suspended' })
    await addSource(suspended)
    const ambiguous = await addSpecialist(harness, 'ambigua')
    await addSource(ambiguous, { converted: D })
    const unknown = await addSpecialist(harness, 'indeterminada')
    await addSource(unknown, { converted: '# TESTE\n#### ARTIGO 1.º\ncorpo\n#### ARTIGO 1.º\ncorpo bis\n' })
    const broken = await addSpecialist(harness, 'quebrada')
    await writeFile(broken.paths.ingestState, '{ not json')
    const outside = await addSpecialist(harness, 'fora')
    await addSource(outside, {
      rawPath: '../../outside/secret.md',
      converted: null,
      citations: [{ source_file: 'raw/../../outside/secret.md', source_title: 'Fora', article_refs: ['Artigo 1.º'] }]
    })
    const missing = await addSpecialist(harness, 'semconvertida')
    await addSource(missing, { converted: null })
    const large = await addSpecialist(harness, 'grande')
    const largePath = await addSource(large)
    await truncate(largePath, MAX_BYTES + 1)
    const fifo = await addSpecialist(harness, 'fifo')
    const fifoPath = await addSource(fifo, { converted: null })
    execFileSync('mkfifo', [fifoPath])
    await addSource(await addSpecialist(harness, 'privada', { company_id: 'empresa-inexistente' }))
    const iva = await addSpecialist(harness, 'iva')
    await addSource(iva, { rawPath: 'civa.original.md' })
    const databaseFolder = join(harness.dataDir, 'db-folder')
    await mkdir(databaseFolder, { recursive: true })

    const source = `raw/${DEFAULT_RAW}`
    const requests: Array<{ id: string; sourceFile: string; articleRef: string; env?: Record<string, string> }> = [
      { id: 'laboral', sourceFile: 'raw/extra.original.md', articleRef: 'Artigo 1.º' },
      { id: 'laboral', sourceFile: 'wiki/lgt.md', articleRef: 'Artigo 1.º' },
      { id: 'laboral', sourceFile: 'raw/../../outside/secret.md', articleRef: 'Artigo 1.º' },
      { id: 'laboral', sourceFile: 'raw/civa.original.md', articleRef: 'Artigo 1.º' },
      { id: 'laboral', sourceFile: source, articleRef: 'Artigo 999.º' },
      { id: 'laboral', sourceFile: source, articleRef: 'Pontos 22 e 23' },
      { id: 'ambigua', sourceFile: source, articleRef: 'Artigo 3.º' },
      { id: 'indeterminada', sourceFile: source, articleRef: 'Artigo 1.º' },
      { id: 'semconvertida', sourceFile: source, articleRef: 'Artigo 1.º' },
      { id: 'inexistente', sourceFile: source, articleRef: 'Artigo 1.º' },
      { id: 'suspensa', sourceFile: source, articleRef: 'Artigo 1.º' },
      { id: 'privada', sourceFile: source, articleRef: 'Artigo 1.º' },
      // Coded causes, in this order.
      { id: 'fora', sourceFile: 'raw/../../outside/secret.md', articleRef: 'Artigo 1.º' },
      { id: 'grande', sourceFile: source, articleRef: 'Artigo 1.º' },
      { id: 'quebrada', sourceFile: source, articleRef: 'Artigo 1.º' },
      { id: 'laboral', sourceFile: source, articleRef: 'Artigo 1.º', env: { UJIMU_DB_PATH: databaseFolder } },
      { id: 'fifo', sourceFile: source, articleRef: 'Artigo 1.º' }
    ]
    const bodies: unknown[] = []
    for (const request of requests) {
      const response = await getExcerpt(harness, request, { env: request.env })
      expect(response.headers.get('cache-control') ?? '', request.id).not.toContain('no-store')
      await expectUniform404(harness, response.clone())
      bodies.push({ ...(await response.json() as Record<string, unknown>), stack: undefined })
    }
    for (const body of bodies) expect(body).toEqual(bodies[0])
    expect(harness.errors).toHaveLength(requests.length)
    for (const error of harness.errors) expect(error).toEqual(harness.errors[0])

    expect(logCodes(logs.warn)).toEqual(['SOURCE_EXCERPT_PATH_OUTSIDE', 'SOURCE_EXCERPT_TOO_LARGE'])
    expect(logCodes(logs.error)).toEqual([
      'SOURCE_EXCERPT_STATE_FAILED',
      'SOURCE_EXCERPT_ACCESS_FAILED',
      'SOURCE_EXCERPT_READ_FAILED'
    ])
  })

  it('S26 · a malformed request is 400 INVALID_SOURCE_EXCERPT_REQUEST', async () => {
    const harness = await newHarness()
    const specialist = await addSpecialist(harness)
    await addSource(specialist)
    const base = 'http://local/api/specialists/laboral/source-excerpt'
    const urls = [
      `${base}?sourceFile=raw%2Flgt.original.md`,
      `${base}?articleRef=Artigo%201.%C2%BA`,
      `${base}?sourceFile=raw%2Flgt.original.md&sourceFile=raw%2Flgt.original.md&articleRef=Artigo%201.%C2%BA`,
      `${base}?sourceFile=raw%2Flgt.original.md&articleRef=Artigo%201.%C2%BA&articleRef=Artigo%201.%C2%BA`,
      `${base}?sourceFile=&articleRef=Artigo%201.%C2%BA`,
      `${base}?sourceFile=raw%2Flgt.original.md&articleRef=%20%20%20`,
      `${base}?sourceFile=raw%2Flgt.original.md&articleRef=${'A'.repeat(241)}`,
      `${base}?sourceFile=${'a'.repeat(241)}&articleRef=Artigo%201.%C2%BA`
    ]
    for (const url of urls) {
      const response = await harness.fetchApp(new Request(url))
      expect(response.status, url).toBe(400)
      const body = await response.json() as { data?: { code?: string } }
      expect(body.data?.code, url).toBe('INVALID_SOURCE_EXCERPT_REQUEST')
    }

    // Exactly 240 characters is still a valid request shape.
    const boundary = await harness.fetchApp(new Request(`${base}?sourceFile=raw%2Flgt.original.md&articleRef=${'A'.repeat(240)}`))
    expect(boundary.status).not.toBe(400)
  })

  it('S27 · a malformed state is not even read for an unsupported reference: 404 and no log', async () => {
    const logs = spyLogs()
    const harness = await newHarness()
    const specialist = await addSpecialist(harness)
    await addSource(specialist)
    await writeFile(specialist.paths.ingestState, '{ not json')

    for (const articleRef of ['Artigos 1.º e 2.º', 'Pontos 22 e 23']) {
      const response = await getExcerpt(harness, { sourceFile: `raw/${DEFAULT_RAW}`, articleRef })
      await expectUniform404(harness, response)
    }
    expectNoLogs(logs)
  })

  it('S28 · internal failures are the uniform 404 with one error log carrying only the code', async () => {
    const stateLogs = spyLogs()
    const harness = await newHarness()
    const specialist = await addSpecialist(harness)
    await addSource(specialist)
    await writeFile(specialist.paths.ingestState, '{ not json')
    await expectUniform404(harness, await getDefault(harness))
    expect(stateLogs.error).toHaveBeenCalledTimes(1)
    expect(stateLogs.error).toHaveBeenCalledWith(LOG_MESSAGE, { code: 'SOURCE_EXCERPT_STATE_FAILED' })
    expect(stateLogs.warn).not.toHaveBeenCalled()
    stateLogs.error.mockRestore()
    stateLogs.warn.mockRestore()

    const accessLogs = spyLogs()
    const folder = join(harness.dataDir, 'db-folder')
    await mkdir(folder, { recursive: true })
    await expectUniform404(harness, await getDefault(harness, { env: { UJIMU_DB_PATH: folder } }))
    expect(accessLogs.error).toHaveBeenCalledTimes(1)
    expect(accessLogs.error).toHaveBeenCalledWith(LOG_MESSAGE, { code: 'SOURCE_EXCERPT_ACCESS_FAILED' })
    expect(accessLogs.warn).not.toHaveBeenCalled()
    accessLogs.error.mockRestore()
    accessLogs.warn.mockRestore()

    const fifoLogs = spyLogs()
    const fifoHarness = await newHarness()
    const fifoSpecialist = await addSpecialist(fifoHarness)
    const fifoPath = await addSource(fifoSpecialist, { converted: null })
    execFileSync('mkfifo', [fifoPath])
    await expectUniform404(fifoHarness, await getDefault(fifoHarness))
    expect(fifoLogs.error).toHaveBeenCalledTimes(1)
    expect(fifoLogs.error).toHaveBeenCalledWith(LOG_MESSAGE, { code: 'SOURCE_EXCERPT_READ_FAILED' })
    expect(fifoLogs.warn).not.toHaveBeenCalled()
  })

  it('S29 · a converted file above 16 MiB is the uniform 404 with a warning', async () => {
    const logs = spyLogs()
    const harness = await newHarness()
    const specialist = await addSpecialist(harness)
    const convertedPath = await addSource(specialist)
    await truncate(convertedPath, MAX_BYTES + 1)

    await expectUniform404(harness, await getDefault(harness))
    expect(logs.warn).toHaveBeenCalledTimes(1)
    expect(logs.warn).toHaveBeenCalledWith(LOG_MESSAGE, { code: 'SOURCE_EXCERPT_TOO_LARGE' })
    expect(logs.error).not.toHaveBeenCalled()
  })

  it('S30 · a converted file that changes size and content is served fresh', async () => {
    const harness = await newHarness()
    const specialist = await addSpecialist(harness)
    const convertedPath = await addSource(specialist)
    // The mtime is pinned, so only the size can tell the two versions apart.
    const fixedTime = 1_700_000_000
    await utimes(convertedPath, fixedTime, fixedTime)

    const first = await getDefault(harness)
    expect(first.status).toBe(200)
    expect(JSON.stringify(await first.json())).toContain('SENTINELA_A1')

    await writeFile(convertedPath, '#### ARTIGO 1.º\nSENTINELA_NOVA com um texto de outro tamanho\n')
    await utimes(convertedPath, fixedTime, fixedTime)
    const second = await getDefault(harness)
    expect(second.status).toBe(200)
    expect(JSON.stringify(await second.json())).toContain('SENTINELA_NOVA')
  })

  it('S39 · the index cache is reused while mtime and size are unchanged, until it is reset', async () => {
    const harness = await newHarness()
    const specialist = await addSpecialist(harness)
    const original = '#### ARTIGO 1.º\nSENTINELA_ANTIGA_X\n'
    const swapped = '#### ARTIGO 1.º\n' + 'SENTINELA_TROCADA'.padEnd('SENTINELA_ANTIGA_X'.length, '_') + '\n'
    expect(swapped.length).toBe(original.length)
    const convertedPath = await addSource(specialist, { converted: original })
    // Integer seconds survive the round trip exactly, unlike a Date from stat.
    const fixedTime = 1_700_000_000
    await utimes(convertedPath, fixedTime, fixedTime)

    const first = await getDefault(harness)
    expect(first.status).toBe(200)
    expect(JSON.stringify(await first.json())).toContain('SENTINELA_ANTIGA_X')

    await writeFile(convertedPath, swapped)
    await utimes(convertedPath, fixedTime, fixedTime)
    const cached = await getDefault(harness)
    expect(cached.status).toBe(200)
    const cachedText = JSON.stringify(await cached.json())
    expect(cachedText).toContain('SENTINELA_ANTIGA_X')
    expect(cachedText).not.toContain('SENTINELA_TROCADA')

    resetSourceExcerptCacheForTests()
    const fresh = await getDefault(harness)
    expect(fresh.status).toBe(200)
    expect(JSON.stringify(await fresh.json())).toContain('SENTINELA_TROCADA')
  })

  it('S39 (derivado) · a changed mtime alone invalidates the cache', async () => {
    const harness = await newHarness()
    const specialist = await addSpecialist(harness)
    const original = '#### ARTIGO 1.º\nSENTINELA_ANTIGA_X\n'
    const swapped = '#### ARTIGO 1.º\n' + 'SENTINELA_TROCADA'.padEnd('SENTINELA_ANTIGA_X'.length, '_') + '\n'
    const convertedPath = await addSource(specialist, { converted: original })
    const fixedTime = 1_700_000_000
    await utimes(convertedPath, fixedTime, fixedTime)
    expect((await getDefault(harness)).status).toBe(200)

    await writeFile(convertedPath, swapped)
    await utimes(convertedPath, fixedTime + 10, fixedTime + 10)
    const fresh = await getDefault(harness)
    expect(fresh.status).toBe(200)
    expect(JSON.stringify(await fresh.json())).toContain('SENTINELA_TROCADA')
  })

  it('S31 · logs carry only the expected codes, never the file, the reference, paths or content', async () => {
    const logs = spyLogs()
    const harness = await newHarness()
    const specialist = await addSpecialist(harness)
    const convertedPath = await addSource(specialist)
    await writeFile(join(harness.dataDir, 'secret-note.md'), 'SENTINELA_SEGREDO')
    await truncate(convertedPath, MAX_BYTES + 1)
    await getDefault(harness)

    const outside = await addSpecialist(harness, 'fora')
    await addSource(outside, {
      rawPath: '../../outside/secret.md',
      converted: null,
      citations: [{ source_file: 'raw/../../outside/secret.md', source_title: 'Fora', article_refs: ['Artigo 1.º'] }]
    })
    await getExcerpt(harness, { id: 'fora', sourceFile: 'raw/../../outside/secret.md', articleRef: 'Artigo 7.º' })

    // Causes without a code log nothing.
    const quiet = await addSpecialist(harness, 'calma')
    await addSource(quiet)
    await getExcerpt(harness, { id: 'calma', sourceFile: `raw/${DEFAULT_RAW}`, articleRef: 'Artigo 999.º' })

    const broken = await addSpecialist(harness, 'quebrada')
    await writeFile(broken.paths.ingestState, '{ not json')
    await getExcerpt(harness, { id: 'quebrada', sourceFile: `raw/${DEFAULT_RAW}`, articleRef: 'Artigo 1.º' })

    const fifoSpecialist = await addSpecialist(harness, 'fifo')
    const fifoPath = await addSource(fifoSpecialist, { converted: null })
    execFileSync('mkfifo', [fifoPath])
    await getExcerpt(harness, { id: 'fifo', sourceFile: `raw/${DEFAULT_RAW}`, articleRef: 'Artigo 1.º' })

    const folder = join(harness.dataDir, 'db-folder')
    await mkdir(folder, { recursive: true })
    await getExcerpt(harness, { id: 'calma', sourceFile: `raw/${DEFAULT_RAW}`, articleRef: 'Artigo 1.º' }, { env: { UJIMU_DB_PATH: folder } })

    expect(logCodes(logs.warn)).toEqual(['SOURCE_EXCERPT_TOO_LARGE', 'SOURCE_EXCERPT_PATH_OUTSIDE'])
    expect(logCodes(logs.error)).toEqual([
      'SOURCE_EXCERPT_STATE_FAILED',
      'SOURCE_EXCERPT_READ_FAILED',
      'SOURCE_EXCERPT_ACCESS_FAILED'
    ])
    for (const spy of [logs.warn, logs.error]) {
      for (const call of spy.mock.calls) {
        expect(Object.keys(call[1] as object)).toEqual(['code'])
        const serialised = JSON.stringify(call)
        for (const forbidden of ['raw/', 'lgt', 'Artigo', 'SENTINELA', 'converted', harness.dataDir, 'outside']) {
          expect(serialised, forbidden).not.toContain(forbidden)
        }
      }
    }
  })

  it('S32 · reading excerpts spends no quota, writes no events and sets no cookie', async () => {
    const harness = await newHarness()
    const specialist = await addSpecialist(harness)
    await addSource(specialist)
    const limit = resolveQuotaPolicy({ subjectType: 'anonymous' }).dailyLimit ?? 0
    expect(limit).toBeGreaterThan(0)

    for (let attempt = 0; attempt < limit + 1; attempt += 1) {
      const response = await getDefault(harness)
      expect(response.status, `request ${attempt + 1}`).toBe(200)
      expect(response.headers.get('set-cookie')).toBeNull()
    }

    const database = await openDatabase(harness.dataDir)
    const events = database.prepare('SELECT COUNT(*) AS n FROM request_events').get() as { n: number }
    const analytics = database.prepare('SELECT COUNT(*) AS n FROM question_analytics_events').get() as { n: number }
    database.close()
    expect(events.n).toBe(0)
    expect(analytics.n).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// S36: internal reasons
// ---------------------------------------------------------------------------

describe('S36 · readSourceExcerpt internal reasons', () => {
  async function readWith(
    specialist: SpecialistRuntime,
    sourceFile: string,
    articleRef: string,
    parsed: ParsedArticleRef | null
  ) {
    return readSourceExcerpt(specialist, { sourceFile, articleRef, ref: parsed })
  }

  async function reasonOf(specialist: SpecialistRuntime, sourceFile: string, articleRef: string, parsed: ParsedArticleRef | null) {
    const result = await readWith(specialist, sourceFile, articleRef, parsed)
    return result.ok ? 'ok' : result.reason
  }

  it('S36 · success carries the canonical key and the state sourceFile', async () => {
    const logs = spyLogs()
    const harness = await newHarness()
    const specialist = await addSpecialist(harness)
    await addSource(specialist)

    const result = await readWith(specialist, `raw/${DEFAULT_RAW}`, 'Artigo 1.º', ref('1'))
    expect(result).toMatchObject({
      ok: true,
      key: '1',
      sourceFile: 'raw/lgt.original.md',
      excerpt: { article: '1', articleRef: 'Artigo 1.º', sourceTitle: 'Lei Geral do Trabalho', truncated: false }
    })
    expect(result.ok && result.excerpt.text).toContain('SENTINELA_A1')
    expect(logs.warn).not.toHaveBeenCalled()
    expect(logs.error).not.toHaveBeenCalled()
  })

  it('S36 · every failure has its own reason and the function logs nothing', async () => {
    const logs = spyLogs()
    const expected: Record<SourceExcerptFailureReason, string> = {
      unsupported_ref: 'unsupported_ref',
      not_found: 'not_found',
      ambiguous: 'ambiguous',
      structure_unknown: 'structure_unknown',
      source_not_usable: 'source_not_usable',
      converted_missing: 'converted_missing',
      path_outside: 'path_outside',
      too_large: 'too_large',
      read_failed: 'read_failed',
      state_failed: 'state_failed'
    }
    const actual: Partial<Record<SourceExcerptFailureReason, string>> = {}
    const source = `raw/${DEFAULT_RAW}`

    const harness = await newHarness()
    const specialist = await addSpecialist(harness)
    await addSource(specialist)
    actual.unsupported_ref = await reasonOf(specialist, source, 'Artigos 1.º e 2.º', null)
    actual.not_found = await reasonOf(specialist, source, 'Artigo 999.º', ref('999'))
    actual.source_not_usable = await reasonOf(specialist, 'raw/fora-do-manifesto.md', 'Artigo 1.º', ref('1'))

    const ambiguous = await addSpecialist(harness, 'ambigua')
    await addSource(ambiguous, { converted: D })
    actual.ambiguous = await reasonOf(ambiguous, source, 'Artigo 3.º', ref('3'))

    const unknown = await addSpecialist(harness, 'indeterminada')
    await addSource(unknown, { converted: '# TESTE\n#### ARTIGO 1.º\ncorpo\n#### ARTIGO 1.º\ncorpo bis\n' })
    actual.structure_unknown = await reasonOf(unknown, source, 'Artigo 1.º', ref('1'))

    const missing = await addSpecialist(harness, 'semconvertida')
    await addSource(missing, { converted: null })
    actual.converted_missing = await reasonOf(missing, source, 'Artigo 1.º', ref('1'))

    const outside = await addSpecialist(harness, 'fora')
    await addSource(outside, {
      rawPath: '../../outside/secret.md',
      converted: null,
      citations: [{ source_file: 'raw/../../outside/secret.md', source_title: 'Fora', article_refs: ['Artigo 1.º'] }]
    })
    actual.path_outside = await reasonOf(outside, 'raw/../../outside/secret.md', 'Artigo 1.º', ref('1'))

    const large = await addSpecialist(harness, 'grande')
    const largePath = await addSource(large)
    await truncate(largePath, MAX_BYTES + 1)
    actual.too_large = await reasonOf(large, source, 'Artigo 1.º', ref('1'))

    const fifo = await addSpecialist(harness, 'fifo')
    const fifoPath = await addSource(fifo, { converted: null })
    execFileSync('mkfifo', [fifoPath])
    actual.read_failed = await reasonOf(fifo, source, 'Artigo 1.º', ref('1'))

    const broken = await addSpecialist(harness, 'quebrada')
    await writeFile(broken.paths.ingestState, '{ not json')
    actual.state_failed = await reasonOf(broken, source, 'Artigo 1.º', ref('1'))

    expect(actual).toEqual(expected)
    expect(logs.warn).not.toHaveBeenCalled()
    expect(logs.error).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// S33: page pins. S34 and S35 are host steps (browser and real data), not vitest.
// ---------------------------------------------------------------------------

describe('S33 (derivado) · excerpts render without images', () => {
  it('drops images, including a two-line alt and a remote <img src>, and keeps the text', () => {
    const html = renderExcerptToSafeHtml('#### ARTIGO 1.º\n\ntexto ![a\nb](http://evil.example/x.png) fim\n\n<img src="http://evil.example/y.png">\n\n![c](http://evil.example/z.png)\n')
    expect(html).not.toContain('<img')
    expect(html).not.toContain('evil.example')
    expect(html).toContain('<h4>ARTIGO 1.º</h4>')
    expect(html).toContain('texto')
  })
})

describe('S33 · pages/index.vue sources block', () => {
  it('S33 · pins the buttons, the lazy fetch, the notices and the safe rendering', async () => {
    const page = await readFile(join(process.cwd(), 'pages/index.vue'), 'utf8')
    const start = page.indexOf('aria-label="Fontes"')
    const end = page.indexOf('ai-actions', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const block = page.slice(start, end)
    const script = page.slice(0, page.indexOf('<template>'))

    // Template, limited to the Fontes block.
    expect(block).toContain('parseArticleRef(')
    expect(block).toContain("startsWith('raw/')")
    expect(block).toContain('aria-label="Excerto da fonte"')
    expect(block).toContain('v-html="openExcerpt.html"')
    expect(block).not.toContain('<UIcon')
    expect(block).not.toContain('i-lucide')
    expect(block).not.toContain('{{ citation.sourceFile }}')
    const templateTag = block.match(/<template[^>]*v-for="\(citation, (\w+)\)[^>]*>/)
    expect(templateTag, 'the citation loop is a <template> keyed by index').not.toBeNull()
    if (templateTag) {
      const key = templateTag[0].match(/:key="([^"]*)"/)
      expect(key?.[1]).toContain(templateTag[1])
      expect(key?.[1]).not.toContain('citation.sourceTitle')
    }

    // Whole page: import, request, strings and rendering in the script.
    expect(page).toMatch(/import\s*\{[^}]*parseArticleRef[^}]*\}\s*from\s*'\.\.\/utils\/article-refs'/)
    expect(page).toContain('/source-excerpt?sourceFile=${encodeURIComponent(')
    expect(page).toContain('&articleRef=${encodeURIComponent(')
    expect(page).toContain('/api/specialists/${encodeURIComponent(selectedSpecialistId.value)}/source-excerpt')
    expect(page).toContain('Excerto indisponível')
    expect(page).toMatch(/Excerto truncado nos primeiros 8(?: |&nbsp;)000 caracteres\./)
    // Notices live in the region of the Fontes block; the history notice follows fromHistory.
    expect(block).toContain('Texto convertido automaticamente do documento original; pode conter erros. Confirme no diploma oficial.')
    expect(block).toMatch(/fromHistory[\s\S]{0,300}Versão actual da fonte/)
    expect(page).toContain('fromHistory')
    expect(script).toContain('renderMarkdownToSafeHtml(')
  })

  it('S33 (derivado) · the toggle bumps the request counter first, so a stale response cannot overwrite a cached one', async () => {
    const page = await readFile(join(process.cwd(), 'pages/index.vue'), 'utf8')
    const toggle = page.slice(page.indexOf('async function toggleSourceExcerpt'))
    expect(toggle).toMatch(/Promise<void> \{\s*sourceExcerptRequestId \+= 1/)
    expect(page).toContain('renderExcerptToSafeHtml(')
  })

  it('S33 (derivado) · the excerpt key uses the whole normalised reference, so «Artigo 3.º da Lei» and «Artigo 3.º» do not share state', async () => {
    const page = await readFile(join(process.cwd(), 'pages/index.vue'), 'utf8')
    const start = page.indexOf('function sourceExcerptKey(')
    const keyFunction = page.slice(start, page.indexOf('\n}', start))
    expect(keyFunction).toContain('normalizeArticleText(articleRef)')
    expect(keyFunction).not.toContain('parseArticleRef(')
    expect(page).toMatch(/import \{[^}]*normalizeArticleText[^}]*\} from '\.\.\/utils\/article-refs'/)
  })

  it('S33 (derivado) · opening another conversation or specialist clears the open excerpt', async () => {
    const page = await readFile(join(process.cwd(), 'pages/index.vue'), 'utf8')
    expect(page).toMatch(/fromHistory: true,[\s\S]{0,200}\}\)\)\s*openExcerpt\.value = null/)
    expect(page).toMatch(/watch\(selectedSpecialistId, \(\) => \{\s*openExcerpt\.value = null/)
  })
})
