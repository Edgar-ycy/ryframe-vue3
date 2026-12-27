import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parse } from 'yaml'
import { checkRelease } from '../verify-release.ts'

const frontend = 'Edgar-ycy/ryframe-vue3'
const backend = 'Edgar-ycy/ryframe'
const sha = 'a'.repeat(40)
const backendSha = 'b'.repeat(40)
const tag = 'v1.0.0'
const annotation = 'c'.repeat(40)
const backendTag = 'd'.repeat(40)
const repo = { full_name: frontend, id: 99 }
const at = (second: number) => '2026-12-27T00:00:' + String(second).padStart(2, '0') + 'Z'
const source =
  JSON.stringify(
    {
      schema_version: 1,
      backend_repository: backend,
      backend_commit: backendSha,
      openapi_path: 'openapi/openapi.json',
      openapi_version: '3.1.0',
      sha256: '1'.repeat(64),
    },
    null,
    2,
  ) + '\n'
const input = { tag, sha, annotation, source }

function fixture() {
  const names = [
    'Set up job',
    'Run actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09',
    'Run actions/setup-node@820762786026740c76f36085b0efc47a31fe5020',
    'Run ./.github/actions/setup-pnpm',
    'Run corepack pnpm install --frozen-lockfile',
    'Type check and build',
    'Complete job',
  ]
  const run = {
    id: 25,
    run_number: 7,
    run_attempt: 2,
    workflow_id: 41,
    name: 'CI',
    path: '.github/workflows/ci.yml',
    repository: repo,
    head_repository: repo,
    head_sha: sha,
    head_branch: tag,
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    created_at: at(0),
    updated_at: at(58),
  }
  const job = {
    name: 'Frontend',
    id: 31,
    run_id: run.id,
    run_attempt: run.run_attempt,
    workflow_name: run.name,
    head_sha: sha,
    head_branch: tag,
    status: 'completed',
    conclusion: 'success',
    labels: ['ubuntu-24.04'],
    steps: names.map((name, index) => ({
      name,
      number: index + 1,
      status: 'completed',
      conclusion: 'success',
    })),
  }
  const front = { ref: 'refs/tags/' + tag, object: { type: 'tag', sha: annotation } }
  const back = { ref: front.ref, object: { type: 'tag', sha: backendTag } }
  const label = { tag, sha: backendTag, object: { type: 'commit', sha: backendSha } }
  const page = {
    total_count: 2,
    workflow_runs: [run, { ...run, id: 26, head_branch: 'main', run_number: 8 }],
  }
  const seen: string[] = []
  const read = async (path: string) => {
    seen.push(path)
    switch (path) {
      case frontend + '/actions/workflows/ci.yml/runs?head_sha=' + sha + '&event=push&per_page=100':
        return structuredClone(page)
      case frontend + '/actions/runs/25/attempts/2/jobs?per_page=100':
        return { total_count: 1, jobs: [job] }
      case frontend + '/git/ref/tags/' + tag:
        return front
      case backend + '/git/ref/tags/' + tag:
        return back
      case backend + '/git/tags/' + backendTag:
        return label
      default:
        throw new Error('unexpected request ' + path)
    }
  }
  return { run, job, front, back, label, page, seen, read }
}

const noWait = async () => {
  throw new Error('unexpected wait')
}

test('发布只采信同标签最后一次精确 CI 与双端注释标签', async () => {
  const ok = fixture()
  assert.deepEqual(await checkRelease(input, ok.read, noWait), { run: 25, attempt: 2 })
  assert.equal(ok.seen.length, 6)

  const pending = fixture()
  pending.run.status = 'in_progress'
  Object.assign(pending.run, { conclusion: null })
  await checkRelease(input, pending.read, async (ms) => {
    assert.equal(ms, 20000)
    pending.run.status = 'completed'
    pending.run.conclusion = 'success'
  })

  const reject = async (mutate: (value: ReturnType<typeof fixture>) => void) => {
    const f = fixture()
    mutate(f)
    await assert.rejects(checkRelease(input, f.read, noWait))
  }
  for (const name of [
    'Run actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09',
    'Run actions/setup-node@820762786026740c76f36085b0efc47a31fe5020',
    'Run ./.github/actions/setup-pnpm',
    'Run corepack pnpm install --frozen-lockfile',
    'Type check and build',
  ]) {
    await reject(({ job }) => {
      job.steps = job.steps.filter((step) => step.name !== name)
    })
    await reject(({ job }) => {
      job.steps.find((step) => step.name === name)!.conclusion = 'skipped'
    })
  }
  await reject(({ job }) => {
    job.conclusion = 'failure'
  })
  await reject(({ job }) => {
    job.head_branch = 'main'
  })
  await reject(({ job }) => {
    job.steps.reverse()
    job.steps.forEach((step, index) => {
      step.number = index + 1
    })
  })
  await reject(({ run }) => {
    run.conclusion = 'failure'
  })
  await reject(({ run }) => {
    run.head_branch = 'main'
  })
  await reject(({ page }) => {
    page.total_count++
  })
  await reject(({ front }) => {
    front.object.sha = backendTag
  })
  await reject(({ back }) => {
    back.object.type = 'commit'
  })
  await reject(({ label }) => {
    label.object.sha = sha
  })

  const changed = fixture()
  await assert.rejects(
    checkRelease(
      input,
      async (path) => {
        if (changed.seen.length === 5) changed.run.run_attempt++
        return changed.read(path)
      },
      noWait,
    ),
    /已变化/,
  )
})

test('Release 工作流在创建发布前强制运行标签核验', () => {
  const workflow = parse(
    readFileSync(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8'),
  ) as {
    jobs: { publish: { steps: { run?: string; if?: string; 'continue-on-error'?: boolean }[] } }
  }
  const steps = workflow.jobs.publish.steps
  const checks = steps.filter((step) => step.run === 'node scripts/verify-release.ts')
  assert.equal(checks.length, 1)
  assert.equal(checks[0].if, undefined)
  assert.equal(checks[0]['continue-on-error'], undefined)
  for (const operation of ['gh release create', 'gh release edit']) {
    assert.ok(steps.findIndex((step) => step.run?.includes(operation)) > steps.indexOf(checks[0]))
  }
})
