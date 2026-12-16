// 推送与 PR 共用脱敏步骤，只有推送测试的子进程启用下方模拟请求。
import { readFileSync } from 'node:fs'
import process from 'node:process'

const scenario = new URL(import.meta.url).searchParams
const fault = scenario.get('fault')
let payload = { before: '' }
try {
  if (scenario.has('push'))
    payload = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? '', 'utf8'))
} catch {
  // 事件损坏时生产入口必须先回退，不能发起请求。
}
const bridge = scenario.get('bridge')
const prior = scenario.get('prior') ?? payload.before
const head = process.env.GITHUB_SHA ?? ''
const repository = { full_name: 'Edgar-ycy/ryframe-vue3', id: 99 }
const at = (id: number, part: number) =>
  '2026-01-01T00:0' + id + ':' + String(part).padStart(2, '0') + 'Z'

function run(id: number, sha: string, conclusion: string | null) {
  return {
    id,
    head_sha: sha,
    head_branch: 'main',
    event: 'push',
    repository,
    head_repository: repository,
    name: 'CI',
    path: '.github/workflows/ci.yml',
    workflow_id: 7,
    run_number: id,
    run_attempt: 1,
    created_at: at(id, 0),
    updated_at: at(id, 50),
    status: conclusion ? 'completed' : 'in_progress',
    conclusion,
  }
}

const node = [
  'Run actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09',
  'Run actions/setup-node@820762786026740c76f36085b0efc47a31fe5020',
]
const install = [
  ...node,
  'Run ./.github/actions/setup-pnpm',
  'Run corepack pnpm install --frozen-lockfile',
]
const browser = [...install, 'Run corepack pnpm exec playwright install --with-deps chromium']
export const assertions = [
  ['Plan', ...node, 'Resolve CI scope'],
  ['Required', ...node, 'Validate required jobs'],
  ['Documentation (Node 24)'],
  [
    'Static Gate (Node 24)',
    ...install,
    'Verify pinned source',
    'Check contract',
    'Check static inputs',
  ],
  ['Unit Tests (Node 24)', ...browser, 'Check unit tests'],
  ['Production Build (Node 24)', ...install, 'Build and check budget'],
  ['Browser Smoke (Node 24)', ...browser, 'Check browser smoke'],
  ['Windows Smoke', ...install, 'Check Windows contract', 'Build on Windows'],
]
function tasks(id: number, sha: string) {
  const jobs = assertions.map(([name, ...steps], index) => {
    const skip =
      (id === 3 && fault === 'source-only' && [4, 6].includes(index)) ||
      index === 2 ||
      (id === 2 && index === 4 && fault === 'skipped')
    return {
      name,
      id: id * 100 + index,
      workflow_name: 'CI',
      run_id: id,
      run_attempt: 1,
      head_branch: 'main',
      head_sha: sha,
      status: 'completed',
      conclusion: skip ? 'skipped' : 'success',
      labels: [index === 7 ? 'windows-2025' : 'ubuntu-24.04'],
      started_at: at(id, 1),
      completed_at: at(id, 45),
      steps: skip
        ? []
        : steps.map((step, i) => ({
            name: step,
            number: i + 1,
            status: 'completed',
            conclusion: 'success',
            started_at: at(id, 5 + i),
            completed_at: at(id, 6 + i),
          })),
    }
  })
  if (id === 3) {
    for (const index of [5, 7]) {
      const steps = jobs[index].steps
      const full = steps[steps.length - 1]
      if (fault !== 'dual' && fault !== 'dual-missing') full.conclusion = 'skipped'
      const names =
        index === 5
          ? ['Build pinned source', 'Check build identity', 'Check pinned budget']
          : ['Build pinned Windows source', 'Check Windows identity']
      for (const name of names)
        steps.push({ ...full, name, number: steps.length + 1, conclusion: 'success' })
    }
    if (fault === 'missing-budget' || fault === 'dual-missing') jobs[5].steps.pop()
    if (fault === 'missing-identity') jobs[7].steps.pop()
    if (fault === 'pinned-install') jobs[7].steps[3].conclusion = 'skipped'
    if (fault === 'changed-pinned') jobs[5].id += 500
  }
  switch (fault) {
    case 'different-id':
      jobs[4].id += 1000
      break
    case 'missing-job':
      jobs.pop()
      break
    case 'duplicate-job':
      jobs[5] = jobs[3]
      break
    case 'stale':
      jobs[4].head_sha = '1'.repeat(40)
      break
    case 'attempt':
      jobs[3].run_attempt = 2
      break
    case 'wrong-run':
      jobs[3].run_id = 3
      break
    case 'source':
      jobs[3].steps.find((step) => step.name === 'Verify pinned source')!.conclusion = 'skipped'
      break
    case 'missing-step':
      jobs[4].steps.pop()
      break
    case 'failed-step':
      jobs[7].steps.find((step) => step.name === 'Build on Windows')!.conclusion = 'failure'
      break
    case 'failed-job':
      jobs[4].conclusion = 'failure'
      break
    case 'required':
      jobs[1].conclusion = 'cancelled'
      break
    case 'duplicate-step': {
      const steps = jobs[4].steps
      steps.push({ ...steps[steps.length - 1], number: steps.length + 1 })
      break
    }
    case 'missing-checkout':
      jobs[0].steps.shift()
      break
    case 'replaced-node':
      jobs[1].steps[1].name = 'Run actions/setup-node@' + '0'.repeat(40)
      break
    case 'failed-pnpm':
      jobs[3].steps[2].conclusion = 'failure'
      break
    case 'cancelled-install':
      jobs[5].steps[3].conclusion = 'cancelled'
      break
    case 'missing-chromium':
      jobs[4].steps.splice(4, 1)
      break
    case 'late-chromium': {
      const [first, second] = jobs[6].steps.slice(-2)
      const name = first.name
      first.name = second.name
      second.name = name
      break
    }
    case 'duplicate-setup':
      jobs[7].steps.push({ ...jobs[7].steps[0], number: jobs[7].steps.length + 1 })
      break
  }
  return { total_count: 8, jobs }
}

const mockPush: typeof fetch = async (url, options) => {
  const prefix = 'https://api.github.com/repos/Edgar-ycy/ryframe-vue3/actions/'
  if (
    process.env.GITHUB_EVENT_NAME !== 'push' ||
    new Headers(options?.headers).get('Authorization') !== 'Bearer offline' ||
    typeof url !== 'string' ||
    !url.startsWith(prefix) ||
    options?.redirect !== 'error'
  ) {
    process.exitCode = 7
    throw new Error('非预期的历史查询')
  }
  if (fault === 'unavailable') return new Response(null, { status: 503 })
  const current = run(bridge ? 4 : 3, head, null)
  const base = run(1, prior, 'success')
  if (url === prefix + 'runs/' + current.id) return Response.json(current)
  if (bridge && url === prefix + 'runs/3/attempts/1/jobs?per_page=100')
    return Response.json(tasks(3, payload.before))
  if (url === prefix + 'runs/1/attempts/1/jobs?per_page=100') return Response.json(tasks(1, prior))
  if (url === prefix + 'runs/2/attempts/1/jobs?per_page=100')
    return Response.json(tasks(2, payload.before))
  if (
    !url.startsWith(prefix + 'workflows/7/runs?branch=main&event=push&created=') ||
    !url.endsWith('&per_page=100&page=1')
  ) {
    process.exitCode = 7
    throw new Error('非预期的 GitHub 请求')
  }
  if (fault === 'repo') base.head_repository = { ...repository, id: 100 }
  if (fault === 'workflow') base.workflow_id = 8
  if (fault === 'branch') base.head_branch = 'other'
  if (fault === 'pr') base.event = 'pull_request'
  if (fault === 'future') base.updated_at = at(4, 0)
  if (fault === 'duplicate-run') base.id = 3
  if (fault === 'no-success') base.conclusion = 'cancelled'
  const runs = [current]
  if (bridge) runs.push(run(3, payload.before, 'success'))
  if (scenario.has('prior'))
    runs.push(run(2, bridge ?? payload.before, fault === 'skipped' ? 'success' : 'cancelled'))
  runs.push(base)
  return Response.json({
    total_count: runs.length + Number(fault === 'truncated'),
    workflow_runs: runs,
  })
}

if (scenario.has('push')) globalThis.fetch = mockPush
