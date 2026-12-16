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
import { historicalBases, pullBaseEvidence, pullIdentity } from './ci-baseline.ts'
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

type Range = { mode: PlanMode; pinned: boolean; regular: boolean }

function diffBetween(base: string, head: string) {
  return git(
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
}

const sourceChange = /:100644 100644 [0-9a-f]{40} [0-9a-f]{40} M\0openapi\/source\.json\0/u

function scope(base: string, head: string): Range {
  const diff = diffBetween(base, head)
  const pinned = diff
    .split('\0')
    .some(
      (file, index) =>
        index % 2 === 1 && (file === 'openapi/source.json' || file === defaultOpenApiPath),
    )
  if (pinned && sourceAndProse(base, head, diff))
    return {
      mode: diff.match(sourceChange)?.[0] === diff ? 'contract-source' : 'full',
      pinned,
      regular: false,
    }
  const docs = onlyDocumentation(diff, base, head)
  return { mode: docs ? 'docs' : 'full', pinned, regular: !docs }
}

// 完整身份构建不替代普通构建。仅在两者之间只改正式来源提交与说明时分段核对。
function sourceAndProse(base: string, pinned: string, diff = diffBetween(base, pinned)) {
  const rest = diff.replace(sourceChange, '')
  return (
    rest !== diff &&
    (rest === '' || onlyDocumentation(rest, base, pinned)) &&
    contractOnly(base, pinned)
  )
}

function ancestor(base: string, head: string) {
  if (git('rev-parse', '--verify', base + '^{commit}').trim() !== base)
    throw new Error('基线提交无效')
  git('merge-base', '--is-ancestor', base, head)
}

type Plan = Range & { digest: string }

function fallback(): Plan {
  // main 推送无法确认历史时，不能排除此前漏掉了提交身份检查。
  return {
    mode: 'full',
    digest: 'full',
    regular: true,
    pinned:
      process.env.GITHUB_EVENT_NAME === 'push' && process.env.GITHUB_REF === 'refs/heads/main',
  }
}

async function pullPlan(payload: unknown, merge: string): Promise<Plan> {
  if (historyToken) return fallback()
  const pull = pullIdentity(payload, merge)
  if (
    !isSha(pull.base) ||
    !isSha(pull.head) ||
    git('rev-list', '--parents', '-1', 'HEAD').trim() !== [merge, pull.base, pull.head].join(' ')
  )
    return fallback()
  // 分支上的改动有可能已被 main 吸收，也可能在合并时重新引入；两段都须为纯说明。
  const common = git('merge-base', '--all', pull.base, pull.head).trim()
  if (!isSha(common)) return fallback()
  const merged = diffBetween(pull.base, merge)
  const proposed = diffBetween(common, pull.head)
  if (
    !onlyDocumentation(merged, pull.base, merge) ||
    !onlyDocumentation(proposed, common, pull.head)
  )
    return fallback()
  const evidence = await pullBaseEvidence(pull)
  const digest = sha256(
    JSON.stringify({
      version: 1,
      repository: process.env.GITHUB_REPOSITORY_ID,
      common,
      merged: sha256(merged),
      proposed: sha256(proposed),
      evidence,
    }),
  )
  console.log('同仓 PR 两段均为纯说明，基线全量作业已核对', common, evidence)
  return { mode: 'docs', pinned: false, regular: false, digest }
}

async function resolvePlan(): Promise<Plan> {
  const { GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH: path, GITHUB_SHA: head } = process.env
  const push = event === 'push' && process.env.GITHUB_REF === 'refs/heads/main'
  if ((!push && event !== 'pull_request') || !path || !isSha(head)) return fallback()
  try {
    const payload: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (
      git('rev-parse', '--verify', 'HEAD^{commit}').trim() !== head ||
      git('rev-parse', '--is-shallow-repository').trim() !== 'false'
    )
      return fallback()
    if (event === 'pull_request') return await pullPlan(payload, head)
    const before = property(payload, 'before')
    if (!isSha(before) || before === head) return fallback()
    ancestor(before, head)
    // 净差异可能抹掉本次回退、删除或改名，不能只审阅最早成功提交到 HEAD。
    const immediate = scope(before, head)
    let { pinned, regular } = immediate
    const proofs = await historicalBases(payload, head, historyToken)
    const ranges = new Map<string, Range>([[before, immediate]])
    console.log('CI 本次范围', before, head, immediate)
    const evidence = []
    for (const proof of proofs) {
      let base = proof.sha
      ancestor(base, before)
      const later = proof.fullPinned
      if (later) {
        ancestor(base, later.sha)
        ancestor(later.sha, before)
        if (sourceAndProse(base, later.sha)) base = later.sha
      }
      const cumulative = ranges.get(base) ?? scope(base, head)
      ranges.set(base, cumulative)
      pinned ||= cumulative.pinned
      regular ||= cumulative.regular
      const entry = { ...proof, base, scope: cumulative }
      console.log('CI 累计范围', entry, head)
      evidence.push(entry)
    }
    if (git('rev-parse', '--verify', 'HEAD^{commit}').trim() !== head) return fallback()
    const mode = [...ranges.values()].every((range) => range.mode === immediate.mode)
      ? immediate.mode
      : 'full'
    const digest = sha256(
      JSON.stringify({
        version: 1,
        repository: process.env.GITHUB_REPOSITORY_ID,
        run: process.env.GITHUB_RUN_ID,
        attempt: process.env.GITHUB_RUN_ATTEMPT,
        head,
        before,
        immediate,
        mode,
        pinned,
        regular,
        jobs: evidence,
      }),
    )
    return { mode, digest, pinned, regular }
  } catch {
    console.warn('无法核实完整的累计 Git 范围与成功作业，本次执行完整门禁')
  }
  return fallback()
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
  const outputs = property(plan, 'outputs')
  const mode = property(outputs, 'mode')
  const digest = property(outputs, 'scope_digest')
  const expected = await resolvePlan()
  const actual = mode === 'full' && digest === 'full' ? fallback() : expected
  if (
    property(plan, 'result') !== 'success' ||
    property(outputs, 'pinned') !== String(actual.pinned) ||
    property(outputs, 'regular') !== String(actual.regular) ||
    mode !== actual.mode ||
    digest !== actual.digest
  ) {
    throw new Error('CI 计划模式或累计范围证据与独立复核不符')
  }

  for (const job of jobIds) {
    const required =
      mode === 'docs'
        ? job === 'documentation'
        : job !== 'documentation' && (mode === 'full' || !['unit', 'browser'].includes(job))
    const task = property(needs, job)
    if (
      required &&
      (!isSha(process.env.GITHUB_SHA) ||
        property(property(task, 'outputs'), 'verified_commit') !== process.env.GITHUB_SHA)
    ) {
      throw new Error(`CI 任务 ${job} 未核验当前提交`)
    }
    const result = property(task, 'result')
    if (result !== (required ? 'success' : 'skipped')) {
      throw new Error(`CI 任务 ${job} 的结果无效：${result ?? '缺失'}`)
    }
    console.log('CI 任务', job, required ? '本次执行' : '不适用', mode, digest)
  }
}

try {
  const [, , command] = process.argv
  if (process.argv.length !== 3)
    throw new Error('用法 node scripts/ci-plan.ts plan|source|artifact|required')
  if (command === 'plan') {
    const output = process.env.GITHUB_OUTPUT
    if (!output) throw new Error('缺少 GITHUB_OUTPUT')
    const { mode, digest, pinned, regular } = await resolvePlan()
    console.log('CI 计划', mode, digest, { pinned, regular }, '不复用历史执行结果')
    appendFileSync(
      output,
      `mode=${mode}\nscope_digest=${digest}\npinned=${pinned}\nregular=${regular}\n`,
    )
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
