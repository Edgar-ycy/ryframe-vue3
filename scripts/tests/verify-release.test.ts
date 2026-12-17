import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import process from 'node:process'
import test from 'node:test'
import { parse } from 'yaml'
import { historicalBases } from '../ci-baseline.ts'
import { checkRelease } from '../verify-release.ts'
import { assertions } from './ci-baseline-fixture.ts'

const frontend = 'Edgar-ycy/ryframe-vue3'
const backend = 'Edgar-ycy/ryframe'
const sha = 'a'.repeat(40)
const backendSha = 'b'.repeat(40)
const tag = 'v1.0.0'
const annotation = 'c'.repeat(40)
const backendTag = 'd'.repeat(40)
const repo = { full_name: frontend, id: 99 }
const at = (second: number) => '2026-12-17T00:00:' + String(second).padStart(2, '0') + 'Z'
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
  const jobs = assertions.map(([name, ...steps], index) => {
    const skipped =
      index === 5
        ? ['Build pinned source', 'Check build identity', 'Check pinned budget']
        : index === 7
          ? ['Build pinned Windows source', 'Check Windows identity']
          : []
    return {
      name,
      id: index + 31,
      run_id: run.id,
      run_attempt: run.run_attempt,
      workflow_name: run.name,
      head_sha: sha,
      head_branch: tag,
      status: 'completed',
      conclusion: index === 2 ? 'skipped' : 'success',
      labels: [index === 7 ? 'windows-2025' : 'ubuntu-24.04'],
      started_at: at(1),
      completed_at: at(50),
      steps: [...steps, ...skipped].map((step, i) => ({
        name: step,
        number: i + 1,
        status: 'completed',
        conclusion: skipped.includes(step) ? 'skipped' : 'success',
        started_at: at(2),
        completed_at: at(48),
      })),
    }
  })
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
        return { total_count: jobs.length, jobs }
      case frontend + '/git/ref/tags/' + tag:
        return front
      case backend + '/git/ref/tags/' + tag:
        return back
      case backend + '/git/tags/' + backendTag:
        return label
      default:
        throw new Error('unexpected request')
    }
  }
  return { run, jobs, front, back, label, page, seen, read }
}

const noWait = async () => {
  throw new Error('unexpected wait')
}

test('发布只采信当前标签最后一次完整 CI 及对应的后端注释标签', async (t) => {
  const original = process.env.GITHUB_REPOSITORY_ID
  t.after(() => {
    if (original === undefined) delete process.env.GITHUB_REPOSITORY_ID
    else process.env.GITHUB_REPOSITORY_ID = original
  })
  process.env.GITHUB_REPOSITORY_ID = '99'
  const ok = fixture()
  assert.deepEqual(await checkRelease(input, ok.read, noWait), { run: 25, attempt: 2 })
  assert.equal(ok.seen.length, 6)
  const pending = fixture()
  pending.run.status = 'in_progress'
  Object.assign(pending.run, { conclusion: null })
  let waits = 0
  await checkRelease(input, pending.read, async (ms) => {
    assert.equal(++waits, 1)
    assert.equal(ms, 20000)
    pending.run.status = 'completed'
    pending.run.conclusion = 'success'
  })
  const reject = async (mutate: (value: ReturnType<typeof fixture>) => void) => {
    const f = fixture()
    mutate(f)
    await assert.rejects(checkRelease(input, f.read, noWait))
  }
  for (const index of [0, 1, 3, 4, 5, 6, 7]) {
    await reject(({ jobs }) => {
      jobs.splice(index, 1)
    })
    for (const result of ['failure', 'cancelled', 'skipped']) {
      await reject(({ jobs }) => {
        jobs[index].conclusion = result
      })
      await reject(({ jobs }) => {
        jobs[index].steps[0].conclusion = result
      })
    }
    await reject(({ jobs }) => {
      jobs[index].run_attempt = 1
    })
    await reject(({ jobs }) => {
      jobs[index].head_branch = 'main'
    })
  }
  await reject(({ jobs }) => {
    jobs[1].steps.pop()
  })
  await reject(({ jobs }) => {
    jobs[5].steps.at(-1)!.conclusion = 'success'
  })
  await reject(({ jobs }) => {
    jobs[7].steps.pop()
  })
  await reject(({ jobs }) => {
    jobs[2].conclusion = 'success'
  })
  await reject(({ jobs }) => {
    jobs[1].id = jobs[0].id
  })
  await reject(({ jobs }) => {
    jobs[4].head_sha = backendSha
  })
  await reject(({ run }) => {
    run.head_branch = 'main'
  })
  await reject(({ run }) => {
    run.head_sha = backendSha
  })
  await reject(({ run }) => {
    run.event = 'workflow_dispatch'
  })
  await reject(({ run }) => {
    run.path = '.github/workflows/other.yml'
  })
  await reject(({ page }) => {
    page.total_count++
  })
  await reject(({ page }) => {
    Object.assign(page.workflow_runs[1], { head_branch: tag, conclusion: 'failure' })
  })
  await reject(({ front }) => {
    front.object.sha = backendTag
  })
  await reject(({ back }) => {
    back.object.type = 'commit'
  })
  await reject(({ back }) => {
    back.ref = 'refs/tags/v1.0.1'
  })
  await reject(({ label }) => {
    label.tag = 'v1.0.1'
  })
  await reject(({ label }) => {
    label.sha = annotation
  })
  await reject(({ label }) => {
    label.object.type = 'tag'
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
  await assert.rejects(
    checkRelease({ ...input, source: source.replace(backend, 'other/ryframe') }, ok.read, noWait),
  )
})

test('主线成功基线拒绝借用标签运行或标签作业', async (t) => {
  const env = {
    GITHUB_ACTIONS: 'true',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_REPOSITORY: frontend,
    GITHUB_REPOSITORY_ID: '99',
    GITHUB_SHA: sha,
    GITHUB_WORKFLOW_SHA: sha,
    GITHUB_WORKFLOW_REF: frontend + '/.github/workflows/ci.yml@refs/heads/main',
    GITHUB_RUN_ID: '27',
    GITHUB_RUN_NUMBER: '9',
    GITHUB_RUN_ATTEMPT: '1',
  }
  const prior = new Map(Object.keys(env).map((name) => [name, process.env[name]]))
  t.after(() => {
    for (const [name, value] of prior) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  Object.assign(process.env, env)
  const { run, jobs } = fixture()
  run.head_branch = 'main'
  for (const job of jobs) job.head_branch = 'main'
  const current = {
    ...run,
    id: 27,
    run_number: 9,
    run_attempt: 1,
    status: 'in_progress',
    conclusion: null,
    created_at: at(59),
  }
  const event = {
    repository: repo,
    ref: env.GITHUB_REF,
    after: sha,
    created: false,
    forced: false,
    deleted: false,
  }
  t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0]) => {
    const url = String(input)
    if (url.endsWith('/actions/runs/27')) return Response.json(current)
    if (url.includes('/actions/workflows/41/runs?branch=main&event=push&'))
      return Response.json({ total_count: 2, workflow_runs: [current, run] })
    if (url.endsWith('/actions/runs/25/attempts/2/jobs?per_page=100'))
      return Response.json({ total_count: 8, jobs })
    throw new Error('unexpected request')
  })
  const select = () => historicalBases(event, sha, 'mock')
  assert.equal((await select()).length, 5)
  run.head_branch = tag
  await assert.rejects(select())
  run.head_branch = 'main'
  jobs[1].head_branch = tag
  await assert.rejects(select())
})

test('发布工作流在创建或更新之前强制核验完整标签 CI', () => {
  const workflow = (name: string) =>
    parse(
      readFileSync(new URL('../../.github/workflows/' + name + '.yml', import.meta.url), 'utf8'),
    )
  const ci = workflow('ci')
  const release = workflow('release')
  assert.deepEqual(ci.on.push.tags, release.on.push.tags)
  const jobs = ci.jobs as Record<string, { name: string; steps: { name?: string }[] }>
  assert.deepEqual(
    Object.values(jobs)
      .map((job) => job.name)
      .sort(),
    assertions.map(([name]) => name).sort(),
  )
  for (const [name, ...steps] of assertions) {
    const job = Object.values(jobs).find((item) => item.name === name)!
    for (const step of steps.filter((step) => !step.startsWith('Run '))) {
      assert.equal(job.steps.filter((item) => item.name === step).length, 1)
    }
  }
  const steps = release.jobs.publish.steps as {
    run?: string
    if?: string
    'continue-on-error'?: boolean
  }[]
  const checks = steps.filter((step) => step.run === 'node scripts/verify-release.ts')
  assert.equal(checks.length, 1)
  assert.equal(checks[0].if, undefined)
  assert.equal(checks[0]['continue-on-error'], undefined)
  for (const operation of ['gh release create', 'gh release edit']) {
    const index = steps.findIndex((step) => step.run?.includes(operation))
    assert.ok(index > steps.indexOf(checks[0]))
    assert.equal(steps[index].if, undefined)
  }
})
