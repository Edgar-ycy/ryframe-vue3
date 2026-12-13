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
import { markdown } from './documentation-markdown.ts'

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

function eventBase(event: 'push' | 'pull_request', payload: unknown, head: string): unknown {
  if (event === 'pull_request') {
    const base = property(property(payload, 'pull_request'), 'base')
    return property(base, 'sha')
  }
  const ref = property(payload, 'ref')
  if (
    typeof ref === 'string' &&
    /^refs\/heads\/.+$/u.test(ref) &&
    property(payload, 'after') === head &&
    property(payload, 'deleted') !== true
  ) {
    return property(payload, 'before')
  }
  return undefined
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

function comparison(env: NodeJS.ProcessEnv) {
  const { GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH: path, GITHUB_SHA: head } = env
  if ((event !== 'push' && event !== 'pull_request') || !path || !isSha(head)) return undefined

  try {
    const payload: unknown = JSON.parse(readFileSync(path, 'utf8'))
    const base = eventBase(event, payload, head)
    if (!isSha(base) || git('rev-parse', '--verify', 'HEAD^{commit}').trim() !== head)
      return undefined
    if (git('rev-parse', '--verify', `${base}^{commit}`).trim() !== base) return undefined
    git('merge-base', '--is-ancestor', base, head)
    const diff = git(
      'diff',
      '--raw',
      '-z',
      '--no-abbrev',
      '--no-renames',
      '--no-relative',
      '--no-ext-diff',
      '--no-textconv',
      base,
      head,
      '--',
    )
    return { base, head, diff }
  } catch {
    return undefined
  }
}

function planMode(): PlanMode {
  const range = comparison(process.env)
  if (!range) return 'full'
  const { base, head, diff } = range
  try {
    if (
      /^:100644 100644 [0-9a-f]{40} [0-9a-f]{40} M\0openapi\/source\.json\0$/u.test(diff) &&
      contractOnly(base, head)
    )
      return 'contract-source'
    return onlyDocumentation(diff, base, head) ? 'docs' : 'full'
  } catch {
    return 'full'
  }
}

async function verifySource() {
  const range = comparison(process.env)
  if (range && !range.diff.split('\0').includes('openapi/source.json')) return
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
  const { readPinnedSource } = await import('./sync-api-contract.ts')
  if (!range && process.env.GITHUB_EVENT_NAME === 'pull_request' && local.mode === 'candidate') {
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

function verifyRequired(raw: string | undefined): void {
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
  if (property(plan, 'result') !== 'success' || mode !== planMode()) {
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
      mode === 'contract-source' &&
      property(property(task, 'outputs'), 'verified_commit') !== process.env.GITHUB_SHA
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
    appendFileSync(output, `mode=${planMode()}\n`)
  } else if (command === 'source') {
    await verifySource()
  } else if (command === 'artifact') {
    const head = process.env.GITHUB_SHA
    if (!isSha(head) || git('rev-parse', 'HEAD').trim() !== head)
      throw new Error('构建提交与实际检出不一致')
    const { verifyDistIdentity } = await import('./restore-build.ts')
    verifyDistIdentity(process.cwd(), head)
  } else if (command === 'required') {
    verifyRequired(process.env.RYFRAME_CI_NEEDS)
  } else {
    throw new Error('用法 node scripts/ci-plan.ts plan|source|artifact|required')
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
