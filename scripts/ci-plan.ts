import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import process from 'node:process'
import {
  canonicalJson,
  defaultOpenApiPath,
  sha256,
  validateMetadata,
  verifyLocalContractState,
} from './api-contract-state.ts'
import { historicalBases } from './ci-baseline.ts'
import { markdown } from './documentation-markdown.ts'

const historyToken = process.env.GH_TOKEN
delete process.env.GH_TOKEN

type PlanMode = 'docs' | 'full' | 'contract-source'

const documentation = new Set([
  'README.md',
  'README.en.md',
  'ARCHITECTURE.md',
  'ARCHITECTURE.en.md',
  'CHANGELOG.md',
  'CHANGELOG.en.md',
])

const jobIds = ['documentation', 'static', 'unit', 'build', 'browser', 'windows-smoke']

function isSha(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{40}$/u.test(value) && !/^0{40}$/u.test(value)
}

function git(...args: string[]): string {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
}

function property(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)[key]
    : undefined
}

function technicalContent(revision: string, path: string): string {
  const { blocks, prose } = markdown(git('show', `${revision}:${path}`), {
    preserveShellComments: true,
  })
  const inline = (prose.match(/`[^`\n]+`/gu) ?? []).sort()
  return JSON.stringify([blocks, inline])
}

function onlyDocumentation(diff: string, base: string, head: string): boolean {
  const entries = diff.split('\0')
  if (entries.pop() !== '' || entries.length === 0 || entries.length % 2 !== 0) return false

  // 先核对路径与对象类型，再检查是否改动了命令和代码示例。
  if (
    !entries.every((entry, index) =>
      index % 2 === 0
        ? /^:100644 100644 [0-9a-f]{40} [0-9a-f]{40} M$/u.test(entry)
        : documentation.has(entry),
    )
  )
    return false

  return entries.every(
    (entry, index) =>
      index % 2 === 0 || technicalContent(base, entry) === technicalContent(head, entry),
  )
}

function sourceAt(revision: string) {
  const raw = git('show', revision + ':openapi/source.json')
  const metadata = validateMetadata(JSON.parse(raw))
  if (
    raw !== canonicalJson(metadata) ||
    metadata.backend_repository !== 'Edgar-ycy/ryframe' ||
    metadata.openapi_path !== defaultOpenApiPath ||
    !isSha(metadata.backend_commit)
  )
    throw new Error('OpenAPI 来源必须锁定正式仓库、路径和完整提交')
  return metadata
}

function contractOnly(base: string, head: string) {
  const before = sourceAt(base)
  const after = sourceAt(head)
  return (
    before.backend_commit !== after.backend_commit &&
    canonicalJson({ ...before, backend_commit: after.backend_commit }) === canonicalJson(after) &&
    git('ls-tree', head, '--', defaultOpenApiPath).startsWith('100644 blob ') &&
    sha256(
      execFileSync('git', ['--no-replace-objects', 'show', head + ':' + defaultOpenApiPath], {
        maxBuffer: 16 * 1024 * 1024,
      }),
    ) === after.sha256
  )
}

function scope(base: string, head: string): PlanMode {
  const diff = git(
    'diff',
    '--raw',
    '-z',
    '--no-abbrev',
    '--no-renames',
    '--no-relative',
    '--no-ext-diff',
    '--no-textconv',
    '--ignore-submodules=none',
    base,
    head,
    '--',
  )
  if (
    /^:100644 100644 [0-9a-f]{40} [0-9a-f]{40} M\0openapi\/source\.json\0$/u.test(diff) &&
    contractOnly(base, head)
  )
    return 'contract-source'
  return onlyDocumentation(diff, base, head) ? 'docs' : 'full'
}

function ancestor(base: string, head: string) {
  if (git('rev-parse', '--verify', base + '^{commit}').trim() !== base)
    throw new Error('基线提交无效')
  git('merge-base', '--is-ancestor', base, head)
}

async function planMode(): Promise<PlanMode> {
  const { GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH: path, GITHUB_SHA: head } = process.env
  if (event !== 'push' || !path || !isSha(head) || process.env.GITHUB_REF !== 'refs/heads/main')
    return 'full'
  try {
    const payload: unknown = JSON.parse(readFileSync(path, 'utf8'))
    const before = property(payload, 'before')
    if (
      !isSha(before) ||
      before === head ||
      git('rev-parse', '--verify', 'HEAD^{commit}').trim() !== head ||
      git('rev-parse', '--is-shallow-repository').trim() !== 'false'
    )
      return 'full'
    ancestor(before, head)
    const proofs = await historicalBases(payload, head, historyToken)
    const ranges = new Map<string, PlanMode>()
    for (const proof of proofs) {
      if (!ranges.has(proof.sha)) {
        ancestor(proof.sha, before)
        ranges.set(proof.sha, scope(proof.sha, head))
      }
      console.log(
        'CI 累计范围',
        proof.job,
        proof.run,
        proof.attempt,
        proof.id,
        proof.sha,
        head,
        ranges.get(proof.sha),
      )
    }
    if (git('rev-parse', '--verify', 'HEAD^{commit}').trim() !== head) return 'full'
    const modes = new Set(ranges.values())
    if (modes.size === 1 && modes.has('docs')) return 'docs'
    if (modes.size === 1 && modes.has('contract-source')) return 'contract-source'
  } catch {
    console.warn('无法核实完整的累计 Git 范围与成功作业，本次执行完整门禁')
  }
  return 'full'
}

async function verifySource() {
  // 单次 push 的 before 不证明之前核验过来源。每次实际运行都比对固定上游原件。
  const head = process.env.GITHUB_SHA
  if (
    !isSha(head) ||
    git('rev-parse', 'HEAD').trim() !== head ||
    !git('ls-tree', head, '--', 'openapi/source.json').startsWith('100644 blob ') ||
    !git('ls-tree', head, '--', defaultOpenApiPath).startsWith('100644 blob ')
  )
    throw new Error('无法核对前端检出和 OpenAPI 文件身份')
  const metadata = sourceAt(head)
  const local = await verifyLocalContractState(process.cwd())
  if (
    !readFileSync('openapi/source.json').equals(Buffer.from(canonicalJson(metadata))) ||
    !execFileSync('git', ['--no-replace-objects', 'show', head + ':' + defaultOpenApiPath], {
      maxBuffer: 16 * 1024 * 1024,
    }).equals(local.bytes)
  ) {
    throw new Error('工作树中的来源或契约与精确检出不符')
  }
  const { readPinnedSource } = await import('./sync-api-contract.ts')
  if (process.env.GITHUB_EVENT_NAME === 'pull_request' && local.mode === 'candidate') {
    const base = git('rev-parse', '--verify', 'HEAD^1').trim()
    if (!isSha(base) || canonicalJson(sourceAt(base)) !== canonicalJson(metadata))
      throw new Error('候选变更不得同时修改正式来源')
    if (sha256(await readPinnedSource(metadata, undefined)) !== metadata.sha256)
      throw new Error('候选标记中的正式来源摘要与后端不一致')
    return
  }
  if (
    local.mode !== 'formal' ||
    canonicalJson(local.metadata) !== canonicalJson(metadata) ||
    sha256(local.bytes) !== metadata.sha256
  )
    throw new Error('前端来源与检出提交不符')
  if (!(await readPinnedSource(metadata, undefined)).equals(local.bytes))
    throw new Error('后端提交的 OpenAPI 原始字节不匹配')
}

async function verifyRequired(raw: string | undefined): Promise<void> {
  const needs: unknown = JSON.parse(raw ?? 'null')
  const expectedKeys = ['plan', ...jobIds]
  if (
    !needs ||
    typeof needs !== 'object' ||
    Object.keys(needs).length !== expectedKeys.length ||
    !expectedKeys.every((key) => Object.hasOwn(needs, key))
  ) {
    throw new Error('门禁任务清单不完整或含未知任务')
  }

  const plan = property(needs, 'plan')
  const mode = property(property(plan, 'outputs'), 'mode')
  if (property(plan, 'result') !== 'success' || mode !== (await planMode())) {
    throw new Error('CI 计划未成功生成有效模式')
  }

  for (const job of jobIds) {
    const required =
      mode === 'docs'
        ? job === 'documentation'
        : job !== 'documentation' && (mode === 'full' || !['unit', 'browser'].includes(job))
    const task = property(needs, job)
    if (
      required &&
      (mode === 'contract-source' || job === 'static') &&
      (!isSha(process.env.GITHUB_SHA) ||
        property(property(task, 'outputs'), 'verified_commit') !== process.env.GITHUB_SHA)
    ) {
      throw new Error(`CI 任务 ${job} 未核验当前提交`)
    }
    const result = property(task, 'result')
    if (result !== 'success' && (required || result !== 'skipped')) {
      throw new Error(`CI 任务 ${job} 的结果无效：${result ?? '缺失'}`)
    }
  }
}

try {
  const [, , command] = process.argv
  if (process.argv.length !== 3)
    throw new Error('用法 node scripts/ci-plan.ts plan|source|artifact|required')
  if (command === 'plan') {
    const output = process.env.GITHUB_OUTPUT
    if (!output) throw new Error('缺少 GITHUB_OUTPUT')
    appendFileSync(output, `mode=${await planMode()}\n`)
  } else if (command === 'source') {
    await verifySource()
    if (process.env.GITHUB_OUTPUT)
      appendFileSync(process.env.GITHUB_OUTPUT, 'verified_commit=' + process.env.GITHUB_SHA + '\n')
  } else if (command === 'artifact') {
    const head = process.env.GITHUB_SHA
    if (!isSha(head) || git('rev-parse', 'HEAD').trim() !== head)
      throw new Error('构建提交与实际检出不一致')
    const { verifyDistIdentity } = await import('./restore-build.ts')
    verifyDistIdentity(process.cwd(), head)
  } else if (command === 'required') {
    await verifyRequired(process.env.RYFRAME_CI_NEEDS)
  } else {
    throw new Error('用法 node scripts/ci-plan.ts plan|source|artifact|required')
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
