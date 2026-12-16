import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { assertions } from './ci-baseline-fixture.ts'

const repo = { full_name: 'Edgar-ycy/ryframe-vue3', id: 99 }
const ref = 'refs/pull/12/merge'
const workflow = '.github/workflows/ci.yml'
const cli = fileURLToPath(new URL('../ci-plan.ts', import.meta.url))
const gates = ['static', 'unit', 'build', 'browser', 'windows-smoke']
const fault = new URL(import.meta.url).searchParams.get('mock')

function event(base: string, head: string, merge: string) {
  return {
    number: 12,
    action: 'opened',
    repository: repo,
    pull_request: {
      id: 120,
      number: 12,
      state: 'open',
      merge_commit_sha: merge,
      base: { sha: base, ref: 'main', repo },
      head: { sha: head, ref: 'topic', repo },
    },
  }
}

function history(sha: string) {
  const jobs = assertions.map(([name, ...steps], i) => ({
    name,
    id: i + 10,
    workflow_name: 'CI',
    run_id: 1,
    run_attempt: 1,
    head_branch: 'main',
    head_sha: sha,
    status: 'completed',
    conclusion: i === 2 ? 'skipped' : 'success',
    labels: [i === 7 ? 'windows-2025' : 'ubuntu-24.04'],
    started_at: '2026-01-01T00:01:00Z',
    completed_at: '2026-01-01T00:05:00Z',
    steps: steps.map((step, index) => ({
      name: step,
      number: index + 1,
      status: 'completed',
      conclusion: 'success',
      started_at: '2026-01-01T00:02:00Z',
      completed_at: '2026-01-01T00:03:00Z',
    })),
  }))
  if (fault === 'source')
    jobs[3].steps = jobs[3].steps.filter((s) => s.name !== 'Verify pinned source')
  if (fault === 'install') jobs[7].steps[3].conclusion = 'cancelled'
  if (fault === 'cancelled') jobs[1].conclusion = 'cancelled'
  if (fault === 'skipped') jobs[6].conclusion = 'skipped'
  if (fault === 'missing') jobs.pop()
  if (fault === 'mixed') jobs[5].run_id = 4
  if (fault === 'identity') jobs[7].steps.at(-1)!.conclusion = 'skipped'
  if (fault === 'changed') jobs[4].id += 100
  return { total_count: jobs.length, jobs }
}

// 只在本测试启动的独立 CLI 进程中覆盖 fetch。非预期的请求不得被完整回退掩盖。
function mockActions() {
  const payload: ReturnType<typeof event> = JSON.parse(
    readFileSync(process.env.GITHUB_EVENT_PATH!, 'utf8'),
  )
  const pull = payload.pull_request
  const prefix = 'https://api.github.com/repos/' + repo.full_name + '/actions/'
  const base = {
    repository: repo,
    head_repository: repo,
    name: 'CI',
    path: workflow,
    workflow_id: 7,
    id: 1,
    run_number: 1,
    run_attempt: 1,
    event: 'push',
    head_branch: 'main',
    head_sha: pull.base.sha,
    status: 'completed',
    conclusion: 'success',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:06:00Z',
  }
  const current = {
    ...base,
    event: 'pull_request',
    head_branch: 'topic',
    head_sha: pull.head.sha,
    status: 'in_progress',
    conclusion: null,
    created_at: '2026-01-01T00:07:00Z',
    updated_at: '2026-01-01T00:07:00Z',
    id: 2,
    run_number: 2,
    pull_requests: [{ ...pull, number: fault === 'other-pr' ? 13 : 12 }],
  }
  if (fault === 'other-workflow') base.workflow_id = 8
  if (fault === 'other-commit') base.head_sha = pull.head.sha
  if (fault === 'other-run') current.head_sha = pull.merge_commit_sha
  if (fault === 'other-repo') current.head_repository = { ...repo, id: 100 }
  if (fault === 'late') base.updated_at = current.created_at
  if (fault === 'self') base.event = 'pull_request'
  if (fault === 'failed') base.conclusion = 'failure'
  globalThis.fetch = async (url, options) => {
    if (
      fault === 'offline-only' ||
      options?.redirect !== 'error' ||
      new Headers(options?.headers).has('authorization')
    )
      process.exit(7)
    if (fault === 'unavailable') return new Response(null, { status: 403 })
    if (url === prefix + 'runs/2') return Response.json(current)
    if (url === prefix + 'workflows/7/runs?branch=main&event=push&head_sha=' + pull.base.sha)
      return Response.json({ total_count: 1, workflow_runs: [base] })
    if (url === prefix + 'runs/1/attempts/1/jobs?per_page=100')
      return Response.json(history(pull.base.sha))
    process.exit(7)
  }
}

type Needs = Record<string, { result: string; outputs: Record<string, string> }>

function results(outputs: Record<string, string>, sha: string): Needs {
  const docs = outputs.mode === 'docs'
  const task = (active: boolean) =>
    active
      ? { result: 'success', outputs: { verified_commit: sha } }
      : { result: 'skipped', outputs: {} as Record<string, string> }
  return {
    plan: { result: 'success', outputs },
    documentation: task(docs),
    ...Object.fromEntries(gates.map((name) => [name, task(!docs)])),
  }
}

function exercise(dir: string) {
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'commit.gpgSign=false', '-c', 'core.autocrlf=false', ...args], {
      cwd: dir,
      encoding: 'utf8',
      windowsHide: true,
    }).trim()
  const revision = () => git('rev-parse', 'HEAD')
  const commit = (file: string, content: string) => {
    writeFileSync(join(dir, file), content)
    git('add', '--', file)
    git('commit', '--quiet', '-m', 'fixture')
    return revision()
  }
  git('init', '--quiet', '--initial-branch=main')
  git('config', 'user.name', 'CI fixture')
  git('config', 'user.email', 'test@example.invalid')
  const initial = commit('README.md', 'Old text\n')
  git('switch', '--quiet', '-c', 'topic')
  const head = commit('README.md', 'New text\n')
  git('switch', '--quiet', 'main')
  const base = commit('product.ts', 'export const value = 1\n')
  git('merge', '--quiet', '--no-ff', '-m', 'merge', 'topic')
  const merge = revision()
  const original = event(base, head, merge)
  const output = join(dir, 'outputs')
  const eventPath = join(dir, 'event.json')
  const invoke = (
    scenario: string,
    needs?: Needs,
    payload = original,
    override: Record<string, string> = {},
  ) => {
    writeFileSync(output, '')
    writeFileSync(eventPath, JSON.stringify(payload))
    const mock = new URL(import.meta.url)
    mock.searchParams.set('mock', scenario)
    const sha = payload.pull_request.merge_commit_sha
    return spawnSync(process.execPath, ['--import', mock.href, cli, needs ? 'required' : 'plan'], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        GH_TOKEN: '',
        GITHUB_TOKEN: '',
        GITHUB_ACTIONS: 'true',
        GITHUB_REPOSITORY: repo.full_name,
        GITHUB_REPOSITORY_ID: String(repo.id),
        GITHUB_WORKFLOW: 'CI',
        GITHUB_WORKFLOW_REF: repo.full_name + '/' + workflow + '@' + ref,
        GITHUB_WORKFLOW_SHA: sha,
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_REF: ref,
        GITHUB_SHA: sha,
        GITHUB_BASE_REF: 'main',
        GITHUB_HEAD_REF: 'topic',
        GITHUB_RUN_ID: '2',
        GITHUB_RUN_NUMBER: '2',
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_OUTPUT: output,
        RYFRAME_CI_NEEDS: JSON.stringify(needs),
        ...override,
      },
    })
  }
  const plan = (scenario: string, payload = original, override?: Record<string, string>) => {
    const child = invoke(scenario, undefined, payload, override)
    assert.equal(child.status, 0, scenario + ': ' + child.stderr)
    return Object.fromEntries(
      readFileSync(output, 'utf8')
        .trim()
        .split('\n')
        .map((entry) => entry.split('=')),
    ) as Record<string, string>
  }
  const full = { mode: 'full', scope_digest: 'full', regular: 'true', pinned: 'false' }
  const docs = plan('ok')
  assert.equal(docs.mode, 'docs')
  assert.match(docs.scope_digest, /^[0-9a-f]{64}$/u)
  for (const action of ['reopened', 'synchronize']) {
    assert.equal(plan('ok', { ...original, action }).mode, 'docs')
  }
  const trusted = results(docs, merge)
  assert.equal(invoke('ok', trusted).status, 0)
  assert.equal(invoke('changed', trusted).status, 1)
  assert.equal(invoke('install', trusted).status, 1)
  assert.equal(invoke('unavailable', trusted).status, 1)
  assert.equal(invoke('ok', results(full, merge)).status, 0)
  for (const result of ['cancelled', 'skipped', 'failure']) {
    const needs = results(docs, merge)
    needs.documentation.result = result
    assert.equal(invoke('ok', needs).status, 1)
  }
  const incomplete = results(docs, merge)
  delete incomplete.browser
  assert.equal(invoke('ok', incomplete).status, 1)
  assert.equal(invoke('ok', results(docs, head)).status, 1)
  for (const scenario of [
    'unavailable',
    'other-pr',
    'other-run',
    'other-repo',
    'other-commit',
    'other-workflow',
    'late',
    'self',
    'failed',
    'missing',
    'skipped',
    'cancelled',
    'source',
    'install',
    'mixed',
    'identity',
  ])
    assert.deepEqual(plan(scenario), full, scenario)
  for (const key of ['GITHUB_REF', 'GITHUB_WORKFLOW_REF', 'GITHUB_WORKFLOW_SHA', 'GH_TOKEN']) {
    assert.deepEqual(plan('offline-only', original, { [key]: 'invalid' }), full)
  }
  const fork = structuredClone(original)
  fork.pull_request.head.repo = { ...repo, id: 100 }
  const mismatched = event(initial, head, merge)
  for (const invalid of [fork, mismatched, { ...original, action: 'edited' }]) {
    assert.deepEqual(plan('offline-only', invalid), full)
  }
  // 分支包含的产品文件已被 main 独立吸收，不能只看合并结果。
  git('switch', '--quiet', 'topic')
  const hidden = commit('product.ts', 'export const value = 1\n')
  git('switch', '--quiet', '--detach', base)
  git('merge', '--quiet', '--no-ff', '-m', 'same product', 'topic')
  assert.equal(git('diff', '--name-only', base, 'HEAD'), 'README.md')
  assert.deepEqual(plan('offline-only', event(base, hidden, revision())), full)
  // 双亲仍为纯说明场景，但合并提交引入额外代码。
  git('switch', '--quiet', '--detach', merge)
  writeFileSync(join(dir, 'product.ts'), 'export const value = 2\n')
  git('commit', '--quiet', '--amend', '--no-edit', '--only', '--', 'product.ts')
  assert.deepEqual(plan('offline-only', event(base, head, revision())), full)
}

if (fault !== null) mockActions()
else {
  test('历史成功基线的准备步骤与当前工作流声明和次序一致', async () => {
    const { parse } = await import('yaml')
    type Step = { name?: string; uses?: string; run?: string; with?: Record<string, unknown> }
    const source = readFileSync(new URL('../../' + workflow, import.meta.url), 'utf8')
    const { jobs } = parse(source) as { jobs: Record<string, { name: string; steps: Step[] }> }
    for (const key of ['plan', 'required', ...gates]) {
      const { name, steps } = jobs[key]
      const expected = assertions.find(([job]) => job === name)
      assert.ok(expected, name)
      const firstCheck = steps.findIndex((step) => step.name !== undefined)
      assert.ok(firstCheck > 0, name)
      assert.equal(steps[1].with?.['node-version'], '24.21.0', name)
      const setup = steps.slice(0, firstCheck).map((step) => 'Run ' + (step.uses ?? step.run))
      assert.deepEqual([...setup, steps[firstCheck].name], expected.slice(1, firstCheck + 2), name)
    }
  })

  test('同仓纯说明 PR 仅在双亲、两段差异和匿名全量基线均可信时分流，Required 独立核对', (t) => {
    const parent = realpathSync(tmpdir())
    const dir = mkdtempSync(join(parent, 'ryframe-ci-pull-'))
    t.after(() => {
      assert.equal(dirname(realpathSync(dir)), parent)
      rmSync(dir, { recursive: true, force: true })
    })
    exercise(dir)
  })
}
