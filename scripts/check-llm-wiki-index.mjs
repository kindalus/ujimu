#!/usr/bin/env node
// Usage: node scripts/check-llm-wiki-index.mjs <skill-dir> <wiki-excerpts.ts> <lock>
// Fails when the llm-wiki indexer no longer matches what Ujimu reads (slice 80) or installs (slice 81).
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const [skillDir, excerptsPath, lockPath] = process.argv.slice(2)
if (!skillDir || !excerptsPath || !lockPath) {
  console.error('Usage: node scripts/check-llm-wiki-index.mjs <skill-dir> <wiki-excerpts.ts> <lock>')
  process.exit(2)
}

const scriptPath = join(skillDir, 'scripts', 'wiki_index.py')
const python = await readFile(scriptPath, 'utf8').catch(() => undefined)
if (python === undefined) {
  console.error(`wiki_index.py not found in ${skillDir}: run npm run skills:update`)
  process.exit(1)
}

const problems = []
// A trailing "# ..." comment is tolerated on every checked line.
const constant = (name, pattern) => {
  const match = new RegExp(`^${name}\\s*=\\s*${pattern}\\s*(?:#.*)?$`, 'm').exec(python)
  if (!match) problems.push(`${name} not found in wiki_index.py`)
  return match?.[1]
}

const schema = constant('SCHEMA_VERSION', '"([^"]*)"')
const chunker = constant('CHUNKER_VERSION', '"([^"]*)"')
const model = constant('MODEL_ID', '"([^"]*)"')
const dimensions = constant('DIMENSIONS', '(\\d+)')
const queryPrefix = constant('QUERY_PREFIX', '"([^"]*)"')
const passagePrefix = constant('PASSAGE_PREFIX', '"([^"]*)"')
const weights = /"onnx\/model_int8\.onnx"\s*:\s*"([0-9a-f]{64})"/.exec(python)?.[1]
if (!weights) problems.push('model_int8.onnx SHA not found in MODEL_FILES')

const excerpts = await readFile(excerptsPath, 'utf8')
const block = /const EXPECTED_META[^=]*=\s*\{([\s\S]*?)\n\}/.exec(excerpts)?.[1] ?? ''
const dimensionsInNode = /const DIMENSIONS = (\d+)/.exec(excerpts)?.[1]
const expected = {}
for (const match of block.matchAll(/(\w+):\s*(?:'([^']*)'|String\((\w+)\))/g)) {
  expected[match[1]] = match[3] === 'DIMENSIONS' ? dimensionsInNode : match[2]
}
const compare = (label, key, actual) => {
  if (actual !== expected[key]) problems.push(`${label} differs from EXPECTED_META.${key}: ${JSON.stringify(actual)} vs ${JSON.stringify(expected[key])}`)
}
compare('SCHEMA_VERSION', 'schema_version', schema)
compare('CHUNKER_VERSION', 'chunker_version', chunker)
compare('MODEL_ID', 'model', model)
compare('model_int8.onnx SHA', 'model_sha256', weights)
compare('DIMENSIONS', 'dimensions', dimensions)
compare('QUERY_PREFIX', 'query_prefix', queryPrefix)
compare('PASSAGE_PREFIX', 'passage_prefix', passagePrefix)

// Dependencies of the PEP 723 header must be pinned in the lock.
const header = /^# \/\/\/ script\s*\n([\s\S]*?)^# \/\/\/\s*$/m.exec(python)?.[1] ?? ''
const dependencies = [...header.matchAll(/^#\s+"([A-Za-z0-9_.-]+)[^"]*",?\s*$/gm)].map((match) => match[1])
const lock = (await readFile(lockPath, 'utf8')).toLowerCase()
for (const name of [...dependencies, 'onnxruntime']) {
  const normalized = name.toLowerCase().replace(/[_.]/g, '-')
  if (!new RegExp(`^${normalized.replace(/-/g, '[-_.]')}==`, 'm').test(lock)) problems.push(`dependency ${name} is not pinned in the lock`)
}

// The child receives the batch size through the environment, with the same 1..256 range as the Node side.
if (!/os\.environ\.get\(\s*["']LLM_WIKI_BATCH_SIZE["']/.test(python)) {
  problems.push('LLM_WIKI_BATCH_SIZE is not read from the environment by wiki_index.py')
}
if (!/1\s*<=\s*int\(raw\)\s*<=\s*256/.test(python)) {
  problems.push('LLM_WIKI_BATCH_SIZE range is not 1 <= int(raw) <= 256 in wiki_index.py')
}

if (problems.length > 0) {
  for (const problem of problems) console.error(problem)
  process.exit(1)
}
console.log('llm-wiki index constants match Ujimu.')
