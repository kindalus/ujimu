import { execFile, spawn } from 'node:child_process'
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

const run = promisify(execFile)
const REPO_ROOT = process.cwd()
const SYNC_SCRIPT = join(REPO_ROOT, 'scripts', 'sync-llm-wiki.mjs')
const CHECK_SCRIPT = join(REPO_ROOT, 'scripts', 'check-llm-wiki-index.mjs')
const SKILL_DIR = join(REPO_ROOT, 'config', 'pi', 'skills', 'llm-wiki')
const EXCERPTS = join(REPO_ROOT, 'server', 'utils', 'chat', 'wiki-excerpts.ts')
const PINNED_REF = '1ae475d6e63802edb1b109c4b371fb8f6fa3cc04'

interface Outcome { code: number | null; stdout: string; stderr: string }

function runNode(script: string, args: string[], options: { cwd?: string; env?: Record<string, string> } = {}): Promise<Outcome> {
  const env: NodeJS.ProcessEnv = { ...process.env, ...options.env }
  for (const key of ['UJIMU_LLM_WIKI_SOURCE_DIR', 'UJIMU_LLM_WIKI_DEST_DIR', 'UJIMU_LLM_WIKI_SUBDIR']) {
    if (!(options.env && key in options.env)) delete env[key]
  }
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { cwd: options.cwd ?? REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd })
  return stdout.trim()
}

async function createSkillRepo(): Promise<{ repo: string; a: string; b: string }> {
  const repo = await mkdtemp(join(tmpdir(), 'ujimu-skill-repo-'))
  await git(repo, ['init', '-q'])
  const skill = join(repo, 'skills', 'llm-wiki')
  await mkdir(skill, { recursive: true })
  await writeFile(join(skill, 'SKILL.md'), '---\nname: llm-wiki\n---\n# marker A\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-q', '-m', 'a'])
  const a = await git(repo, ['rev-parse', 'HEAD'])
  await writeFile(join(skill, 'SKILL.md'), '---\nname: llm-wiki\n---\n# marker B\n')
  await git(repo, ['commit', '-q', '-am', 'b'])
  const b = await git(repo, ['rev-parse', 'HEAD'])
  return { repo, a, b }
}

async function createWorkspace(ref?: string): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), 'ujimu-sync-ws-'))
  if (ref !== undefined) {
    await mkdir(join(cwd, 'config', 'pi'), { recursive: true })
    await writeFile(join(cwd, 'config', 'pi', 'llm-wiki.ref'), `${ref}\n`)
  }
  return cwd
}

const destSkill = (cwd: string) => join(cwd, 'config', 'pi', 'skills', 'llm-wiki', 'SKILL.md')
const destMark = (cwd: string) => join(cwd, 'config', 'pi', 'skills', 'llm-wiki', '.ujimu-ref')

describe('S16: pinned skill reference', () => {
  it('pins a full commit SHA in config/pi/llm-wiki.ref', async () => {
    const ref = (await readFile('config/pi/llm-wiki.ref', 'utf8')).trim()
    expect(ref).toMatch(/^[0-9a-f]{40}$/)
    expect(ref).toBe(PINNED_REF)
  })

  it('copies the pinned ref, writes the mark, and re-copies only when the ref or the mark changes', async () => {
    const { repo, a, b } = await createSkillRepo()
    const cwd = await createWorkspace(a)
    const env = { UJIMU_LLM_WIKI_REPO: repo, UJIMU_LLM_WIKI_REF: '' }

    expect(await runNode(SYNC_SCRIPT, ['--if-missing'], { cwd, env })).toMatchObject({ code: 0 })
    expect(await readFile(destSkill(cwd), 'utf8')).toContain('marker A')
    expect((await readFile(destMark(cwd), 'utf8')).trim()).toBe(a)

    await writeFile(destSkill(cwd), '# local change\n')
    expect(await runNode(SYNC_SCRIPT, ['--if-missing'], { cwd, env })).toMatchObject({ code: 0 })
    expect(await readFile(destSkill(cwd), 'utf8')).toBe('# local change\n')

    await writeFile(join(cwd, 'config', 'pi', 'llm-wiki.ref'), `${b}\n`)
    expect(await runNode(SYNC_SCRIPT, ['--if-missing'], { cwd, env })).toMatchObject({ code: 0 })
    expect(await readFile(destSkill(cwd), 'utf8')).toContain('marker B')
    expect((await readFile(destMark(cwd), 'utf8')).trim()).toBe(b)

    await writeFile(destSkill(cwd), '# local change\n')
    await rm(destMark(cwd))
    expect(await runNode(SYNC_SCRIPT, ['--if-missing'], { cwd, env })).toMatchObject({ code: 0 })
    expect(await readFile(destSkill(cwd), 'utf8')).toContain('marker B')
  }, 60_000)

  it('lets UJIMU_LLM_WIKI_REF override the file', async () => {
    const { repo, a, b } = await createSkillRepo()
    const cwd = await createWorkspace(a)
    const result = await runNode(SYNC_SCRIPT, ['--if-missing'], { cwd, env: { UJIMU_LLM_WIKI_REPO: repo, UJIMU_LLM_WIKI_REF: b } })
    expect(result.code).toBe(0)
    expect(await readFile(destSkill(cwd), 'utf8')).toContain('marker B')
    expect((await readFile(destMark(cwd), 'utf8')).trim()).toBe(b)
  }, 60_000)

  it('fails when neither the file nor the variable gives a ref', async () => {
    const { repo } = await createSkillRepo()
    const cwd = await createWorkspace()
    const result = await runNode(SYNC_SCRIPT, ['--if-missing'], { cwd, env: { UJIMU_LLM_WIKI_REPO: repo, UJIMU_LLM_WIKI_REF: '' } })
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('llm-wiki.ref')
  }, 60_000)

  it('keeps a local source untouched by refs and marks', async () => {
    const { repo, a } = await createSkillRepo()
    const cwd = await createWorkspace(a)
    const result = await runNode(SYNC_SCRIPT, ['--if-missing'], { cwd, env: { UJIMU_LLM_WIKI_SOURCE_DIR: repo } })
    expect(result.code).toBe(0)
    expect(await readFile(destSkill(cwd), 'utf8')).toContain('marker B')
    await expect(readFile(destMark(cwd), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  }, 60_000)
})

const SYNTHETIC_LOCK = `# This file was autogenerated by uv via the following command:
#    uv pip compile config/llm-wiki-index/requirements.in --python-version 3.13 --universal --generate-hashes
numpy==2.5.5 \\
    --hash=sha256:${'a'.repeat(64)}
onnxruntime==1.24.3 \\
    --hash=sha256:${'b'.repeat(64)}
tokenizers==0.23.3 \\
    --hash=sha256:${'c'.repeat(64)}
sqlite-vec==0.1.9 \\
    --hash=sha256:${'d'.repeat(64)}
`

describe('S16: check-llm-wiki-index', () => {
  async function checkWith(options: { edit?: (python: string) => string; lock?: string; skillDir?: string } = {}): Promise<Outcome> {
    const work = await mkdtemp(join(tmpdir(), 'ujimu-check-index-'))
    const lock = join(work, 'requirements.txt')
    await writeFile(lock, options.lock ?? SYNTHETIC_LOCK)
    let skillDir = options.skillDir ?? SKILL_DIR
    if (options.edit) {
      skillDir = join(work, 'skill')
      await cp(SKILL_DIR, skillDir, { recursive: true })
      const script = join(skillDir, 'scripts', 'wiki_index.py')
      const original = await readFile(script, 'utf8')
      const edited = options.edit(original)
      expect(edited).not.toBe(original)
      await writeFile(script, edited)
    }
    return runNode(CHECK_SCRIPT, [skillDir, EXCERPTS, lock])
  }

  it('passes on the local skill copy, the real excerpt constants and a complete lock', async () => {
    expect(await checkWith()).toMatchObject({ code: 0, stderr: '' })
  })

  it('tolerates a trailing comment on a checked constant', async () => {
    const result = await checkWith({ edit: (python) => python.replace(/^(CHUNKER_VERSION = "1")$/m, '$1  # unchanged') })
    expect(result).toMatchObject({ code: 0 })
  })

  it('fails with another CHUNKER_VERSION', async () => {
    const result = await checkWith({ edit: (python) => python.replace(/^CHUNKER_VERSION = "1"/m, 'CHUNKER_VERSION = "2"') })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('CHUNKER_VERSION')
  })

  it('fails with other DIMENSIONS', async () => {
    const result = await checkWith({ edit: (python) => python.replace(/^DIMENSIONS = 384/m, 'DIMENSIONS = 768') })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('DIMENSIONS')
  })

  it('fails with a header dependency missing from the lock', async () => {
    const result = await checkWith({ lock: SYNTHETIC_LOCK.replace(/sqlite-vec==0\.1\.9 \\\n {4}--hash=sha256:d+\n/, '') })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('sqlite-vec')
  })

  it('fails when the script no longer reads LLM_WIKI_BATCH_SIZE from the environment', async () => {
    const result = await checkWith({
      edit: (python) => python.replace(/os\.environ\.get\(\s*["']LLM_WIKI_BATCH_SIZE["']/, 'os.environ.get("LLM_WIKI_BATCH"')
    })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('LLM_WIKI_BATCH_SIZE')
  })

  it('fails when the batch interval is no longer 1 to 256', async () => {
    const result = await checkWith({ edit: (python) => python.replace('1 <= int(raw) <= 256', '1 <= int(raw) <= 64') })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('LLM_WIKI_BATCH_SIZE')
  })

  it('tells how to fetch the skill when the local copy has no wiki_index.py', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'ujimu-empty-skill-'))
    const result = await checkWith({ skillDir: empty })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('npm run skills:update')
  })
})

describe('S17: image and deploy guards', () => {
  it('builds in the order build, wiki-index, runtime with the pinned uv and a hashed install', async () => {
    const dockerfile = await readFile('Dockerfile', 'utf8')
    const build = dockerfile.indexOf('FROM node:26-trixie-slim AS build')
    const wikiIndex = dockerfile.indexOf('FROM node:26-trixie-slim AS wiki-index')
    const runtime = dockerfile.indexOf('FROM node:26-trixie-slim AS runtime')
    expect(build).toBeGreaterThanOrEqual(0)
    expect(wikiIndex).toBeGreaterThan(build)
    expect(runtime).toBeGreaterThan(wikiIndex)
    expect(dockerfile).toMatch(/ghcr\.io\/astral-sh\/uv:0\.13\.13@sha256:[0-9a-f]{64}/)
    expect(dockerfile).toContain('UV_PYTHON_DOWNLOADS=0')
    expect(dockerfile).toContain('UV_COMPILE_BYTECODE=1')
    expect(dockerfile).toContain('COPY config/llm-wiki-index/requirements.txt')
    expect(dockerfile).toContain('uv venv --python /usr/bin/python3 /opt/llm-wiki-index')
    expect(dockerfile).toContain('uv pip install --require-hashes --no-cache')
  })

  it('copies the venv into the runtime and verifies the import as ujimu', async () => {
    const dockerfile = await readFile('Dockerfile', 'utf8')
    expect(dockerfile).toContain('COPY --from=wiki-index /opt/llm-wiki-index /opt/llm-wiki-index')
    expect(dockerfile).toContain('ENV UJIMU_WIKI_INDEX_PYTHON=/opt/llm-wiki-index/bin/python')
    expect(dockerfile).toMatch(/USER ujimu[\s\S]*RUN [^\n]*-I -c "import sys, numpy, onnxruntime, tokenizers, sqlite_vec; assert sys\.version_info\[:2\]==\(3,13\)"/)
  })

  it('runs the constants check in the build stage after npm run build', async () => {
    const dockerfile = await readFile('Dockerfile', 'utf8')
    const built = dockerfile.indexOf('RUN npm run build')
    const checked = dockerfile.indexOf('RUN node scripts/check-llm-wiki-index.mjs')
    expect(built).toBeGreaterThanOrEqual(0)
    expect(checked).toBeGreaterThan(built)
    expect(checked).toBeLessThan(dockerfile.indexOf('AS wiki-index'))
  })

  it('pins the lock with hashes for the runtime dependencies', async () => {
    const lock = await readFile('config/llm-wiki-index/requirements.txt', 'utf8')
    expect(lock).toContain('--python-version 3.13 --universal --generate-hashes')
    expect(lock).toMatch(/^onnxruntime==1\.24\.3 /m)
    for (const name of ['numpy', 'tokenizers', 'sqlite-vec']) {
      expect(lock).toMatch(new RegExp(`^${name}==[0-9][^ \\n]* `, 'm'))
    }
    expect(lock).toMatch(/--hash=sha256:[0-9a-f]{64}/)
  })

  it('has the flag off and batch size 4 in the env examples and documents the variables in .env.sample', async () => {
    for (const file of ['config/container/prod.env.example', 'config/container/test.env.example']) {
      const text = await readFile(file, 'utf8')
      expect(text).toMatch(/^UJIMU_WIKI_INDEX_ENABLED=false$/m)
      expect(text).toMatch(/^UJIMU_WIKI_INDEX_BATCH_SIZE=4$/m)
    }
    const sample = await readFile('.env.sample', 'utf8')
    for (const name of [
      'UJIMU_WIKI_INDEX_ENABLED', 'UJIMU_WIKI_INDEX_PYTHON', 'UJIMU_WIKI_INDEX_TIMEOUT_MS',
      'UJIMU_WIKI_INDEX_MAX_RSS_MB', 'UJIMU_WIKI_INDEX_BATCH_SIZE'
    ]) {
      expect(sample).toContain(name)
    }
  })

  it('excludes .worktrees from the build context', async () => {
    expect((await readFile('.dockerignore', 'utf8')).split('\n')).toContain('.worktrees')
  })

  it('passes --restart=on-failure after the two -v options and before the image', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ujimu-restart-'))
    const bin = join(root, 'bin')
    await mkdir(bin, { recursive: true })
    const log = join(root, 'podman.log')
    await writeFile(join(bin, 'podman'), `#!/bin/sh
printf '%s\\n' "$*" >> "${log}"
if [ "$1 $2" = "container exists" ]; then exit 1; fi
if [ "$1 $2" = "network exists" ]; then exit 1; fi
exit 0
`)
    await chmod(join(bin, 'podman'), 0o755)
    const envFile = join(root, 'test.env')
    await writeFile(envFile, [
      `UJIMU_HOST_PI_DIR=${root}/test/pi`, `UJIMU_HOST_DATA_DIR=${root}/test/data`, 'TZ=Africa/Luanda'
    ].join('\n'))

    const result = await new Promise<Outcome>((resolve) => {
      const child = spawn('bash', ['scripts/container/create.sh', 'test'], {
        env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, UJIMU_ENV_FILE: envFile, UJIMU_IMAGE: 'localhost/ujimu:test' }
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => { stdout += chunk })
      child.stderr.on('data', (chunk) => { stderr += chunk })
      child.on('close', (code) => resolve({ code, stdout, stderr }))
    })
    expect(result.code).toBe(0)
    expect(await readFile(log, 'utf8')).toContain(':/home/ujimu/.local/share/ujimu:Z --restart=on-failure localhost/ujimu:test')
  })

  it('documents the runbook and ships the smoke script', async () => {
    const operations = await readFile('docs/operations.md', 'utf8')
    for (const text of [
      'UJIMU_WIKI_INDEX_ENABLED', 'UJIMU_WIKI_INDEX_PYTHON', 'UJIMU_WIKI_INDEX_TIMEOUT_MS',
      'UJIMU_WIKI_INDEX_MAX_RSS_MB', 'UJIMU_WIKI_INDEX_BATCH_SIZE', 'localhost/ujimu:previous',
      'UJIMU_ALLOW_RECREATE=true scripts/container/create.sh prod', 'LLM_WIKI_BATCH_SIZE=4'
    ]) {
      expect(operations).toContain(text)
    }
    const smoke = await readFile('scripts/container/smoke-wiki-index.sh', 'utf8')
    expect(smoke).toContain('--network none')
    expect(smoke).toContain('LLM_WIKI_BATCH_SIZE=4')
  })

  it('keeps the smoke page indexable and the model volume untouched', async () => {
    const smoke = await readFile('scripts/container/smoke-wiki-index.sh', 'utf8')
    const page = /printf "([^"]*)" > "\$ROOT\/wiki\/articles\/art-1\.md"/.exec(smoke)?.[1]
    expect(page).toBeDefined()
    // wiki_index.py drops sections shorter than 40 characters, so two long ones keep the vector check meaningful.
    const sections = page!.split('\\n').join('\n').split(/^## .*$/m).slice(1).map((part) => part.trim())
    expect(sections.length).toBeGreaterThanOrEqual(2)
    for (const section of sections) expect(section.length).toBeGreaterThanOrEqual(40)
    expect(smoke).toContain('cp -R')
    // mktemp -d is 0700 and owned by root; the image runs as ujimu, so the copy must be world-readable.
    expect(smoke).toMatch(/cp -R[^\n]*\n[\s\S]*chmod -R a\+rX "\$COPY_DIR"[\s\S]*podman/i)
    expect(smoke).not.toMatch(/"\$\{MODEL_DIR\}:\/model/)
  })

  it('tells the operator to reindex after a killed run', async () => {
    const operations = await readFile('docs/operations.md', 'utf8')
    expect(operations).toContain('hot rollback journal')
  })
})
