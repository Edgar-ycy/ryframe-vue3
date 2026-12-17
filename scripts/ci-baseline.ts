import process from 'node:process'

const repository = 'Edgar-ycy/ryframe-vue3'
const workflow = '.github/workflows/ci.yml'
const main = 'refs/heads/main'

// GitHub 为未命名步骤生成的显示名。这里只核对实际执行记录，不推断运行环境等价。
const nodeSetup = [
  'Run actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09',
  'Run actions/setup-node@820762786026740c76f36085b0efc47a31fe5020',
]
const install = [
  ...nodeSetup,
  'Run ./.github/actions/setup-pnpm',
  'Run corepack pnpm install --frozen-lockfile',
]
const chromium = [...install, 'Run corepack pnpm exec playwright install --with-deps chromium']

const checks = {
  static: [
    'Static Gate (Node 24)',
    'Verify pinned source',
    'Check contract',
    'Check static inputs',
  ],
  unit: ['Unit Tests (Node 24)', 'Check unit tests'],
  build: ['Production Build (Node 24)', 'Build and check budget'],
  browser: ['Browser Smoke (Node 24)', 'Check browser smoke'],
  'windows-smoke': ['Windows Smoke', 'Check Windows contract', 'Build on Windows'],
} as const

type Job = keyof typeof checks
type RecordValue = Record<string, unknown>
type Execution = {
  job: Job
  sha: string
  run: number
  attempt: number
  id: number
  workflow: number
  alsoPinned?: boolean
}
export type Evidence = Execution & { fullPinned?: Execution }

const jobs = Object.keys(checks) as Job[]
const allNames = new Set<string>([
  'Plan',
  'Required',
  'Documentation (Node 24)',
  ...jobs.map((job) => checks[job][0]),
])
const pageSize = 100

function requireProof(ok: unknown): asserts ok {
  if (!ok) throw new Error('GitHub 作业或运行证据不完整')
}

function record(value: unknown): RecordValue {
  requireProof(value && typeof value === 'object' && !Array.isArray(value))
  return value as RecordValue
}

function positive(value: unknown): number {
  requireProof(typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
  return value
}

function timestamp(value: unknown) {
  requireProof(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/u.test(value))
  const date = Date.parse(value)
  requireProof(
    Number.isFinite(date) && new Date(date).toISOString() === value.replace('Z', '.000Z'),
  )
  return date
}

function matchRepo(repo: unknown) {
  const identity = record(repo)
  requireProof(
    identity.full_name === repository &&
      String(positive(identity.id)) === process.env.GITHUB_REPOSITORY_ID,
  )
}

function runIdentity(run: RecordValue, ref?: { pull: string } | { tag: string }) {
  const pullBranch = ref && 'pull' in ref ? ref.pull : undefined
  const branch = ref && 'tag' in ref ? ref.tag : (pullBranch ?? 'main')
  matchRepo(run.repository)
  matchRepo(run.head_repository)
  requireProof(
    run.event === (pullBranch ? 'pull_request' : 'push') &&
      run.head_branch === branch &&
      run.path === workflow &&
      run.name === 'CI' &&
      typeof run.head_sha === 'string' &&
      /^[0-9a-f]{40}$/u.test(run.head_sha) &&
      !/^0+$/u.test(run.head_sha),
  )
  return {
    sha: run.head_sha,
    id: positive(run.id),
    number: positive(run.run_number),
    attempt: positive(run.run_attempt),
    workflow: positive(run.workflow_id),
    created: timestamp(run.created_at),
  }
}

type Run = ReturnType<typeof runIdentity>

async function api(path: string, token?: string) {
  const headers = new Headers({ Accept: 'application/vnd.github+json' })
  if (token) headers.set('Authorization', 'Bearer ' + token)
  const response = await fetch('https://api.github.com/repos/' + repository + '/actions/' + path, {
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  })
  requireProof(response.ok)
  return record(await response.json())
}

function verifySteps(job: RecordValue, required: readonly string[], key?: Job) {
  const setup = !key ? nodeSetup : key === 'unit' || key === 'browser' ? chromium : install
  const names = [...setup, ...required]
  requireProof(
    job.conclusion === 'success' &&
      Array.isArray(job.steps) &&
      Array.isArray(job.labels) &&
      job.labels.length === 1 &&
      job.labels[0] === (key === 'windows-smoke' ? 'windows-2025' : 'ubuntu-24.04'),
  )
  let previous = 0
  let next = 0
  const start = timestamp(job.started_at)
  const end = timestamp(job.completed_at)
  for (const raw of job.steps) {
    const step = record(raw)
    const number = positive(step.number)
    requireProof(number > previous && typeof step.name === 'string')
    previous = number
    if (!names.includes(step.name)) continue
    requireProof(
      names[next++] === step.name && step.status === 'completed' && step.conclusion === 'success',
    )
    const began = timestamp(step.started_at)
    const finished = timestamp(step.completed_at)
    requireProof(start <= began && began <= finished && finished <= end)
  }
  requireProof(next === names.length)
}

function collectJobs(
  response: RecordValue,
  run: Run,
  closed: number,
  found: Map<Job, Evidence>,
  pinned: Map<Job, Execution>,
  tag?: string,
) {
  requireProof(
    Array.isArray(response.jobs) &&
      positive(response.total_count) === allNames.size &&
      response.jobs.length === allNames.size,
  )
  const byName = new Map<string, RecordValue>()
  const ids = new Set<number>()
  for (const raw of response.jobs) {
    const job = record(raw)
    const id = positive(job.id)
    requireProof(
      job.run_id === run.id &&
        job.run_attempt === run.attempt &&
        job.workflow_name === 'CI' &&
        job.head_branch === (tag ?? 'main') &&
        job.head_sha === run.sha &&
        job.status === 'completed' &&
        (job.conclusion === 'success' || job.conclusion === 'skipped') &&
        typeof job.name === 'string' &&
        allNames.has(job.name) &&
        !byName.has(job.name) &&
        !ids.has(id),
    )
    if (job.conclusion === 'success') {
      const start = timestamp(job.started_at)
      const end = timestamp(job.completed_at)
      requireProof(run.created <= start && start <= end && end <= closed)
    }
    ids.add(id)
    byName.set(job.name, job)
  }
  if (tag) requireProof(record(byName.get('Documentation (Node 24)')).conclusion === 'skipped')
  verifySteps(record(byName.get('Plan')), ['Resolve CI scope'])
  verifySteps(record(byName.get('Required')), ['Validate required jobs'])
  const current = new Map<Job, Execution>()
  const identities = new Map<Job, Execution>()
  for (const key of jobs) {
    const [name, ...steps] = checks[key]
    const job = record(byName.get(name))
    if (job.conclusion === 'skipped') continue
    const proof: Execution = {
      job: key,
      sha: run.sha,
      run: run.id,
      workflow: run.workflow,
      attempt: run.attempt,
      id: positive(job.id),
    }
    // 来源专用的构建走另一组断言，不能用来证明完整构建步骤已执行。
    if (key === 'build' || key === 'windows-smoke') {
      const full = steps[steps.length - 1]
      requireProof(Array.isArray(job.steps))
      const matches = job.steps.map(record).filter((step) => step.name === full)
      requireProof(matches.length === 1)
      const identity =
        key === 'build'
          ? ['Build pinned source', 'Check build identity', 'Check pinned budget']
          : ['Build pinned Windows source', 'Check Windows identity']
      if (tag) {
        // 标签的完整计划只运行普通构建，独立的发布步骤再构建精确来源。
        const actual = job.steps.map(record)
        for (const title of identity) {
          const steps = actual.filter((step) => step.name === title)
          requireProof(
            steps.length === 1 &&
              steps[0].status === 'completed' &&
              steps[0].conclusion === 'skipped',
          )
        }
      }
      const inactive = matches[0].status === 'completed' && matches[0].conclusion === 'skipped'
      const alsoPinned = job.steps
        .map(record)
        .some(
          (step) =>
            typeof step.name === 'string' &&
            identity.includes(step.name) &&
            step.conclusion !== 'skipped',
        )
      if (inactive || alsoPinned)
        verifySteps(job, key === 'build' ? identity : ['Check Windows contract', ...identity], key)
      if (!inactive && alsoPinned) proof.alsoPinned = true
      if (inactive) {
        identities.set(key, proof)
        continue
      }
    }
    verifySteps(job, steps, key)
    current.set(key, proof)
  }
  // 只有同轮两端均验明身份并实际完成静态、单测、浏览器，才另记为完整身份检查。
  if (
    identities.size === 2 &&
    current.size === 3 &&
    record(byName.get('Documentation (Node 24)')).conclusion === 'skipped' &&
    !pinned.size &&
    !found.has('build') &&
    !found.has('windows-smoke')
  ) {
    for (const [key, proof] of identities) pinned.set(key, proof)
  }
  for (const [key, proof] of current) {
    if (!found.has(key)) found.set(key, { ...proof, fullPinned: pinned.get(key) })
  }
}

// 标签必须在同一成功尝试内取得全部实际作业，禁止从 main 或历史运行补齐。
export function verifyReleaseJobs(runData: unknown, tag: string, sha: string, response: unknown) {
  const value = record(runData)
  requireProof(/^v\d+\.\d+\.\d+$/u.test(tag))
  const run = runIdentity(value, { tag })
  requireProof(run.sha === sha && value.status === 'completed' && value.conclusion === 'success')
  const found = new Map<Job, Evidence>()
  collectJobs(record(response), run, timestamp(value.updated_at), found, new Map(), tag)
  requireProof(found.size === jobs.length)
}

// 事件内的仓库和提交声明只用于定位，必须再对照本地真实双亲和公开的运行记录。
export function pullIdentity(payload: unknown, merge: string) {
  const env = process.env
  const event = record(payload)
  const pull = record(event.pull_request)
  const number = positive(event.number)
  const ref = 'refs/pull/' + number + '/merge'
  const base = record(pull.base)
  const head = record(pull.head)
  matchRepo(event.repository)
  matchRepo(base.repo)
  matchRepo(head.repo)
  requireProof(
    env.GITHUB_ACTIONS === 'true' &&
      env.GITHUB_EVENT_NAME === 'pull_request' &&
      env.GITHUB_REPOSITORY === repository &&
      env.GITHUB_WORKFLOW === 'CI' &&
      env.GITHUB_REF === ref &&
      env.GITHUB_WORKFLOW_REF === repository + '/' + workflow + '@' + ref &&
      env.GITHUB_WORKFLOW_SHA === merge &&
      env.GITHUB_SHA === merge &&
      env.GITHUB_BASE_REF === 'main' &&
      base.ref === 'main' &&
      typeof head.ref === 'string' &&
      head.ref.length > 0 &&
      head.ref !== 'main' &&
      env.GITHUB_HEAD_REF === head.ref &&
      (event.action === 'opened' ||
        event.action === 'reopened' ||
        event.action === 'synchronize') &&
      pull.number === number &&
      pull.state === 'open' &&
      pull.merge_commit_sha === merge &&
      typeof base.sha === 'string' &&
      typeof head.sha === 'string' &&
      base.sha !== head.sha,
  )
  return {
    number,
    id: positive(pull.id),
    action: event.action,
    branch: head.ref,
    base: base.sha,
    head: head.sha,
    merge,
  }
}

type Pull = ReturnType<typeof pullIdentity>

// PR 只用匿名读取。运行的 head_sha 是 PR 分支头，检出的 GITHUB_SHA 是合并提交。
export async function pullBaseEvidence(pull: Pull) {
  const env = process.env
  const raw = await api('runs/' + positive(Number(env.GITHUB_RUN_ID)))
  const current = runIdentity(raw, { pull: pull.branch })
  requireProof(
    current.sha === pull.head &&
      raw.status === 'in_progress' &&
      raw.conclusion === null &&
      String(current.id) === env.GITHUB_RUN_ID &&
      String(current.attempt) === env.GITHUB_RUN_ATTEMPT &&
      String(current.number) === env.GITHUB_RUN_NUMBER &&
      Array.isArray(raw.pull_requests) &&
      raw.pull_requests.length === 1,
  )
  const linked = record(raw.pull_requests[0])
  const base = record(linked.base)
  const head = record(linked.head)
  requireProof(
    linked.id === pull.id &&
      linked.number === pull.number &&
      base.sha === pull.base &&
      base.ref === 'main' &&
      head.sha === pull.head &&
      head.ref === pull.branch &&
      String(positive(record(base.repo).id)) === env.GITHUB_REPOSITORY_ID &&
      String(positive(record(head.repo).id)) === env.GITHUB_REPOSITORY_ID,
  )
  const response = await api(
    'workflows/' + current.workflow + '/runs?branch=main&event=push&head_sha=' + pull.base,
  )
  requireProof(
    response.total_count === 1 &&
      Array.isArray(response.workflow_runs) &&
      response.workflow_runs.length === 1,
  )
  const prior = record(response.workflow_runs[0])
  const run = runIdentity(prior)
  const closed = timestamp(prior.updated_at)
  requireProof(
    run.workflow === current.workflow &&
      run.sha === pull.base &&
      run.number < current.number &&
      run.id < current.id &&
      prior.status === 'completed' &&
      prior.conclusion === 'success' &&
      run.created <= closed &&
      closed < current.created,
  )
  const result = await api('runs/' + run.id + '/attempts/' + run.attempt + '/jobs?per_page=100')
  const found = new Map<Job, Evidence>()
  collectJobs(result, run, closed, found, new Map())
  // 禁止跨运行拼接、只核对来源的构建或只执行说明检查的运行充当全量基线。
  requireProof(
    found.size === jobs.length &&
      Array.isArray(result.jobs) &&
      result.jobs.some(
        (job) => job.name === 'Documentation (Node 24)' && job.conclusion === 'skipped',
      ) &&
      found.get('build')?.alsoPinned === found.get('windows-smoke')?.alsoPinned,
  )
  return { pull, current, run, closed, checks: [...found.values()] }
}

// 只定位成功执行的 Git 比较起点。不能从作业状态或镜像标签推断环境等价。
export async function historicalBases(
  payload: unknown,
  head: string,
  token: string | undefined,
): Promise<Evidence[]> {
  const env = process.env
  const event = record(payload)
  requireProof(
    env.GITHUB_ACTIONS === 'true' &&
      env.GITHUB_EVENT_NAME === 'push' &&
      env.GITHUB_REF === main &&
      env.GITHUB_REPOSITORY === repository &&
      env.GITHUB_WORKFLOW_REF === repository + '/' + workflow + '@' + main &&
      env.GITHUB_WORKFLOW_SHA === head &&
      env.GITHUB_SHA === head &&
      event.ref === main &&
      event.after === head &&
      event.forced === false &&
      event.deleted === false &&
      event.created === false &&
      token,
  )
  matchRepo(event.repository)
  const raw = await api('runs/' + positive(Number(env.GITHUB_RUN_ID)), token)
  const current = runIdentity(raw)
  requireProof(
    current.sha === head &&
      raw.status === 'in_progress' &&
      raw.conclusion === null &&
      String(current.id) === env.GITHUB_RUN_ID &&
      String(current.attempt) === env.GITHUB_RUN_ATTEMPT &&
      String(current.number) === env.GITHUB_RUN_NUMBER,
  )
  const found = new Map<Job, Evidence>()
  const pinned = new Map<Job, Execution>()
  const seen = new Set<number>()
  let last = Infinity
  let count: number | undefined
  const query =
    'workflows/' +
    current.workflow +
    '/runs?branch=main&event=push&created=' +
    encodeURIComponent('<=' + String(raw.created_at)) +
    '&per_page=' +
    pageSize
  for (let page = 1; ; page++) {
    const response = await api(query + '&page=' + page, token)
    count ??= positive(response.total_count)
    requireProof(
      response.total_count === count &&
        Array.isArray(response.workflow_runs) &&
        response.workflow_runs.length === Math.min(pageSize, count - seen.size),
    )
    const completed: { run: Run; closed: number }[] = []
    for (const value of response.workflow_runs) {
      const data = record(value)
      const run = runIdentity(data)
      requireProof(run.workflow === current.workflow && !seen.has(run.id) && run.number < last)
      last = run.number
      if (seen.size === 0) {
        requireProof(
          run.id === current.id &&
            run.sha === head &&
            run.number === current.number &&
            run.attempt === current.attempt &&
            run.created === current.created &&
            data.status === 'in_progress' &&
            data.conclusion === null,
        )
      } else {
        requireProof(run.id < current.id && run.created < current.created)
        if (data.status === 'completed' && data.conclusion === 'success') {
          const closed = timestamp(data.updated_at)
          requireProof(run.created <= closed && closed < current.created)
          completed.push({ run, closed })
        } else {
          requireProof(
            data.status === 'completed'
              ? [
                  'failure',
                  'cancelled',
                  'skipped',
                  'neutral',
                  'timed_out',
                  'action_required',
                  'stale',
                  'startup_failure',
                ].includes(String(data.conclusion))
              : ['queued', 'in_progress', 'pending', 'requested', 'waiting'].includes(
                  String(data.status),
                ) && data.conclusion === null,
          )
        }
      }
      seen.add(run.id)
    }
    for (const { run, closed } of completed) {
      const response = await api(
        'runs/' + run.id + '/attempts/' + run.attempt + '/jobs?per_page=100',
        token,
      )
      collectJobs(response, run, closed, found, pinned)
      if (found.size === jobs.length) {
        // 摘要按固定作业顺序计算，不依赖分页顺序或各作业的最近成功时间。
        return jobs.map((key) => {
          const proof = found.get(key)
          requireProof(proof)
          return proof
        })
      }
    }
    requireProof(seen.size < count)
  }
}
