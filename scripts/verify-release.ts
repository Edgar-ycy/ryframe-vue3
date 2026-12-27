import { execFileSync } from 'node:child_process'
import process from 'node:process'
import { setTimeout as pause } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { canonicalJson, defaultOpenApiPath, validateMetadata } from './api-contract-state.ts'

const frontend = 'Edgar-ycy/ryframe-vue3'
const backend = 'Edgar-ycy/ryframe'
const commit = /^[a-f0-9]{40}$/u
const version = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u
const requiredSteps = [
  'Run actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09',
  'Run actions/setup-node@820762786026740c76f36085b0efc47a31fe5020',
  'Run ./.github/actions/setup-pnpm',
  'Run corepack pnpm install --frozen-lockfile',
  'Type check and build',
]

type Read = (path: string) => Promise<unknown>
type Evidence = { tag: string; sha: string; annotation: string; source: string }
type Fields = Record<string, unknown>

function requireMatch(valid: unknown, reason: string): asserts valid {
  if (!valid) throw new Error(reason)
}

function object(value: unknown): Fields {
  requireMatch(value && typeof value === 'object' && !Array.isArray(value), 'GitHub 响应缺少对象')
  return value as Fields
}

function positive(value: unknown): number {
  requireMatch(
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0,
    '运行标识无效',
  )
  return value
}

function hash(value: unknown): string {
  requireMatch(
    typeof value === 'string' && commit.test(value) && !/^0+$/u.test(value),
    '对象 SHA 无效',
  )
  return value
}

async function annotatedRef(read: Read, repo: string, tag: string) {
  const ref = object(await read(repo + '/git/ref/tags/' + tag))
  const target = object(ref.object)
  requireMatch(ref.ref === 'refs/tags/' + tag && target.type === 'tag', '远端缺少同名注释标签')
  return hash(target.sha)
}

async function verifyTags(read: Read, { tag, annotation, source }: Evidence) {
  const metadata = validateMetadata(JSON.parse(source))
  requireMatch(
    source === canonicalJson(metadata) &&
      metadata.backend_repository === backend &&
      metadata.openapi_path === defaultOpenApiPath,
    '发布来源必须绑定正式后端仓库和 OpenAPI 路径',
  )
  const expected = hash(metadata.backend_commit)
  const id = await annotatedRef(read, backend, tag)
  const label = object(await read(backend + '/git/tags/' + id))
  const target = object(label.object)
  requireMatch(
    label.sha === id && label.tag === tag && target.type === 'commit' && target.sha === expected,
    '后端注释标签与正式来源不一致',
  )
  requireMatch((await annotatedRef(read, frontend, tag)) === hash(annotation), '前端注释标签已变化')
}

async function latest(read: Read, { tag, sha }: Evidence) {
  const page = object(
    await read(
      frontend + '/actions/workflows/ci.yml/runs?head_sha=' + sha + '&event=push&per_page=100',
    ),
  )
  const runs = page.workflow_runs
  requireMatch(
    Array.isArray(runs) && page.total_count === runs.length && runs.length <= 100,
    'CI 运行列表不完整',
  )
  const matches = runs.map(object).filter((run) => run.head_branch === tag)
  const numbers = new Set<number>()
  const ids = new Set<number>()
  for (const run of matches) {
    const id = positive(run.id)
    const number = positive(run.run_number)
    positive(run.run_attempt)
    requireMatch(
      !numbers.has(number) && !ids.has(id) && run.head_sha === sha && run.event === 'push',
      '同标签 CI 运行身份冲突',
    )
    numbers.add(number)
    ids.add(id)
  }
  return matches.sort((a, b) => positive(b.run_number) - positive(a.run_number)).at(0)
}

export function verifyReleaseJobs(run: Fields, tag: string, sha: string, response: unknown) {
  const page = object(response)
  requireMatch(
    Array.isArray(page.jobs) && page.total_count === page.jobs.length,
    'CI 作业列表不完整',
  )
  requireMatch(page.jobs.length === 1, '标签 CI 必须且只能包含 Frontend 作业')
  const job = object(page.jobs[0])
  requireMatch(job.name === 'Frontend', '标签 CI 缺少 Frontend 作业')
  requireMatch(
    job.run_id === run.id &&
      job.run_attempt === run.run_attempt &&
      job.workflow_name === run.name &&
      job.head_sha === sha &&
      job.head_branch === tag &&
      job.status === 'completed' &&
      job.conclusion === 'success',
    'Frontend 作业与同标签精确源码不一致或未成功',
  )
  requireMatch(
    Array.isArray(job.labels) && job.labels.includes('ubuntu-24.04'),
    'Frontend 作业运行平台无效',
  )
  requireMatch(Array.isArray(job.steps), 'Frontend 作业缺少步骤')
  const executed = new Map<string, Fields>()
  for (const raw of job.steps) {
    const step = object(raw)
    requireMatch(typeof step.name === 'string', 'Frontend 作业步骤名称无效')
    if (requiredSteps.includes(step.name)) {
      requireMatch(!executed.has(step.name), 'Frontend 作业包含重复必需步骤')
      executed.set(step.name, step)
    }
  }
  let previous = -1
  for (const name of requiredSteps) {
    const step = executed.get(name)
    requireMatch(step && step.conclusion === 'success', 'Frontend 作业缺少成功完成的必需步骤')
    const number = positive(step.number)
    requireMatch(number > previous, 'Frontend 作业必需步骤顺序无效')
    previous = number
  }
}

export async function checkRelease(
  input: Evidence,
  read: Read,
  wait: (ms: number) => Promise<void> = pause,
) {
  requireMatch(version.test(input.tag), '发布标签格式无效')
  hash(input.sha)
  const deadline = performance.now() + 5400_000
  while (performance.now() < deadline) {
    const run = await latest(read, input)
    if (!run || run.status !== 'completed') {
      if (run)
        requireMatch(
          ['queued', 'in_progress', 'pending', 'requested', 'waiting'].includes(
            String(run.status),
          ) && run.conclusion === null,
          'CI 状态无效',
        )
      await wait(run ? 20000 : 10000)
      continue
    }
    requireMatch(run.conclusion === 'success', '同标签最新 CI 未成功')
    requireMatch(run.repository && object(run.repository).full_name === frontend, 'CI 运行仓库无效')
    requireMatch(run.path === '.github/workflows/ci.yml', 'CI 运行工作流无效')
    const path =
      frontend +
      '/actions/runs/' +
      positive(run.id) +
      '/attempts/' +
      positive(run.run_attempt) +
      '/jobs?per_page=100'
    const response = await read(path)
    verifyReleaseJobs(run, input.tag, input.sha, response)
    await verifyTags(read, input)
    // 标签与作业分多次读取。期间如有重跑，不得沿用上一次成功。
    const final = await latest(read, input)
    requireMatch(
      final &&
        final.id === run.id &&
        final.run_attempt === run.run_attempt &&
        final.run_number === run.run_number &&
        final.workflow_id === run.workflow_id &&
        final.updated_at === run.updated_at &&
        performance.now() < deadline,
      '核对期间 CI 已变化或超时',
    )
    verifyReleaseJobs(final, input.tag, input.sha, response)
    return { run: run.id, attempt: run.run_attempt }
  }
  throw new Error('等待同标签发布 CI 超时')
}

async function main() {
  const token = process.env.GH_TOKEN
  delete process.env.GH_TOKEN
  const tag = process.env.GITHUB_REF_NAME
  const sha = hash(process.env.GITHUB_SHA)
  requireMatch(
    token &&
      tag &&
      version.test(tag) &&
      process.env.GITHUB_EVENT_NAME === 'push' &&
      process.env.GITHUB_REF === 'refs/tags/' + tag &&
      process.env.GITHUB_REPOSITORY === frontend,
    '只允许正式仓库的标签推送',
  )
  const git = (...args: string[]) =>
    execFileSync('git', ['--no-replace-objects', ...args], { encoding: 'utf8', stdio: 'pipe' })
  const ref = 'refs/tags/' + tag
  requireMatch(
    git('rev-parse', 'HEAD').trim() === sha && git('rev-parse', ref + '^{commit}').trim() === sha,
    '前端标签、推送与实际检出不一致',
  )
  const input = {
    tag,
    sha,
    annotation: git('rev-parse', ref).trim(),
    source: git('show', 'HEAD:openapi/source.json'),
  }
  const result = await checkRelease(input, async (path) => {
    const headers = new Headers({ Accept: 'application/vnd.github+json' })
    // 后端为公开仓库。仅在本仓读取 CI 与标签时使用本仓凭据。
    if (path.startsWith(frontend + '/')) headers.set('Authorization', 'Bearer ' + token)
    const response = await fetch('https://api.github.com/repos/' + path, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    })
    requireMatch(response.ok, '无法读取发布核验原件')
    return response.json()
  })
  console.log('已核对双端标签与同标签精确前端 CI', tag, sha, result.run, result.attempt)
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : '发布核验失败')
    process.exitCode = 1
  })
}
