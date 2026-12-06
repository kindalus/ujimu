import { readFileSync } from 'node:fs'
import { createParser } from '@openuidev/lang-core'
import { library } from './lib.mjs'
const parser = createParser(library.toJSONSchema(), 'Answer')
const recs = readFileSync(process.argv[2], 'utf8').trim().split('\n').map((l) => JSON.parse(l))
const str = (v) => typeof v === 'string' && v.trim().length > 0
function componentsA(raw) {
  const found = []; let invalid = 0
  for (const line of raw.split('\n')) {
    const t = line.trim(); if (!t.startsWith('{') || !t.includes('"component"')) continue
    let e; try { e = JSON.parse(t) } catch { invalid++; continue }
    if (e.type !== 'component') continue
    const ok = e.component === 'clarification' ? str(e.question) && Array.isArray(e.options) && e.options.length >= 2 && e.options.length <= 4 && e.options.every(str)
      : e.component === 'deadlines' ? str(e.title) && Array.isArray(e.items) && e.items.length > 0 && e.items.every((i) => str(i?.label) && str(i?.deadline) && str(i?.articleRef))
      : false
    if (ok) found.push(e.component); else invalid++
  }
  if (/```[a-z]*\n\s*\{"type":"component"/.test(raw)) invalid++ // fenced, against the rule
  return { found, invalid }
}
function componentsB(raw) {
  const blocks = [...raw.matchAll(/```openui-lang\n([\s\S]*?)(```|$)/g)].map((m) => m[1])
  const found = []; let invalid = 0
  for (const code of blocks) {
    const r = parser.parse(code)
    if (!r.root || r.meta.incomplete || r.meta.errors?.length || r.meta.unresolved?.length) { invalid++; continue }
    for (const child of r.root.props?.children ?? []) {
      const name = String(child?.typeName ?? '?'), p = child?.props ?? {}
      const ok = name === 'Clarification' ? Array.isArray(p.options) && p.options.length >= 2 && p.options.length <= 4 && p.options.every(str)
        : name === 'Deadlines' ? Array.isArray(p.items) && p.items.length > 0 && p.items.every((i) => str(i?.props?.label) && str(i?.props?.deadline) && str(i?.props?.articleRef))
        : false
      if (ok) found.push(name.toLowerCase()); else invalid++
    }
  }
  return { found, invalid, blocks: blocks.length }
}
const median = (a) => { const s = a.filter((x) => x != null).sort((x, y) => x - y); return s.length ? s[Math.floor((s.length - 1) / 2)] : null }
const rows = []
for (const r of recs) {
  const raw = r.raw ?? ''
  const c = r.arm === 'A' ? componentsA(raw) : r.arm === 'B' ? componentsB(raw) : { found: [], invalid: 0 }
  rows.push({ ...r, comps: c.found, invalid: c.invalid })
}
for (const arm of ['base', 'A', 'B']) {
  const a = rows.filter((r) => r.arm === arm); if (!a.length) continue
  const k = (kind) => a.filter((r) => r.kind === kind)
  const has = (r, n) => r.comps.some((x) => x.startsWith(n))
  console.log(JSON.stringify({
    arm, n: a.length, errors: a.filter((r) => r.error || r.status !== 200).length,
    ttft: median(a.map((r) => r.ttft)), total: median(a.map((r) => r.total)), maxTotal: Math.max(...a.map((r) => r.total)), tokens: median(a.map((r) => r.tokens)),
    benchGrounded: `${k('bench').filter((r) => r.grounded).length}/${k('bench').length}`,
    refusalsOk: `${k('refusal').filter((r) => r.grounded === false).length}/${k('refusal').length}`,
    withCitations: a.filter((r) => r.citations.length).length,
    clarifyHit: `${k('clarify').filter((r) => has(r, 'clarif')).length}/${k('clarify').length}`,
    deadlinesHit: `${k('deadlines').filter((r) => has(r, 'deadline')).length}/${k('deadlines').length}`,
    falsePositives: [...k('bench'), ...k('refusal')].filter((r) => r.comps.length).length,
    componentsValid: `${a.reduce((s, r) => s + r.comps.length, 0)} ok / ${a.reduce((s, r) => s + r.invalid, 0)} invalid`,
    noRaw: a.filter((r) => !r.raw).length
  }))
}
if (process.argv[3]) for (const r of rows.filter((r) => r.arm === process.argv[3])) console.log('\n###', r.kind, r.question, r.comps, 'invalid', r.invalid, '\n' + (r.raw ?? '').slice(0, 1800))
