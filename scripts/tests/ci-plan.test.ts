import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

type Mode = 'docs' | 'full' | 'contract-source'
type JobResult = {
  result?: string
  outputs?: {
    mode?: string
    scope_digest?: string
    pinned?: string
    regular?: string
    verified_commit?: string
  }
}
type Needs = Record<string, JobResult> & {
  plan: JobResult & {
    outputs: { mode?: string; scope_digest?: string; pinned?: string; regular?: string }
  }
}

const cli = fileURLToPath(new URL('../ci-plan.ts', import.meta.url))
const fullJobs = ['static', 'unit', 'build', 'browser', 'windows-smoke']

const historyMock = (query: string) => [
  '--import',
  new URL('./ci-baseline-fixture.ts?push&' + query, import.meta.url).href,
]
const fixtureSha = '1'.repeat(40)
function context(sha: string, event: string, query: string) {
  const id = new URLSearchParams(query).has('bridge') ? '4' : '3'
  return {
    ...process.env,
    GH_TOKEN: event === 'push' ? 'offline' : '',
    GITHUB_ACTIONS: 'true',
    GITHUB_REPOSITORY: 'Edgar-ycy/ryframe-vue3',
    GITHUB_REPOSITORY_ID: '99',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_RUN_ID: id,
    GITHUB_RUN_NUMBER: id,
    GITHUB_REF: 'refs/heads/main',
    GITHUB_WORKFLOW_REF: 'Edgar-ycy/ryframe-vue3/.github/workflows/ci.yml@refs/heads/main',
    GITHUB_WORKFLOW_SHA: sha,
    GITHUB_EVENT_NAME: event,
    GITHUB_SHA: sha,
  }
}

function repository(t: TestContext) {
  const parent = realpathSync(tmpdir())
  const directory = mkdtempSync(join(parent, 'ryframe-ci-plan-'))
  t.after(() => {
    assert.equal(dirname(realpathSync(directory)), parent)
    rmSync(directory, { recursive: true, force: true })
  })

  const cwd = join(directory, 'repo')
  mkdirSync(cwd)
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'commit.gpgSign=false', '-c', 'core.autocrlf=false', ...args], {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
    }).trim()
  const write = (path: string, content: string) => {
    const file = join(cwd, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
  const head = () => git('rev-parse', 'HEAD')
  const commit = () => {
    git('add', '--all')
    git('commit', '--quiet', '-m', 'test change')
    return head()
  }

  git('init', '--quiet', '--initial-branch=main')
  git('config', '--local', 'user.name', 'CI plan fixture')
  git('config', '--local', 'user.email', 'ci-plan@example.invalid')
  write('README.md', 'Old readme\n')
  write('ARCHITECTURE.en.md', 'Old architecture\n')
  write('CHANGELOG.md', 'Old changelog\n')
  write('src/index.ts', 'export const value = 0\n')
  const base = commit()

  function plan(event: string, payload: string | object, sha = head(), query = '') {
    const eventPath = join(directory, 'event.json')
    const output = join(directory, 'output.txt')
    writeFileSync(eventPath, typeof payload === 'string' ? payload : JSON.stringify(payload))
    writeFileSync(output, 'existing=retained\n')
    const result = spawnSync(process.execPath, [...historyMock(query), cli, 'plan'], {
      cwd,
      encoding: 'utf8',
      env: {
        ...context(sha, event, query),
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_OUTPUT: output,
      },
    })
    assert.equal(result.status, 0, result.stderr)
    return readFileSync(output, 'utf8')
  }

  const push = (before = base, after = head(), ref = 'refs/heads/main') => ({
    ref,
    before,
    after,
    repository: { full_name: 'Edgar-ycy/ryframe-vue3', id: 99 },
    forced: false,
    deleted: false,
    created: false,
  })

  function run(command: string, before: string, needs?: Needs, mock = '') {
    const eventPath = join(directory, 'event.json')
    writeFileSync(eventPath, JSON.stringify(push(before)))
    const args =
      command === 'required'
        ? historyMock(mock)
        : mock
          ? ['--import', new URL('./ci-source-fetch.ts?response=' + mock, import.meta.url).href]
          : []
    return spawnSync(process.execPath, [...args, cli, command], {
      cwd,
      encoding: 'utf8',
      env: {
        ...context(head(), 'push', mock),
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_OUTPUT: join(directory, 'receipt.txt'),
        RYFRAME_CI_NEEDS: JSON.stringify(needs),
      },
    })
  }
  const receipt = () => readFileSync(join(directory, 'receipt.txt'), 'utf8')
  return { base, commit, git, head, plan, push, write, run, receipt }
}

function expectMode(
  actual: string,
  expected: Mode,
  expectedPin?: boolean,
  expectedRegular?: boolean,
) {
  const digest = actual.split('\n')[2]?.replace(/^scope_digest=/u, '') ?? ''
  const selected = actual.split('\n')[3]?.replace(/^pinned=/u, '') ?? ''
  const regular = actual.split('\n')[4]?.replace(/^regular=/u, '') ?? ''
  assert.match(regular, /^(?:true|false)$/u)
  if (
    expectedRegular !== undefined ||
    expected !== 'full' ||
    selected === 'false' ||
    digest === 'full'
  )
    assert.equal(regular, String(expectedRegular ?? expected === 'full'))
  assert.match(selected, /^(?:true|false)$/u)
  if (expectedPin !== undefined || expected !== 'full')
    assert.equal(selected, String(expectedPin ?? expected === 'contract-source'))
  assert.match(digest, expected === 'full' ? /^(?:full|[0-9a-f]{64})$/u : /^[0-9a-f]{64}$/u)
  assert.equal(
    actual,
    `existing=retained\nmode=${expected}\nscope_digest=${digest}\npinned=${selected}\nregular=${regular}\n`,
  )
  return digest
}

test('纯说明推送核对实际检出，PR 缺少事件字段或检出提交不符时执行完整门禁', (t) => {
  const repo = repository(t)
  repo.git('switch', '--quiet', '-c', 'topic')
  repo.write('README.md', 'New readme\n')
  repo.write('ARCHITECTURE.en.md', 'New architecture\n')
  repo.write('CHANGELOG.md', 'New changelog\n')
  const topic = repo.commit()
  repo.git('switch', '--quiet', 'main')
  repo.git('merge', '--quiet', '--no-ff', '-m', 'synthetic merge', topic)
  const merge = repo.head()

  expectMode(repo.plan('push', repo.push()), 'docs')
  const payload = { pull_request: { base: { sha: repo.base }, head: { sha: topic } } }
  expectMode(repo.plan('pull_request', payload, merge), 'full')
  expectMode(repo.plan('pull_request', payload, topic), 'full')
})

test('产品源码、混合、未知 Markdown、CI 与删除均执行完整门禁', (t) => {
  const repo = repository(t)
  for (const [path, contents, mixed] of [
    ['src/index.ts', 'export const value = 1\n', false],
    ['src/index.ts', 'export const value = 2\n', true],
    ['docs/extra.md', 'Unknown documentation\n', false],
    ['openapi/openapi.json', '{}\n', true],
    ['.github/workflows/ci.yml', 'name: CI\n', false],
  ] as const) {
    const before = repo.head()
    repo.write(path, contents)
    if (mixed) repo.write('README.md', `New readme at ${before}\n`)
    repo.commit()
    expectMode(repo.plan('push', repo.push(before)), 'full')
  }

  const before = repo.head()
  repo.git('rm', '--quiet', 'README.md')
  repo.git('commit', '--quiet', '-m', 'delete readme')
  expectMode(repo.plan('push', repo.push(before)), 'full')
})

test('受认可文档的权限或对象类型变化执行完整门禁', (t) => {
  const repo = repository(t)
  repo.git('update-index', '--chmod=+x', 'README.md')
  repo.git('commit', '--quiet', '-m', 'change mode')
  expectMode(repo.plan('push', repo.push()), 'full')

  const before = repo.head()
  const blob = repo.git('rev-parse', 'HEAD:README.md')
  repo.git('update-index', '--cacheinfo', `120000,${blob},README.md`)
  repo.git('commit', '--quiet', '-m', 'change path type')
  expectMode(repo.plan('push', repo.push(before)), 'full')
})

test('改动文档的命令或代码示例时执行完整门禁', (t) => {
  const repo = repository(t)
  for (const [example, expected] of [
    ['Install with `corepack pnpm install`.\n', 'full'],
    ['Use `corepack pnpm install` once.\n', 'docs'],
    ['Use `corepack pnpm install` once.\n\n```bash\ncat <<EOF\n# output\nEOF\n```\n', 'full'],
    ['Use `corepack pnpm install` once.\n\n```bash\ncat <<EOF\n# updated\nEOF\n```\n', 'full'],
  ] as const) {
    const before = repo.head()
    repo.write('README.md', example)
    repo.commit()
    expectMode(repo.plan('push', repo.push(before)), expected)
  }
})

test('引用、列表围栏和缩进代码正文有变化时执行完整门禁', (t) => {
  const repo = repository(t)
  const sections = [
    '> 原说明\n>\n> ```bash\n> corepack pnpm check\n> ```\n',
    '- ```bash\n  corepack pnpm check\n  ```\n\n原说明\n',
    '1. > ~~~bash\n   > corepack pnpm check\n   > ~~~\n\n原说明\n',
    '原说明\n\n    corepack pnpm check\n',
    '# 原说明\n    corepack pnpm check\n',
    '原说明\n\n\tcorepack pnpm check\n',
    '原说明\n\n    > corepack pnpm check\n',
    '> 原说明\n>\n>     corepack pnpm check\n',
    '- 原说明\n\n      corepack pnpm check\n',
  ]
  for (const example of sections) {
    repo.write('README.md', example)
    const before = repo.commit()
    const translated = example.replace('原说明', '修改说明')
    repo.write('README.md', translated)
    const after = repo.commit()
    expectMode(repo.plan('push', repo.push(before)), 'docs')

    repo.write('README.md', translated.replace('pnpm check', 'pnpm build'))
    repo.commit()
    expectMode(repo.plan('push', repo.push(after)), 'full')
  }
})

test('引用与缩进的普通说明保留文档模式', (t) => {
  const repo = repository(t)
  const source = '> 原说明\n\n- 列表\n\n    原说明\n\n普通段落\n    原说明\n'
  repo.write('README.md', source)
  const before = repo.commit()
  repo.write('README.md', source.replaceAll('原说明', '修改说明'))
  repo.commit()
  expectMode(repo.plan('push', repo.push(before)), 'docs')
})

test('标签、未知事件、无变更或不可核验的基线执行完整门禁', (t) => {
  const repo = repository(t)
  repo.write('README.md', 'New readme\n')
  const head = repo.commit()
  repo.git('branch', 'unrelated', repo.base)
  repo.git('switch', '--quiet', 'unrelated')
  repo.write('README.md', 'Different history\n')
  const unrelated = repo.commit()
  repo.git('switch', '--quiet', 'main')
  repo.git('tag', '-a', 'tag-object', '-m', 'annotated object', repo.base)
  const tagObject = repo.git('rev-parse', 'refs/tags/tag-object')

  for (const [event, payload, sha] of [
    ['push', repo.push(repo.base, head, 'refs/tags/v1.0.0'), head],
    ['workflow_dispatch', repo.push(), head],
    ['pull_request_target', { pull_request: { base: { sha: repo.base } } }, head],
    ['push', repo.push('0'.repeat(40)), head],
    ['push', repo.push('a'.repeat(40)), head],
    ['push', repo.push('HEAD~1'), head],
    ['push', repo.push(unrelated), head],
    ['push', repo.push(tagObject), head],
    ['push', repo.push(head), head],
    ['push', '{broken', head],
    ['push', repo.push(repo.base, unrelated), head],
  ] as const) {
    expectMode(repo.plan(event, payload, sha), 'full')
  }
})

function successfulNeeds(
  mode: Mode,
  sha = fixtureSha,
  digest = 'full',
  pinned = mode === 'contract-source',
  regular = mode === 'full' && (!pinned || digest === 'full'),
): Needs {
  return {
    plan: {
      result: 'success',
      outputs: { mode, scope_digest: digest, pinned: String(pinned), regular: String(regular) },
    },
    documentation: {
      result: mode === 'docs' ? 'success' : 'skipped',
      outputs: mode === 'docs' ? { verified_commit: sha } : {},
    },
    ...Object.fromEntries(
      fullJobs.map((job) => [
        job,
        {
          outputs:
            mode === 'full' || (mode === 'contract-source' && !['unit', 'browser'].includes(job))
              ? { verified_commit: sha }
              : {},
          result:
            mode === 'full' || (mode === 'contract-source' && !['unit', 'browser'].includes(job))
              ? 'success'
              : 'skipped',
        },
      ]),
    ),
  }
}

function required(needs: Needs | null) {
  return spawnSync(process.execPath, [cli, 'required'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_SHA: fixtureSha,
      RYFRAME_CI_NEEDS: JSON.stringify(needs),
    },
  })
}

test('Required 接受两个计划中所有必需任务成功', (t) => {
  const repo = repository(t)
  repo.write('README.md', 'new')
  const head = repo.commit()
  const hash = expectMode(repo.plan('push', repo.push()), 'docs')
  for (const mode of ['docs', 'full'] as const) {
    const result =
      mode === 'docs'
        ? repo.run('required', repo.base, successfulNeeds(mode, head, hash))
        : required(successfulNeeds(mode))
    assert.equal(result.status, 0, result.stderr)
  }
  const skipped = successfulNeeds('docs', head, hash)
  skipped.documentation.result = 'skipped'
  assert.equal(repo.run('required', repo.base, skipped).status, 1)
  const allRan = successfulNeeds('docs', head, hash)
  allRan.static.result = 'success'
  assert.equal(repo.run('required', repo.base, allRan).status, 1)
  const missing = successfulNeeds('docs', head, hash)
  delete missing.documentation.outputs
  assert.equal(repo.run('required', repo.base, missing).status, 1)
  const fallback = successfulNeeds('full', head, 'full', true)
  assert.equal(repo.run('required', repo.base, fallback).status, 0)
  fallback.browser.result = 'skipped'
  assert.equal(repo.run('required', repo.base, fallback).status, 1)
})

test('Required 拒绝计划失败、漏传、必需任务漏跑或无效结果', () => {
  const invalidNeeds: ((needs: Needs) => void)[] = [
    (needs) => {
      needs.plan.result = 'failure'
    },
    (needs) => {
      needs.plan.outputs = {}
    },
    (needs) => {
      needs.plan.outputs.mode = 'unknown'
    },
    (needs) => {
      delete needs.static
    },
    (needs) => {
      delete needs.documentation
    },
    (needs) => {
      needs.browser.result = 'skipped'
    },
    (needs) => {
      needs.unit.result = 'cancelled'
    },
    (needs) => {
      needs.build.result = 'failure'
    },
    (needs) => {
      needs['windows-smoke'].result = 'unknown'
    },
    (needs) => {
      needs.static = {}
    },
    (needs) => {
      needs.static.outputs = {}
    },
    (needs) => {
      needs.static.outputs = { verified_commit: '2'.repeat(40) }
    },
    (needs) => {
      needs.documentation.result = 'cancelled'
    },
    (needs) => {
      needs.unexpected = { result: 'success' }
    },
  ]
  for (const mutate of invalidNeeds) {
    const needs = successfulNeeds('full')
    mutate(needs)
    const result = required(needs)
    assert.equal(result.status, 1, JSON.stringify(needs))
    assert.notEqual(result.stderr, '')
  }
  assert.equal(required(null).status, 1)
})

test('仅正式来源提交变化时独立核对上游、两端构建和 Required', (t) => {
  const repo = repository(t)
  const file = 'openapi/source.json'
  const doc = 'openapi/openapi.json'
  const document = readFileSync(new URL('../../openapi/openapi.json', import.meta.url), 'utf8')
  // 候选态检出中的 source.json 仍指向旧契约，离线正式夹具按本次文档生成。
  const source = (sha: string) =>
    JSON.stringify(
      {
        schema_version: 1,
        backend_repository: 'Edgar-ycy/ryframe',
        backend_commit: sha,
        openapi_path: doc,
        openapi_version: JSON.parse(document).openapi,
        sha256: createHash('sha256').update(document).digest('hex'),
      },
      null,
      2,
    ) + '\n'
  repo.write(doc, document)
  repo.write(file, source('a'.repeat(40)))
  const before = repo.commit()
  const commit = 'b'.repeat(40)
  repo.write(file, source(commit))
  const head = repo.commit()
  const digest = expectMode(repo.plan('push', repo.push(before)), 'contract-source')
  expectMode(repo.plan('pull_request', { pull_request: { base: { sha: before } } }), 'full')
  expectMode(repo.plan('push', repo.push(before, head, 'refs/tags/v1.0.0')), 'full')
  expectMode(repo.plan('workflow_dispatch', repo.push(before)), 'full')
  const valid = repo.run('source', before, undefined, 'match')
  assert.equal(valid.status, 0, valid.stderr)
  assert.equal(repo.receipt().trim(), 'verified_commit=' + head)
  assert.equal(repo.run('source', before, undefined, 'drift').status, 1)
  repo.write('dist/build-identity.json', JSON.stringify({ frontend_commit: head }))
  assert.equal(repo.run('artifact', before).status, 0)
  repo.write('dist/build-identity.json', JSON.stringify({ frontend_commit: before }))
  assert.equal(repo.run('artifact', before).status, 1)
  const needs = successfulNeeds('contract-source', head, digest)
  assert.equal(repo.run('required', before, successfulNeeds('full', head)).status, 1)
  const forced = expectMode(
    repo.plan('push', repo.push(before), head, 'fault=unavailable'),
    'full',
    true,
  )
  assert.equal(forced, 'full')
  const fullPinned = successfulNeeds('full', head, forced, true)
  assert.equal(repo.run('required', before, fullPinned, 'fault=unavailable').status, 0)
  assert.equal(repo.run('required', before, fullPinned).status, 0)
  fullPinned.plan.outputs.regular = 'false'
  assert.equal(repo.run('required', before, fullPinned).status, 1)
  fullPinned.plan.outputs.regular = 'true'
  delete fullPinned.build.outputs
  assert.equal(repo.run('required', before, fullPinned).status, 1)
  for (const job of ['unit', 'browser']) {
    assert.equal(repo.run('required', before, { ...needs, [job]: { result: 'success' } }).status, 1)
  }
  assert.equal(repo.run('required', before, needs).status, 0)
  assert.equal(repo.run('required', before, successfulNeeds('docs')).status, 1)
  for (const name of ['static', 'build', 'windows-smoke']) {
    for (const verified_commit of [before, undefined]) {
      assert.equal(
        repo.run('required', before, {
          ...needs,
          [name]: { result: 'success', outputs: { verified_commit } },
        }).status,
        1,
      )
    }
    for (const result of ['skipped', 'cancelled', 'failure']) {
      assert.equal(
        repo.run('required', before, { ...needs, [name]: { ...needs[name], result } }).status,
        1,
      )
    }
  }
  repo.write('src/index.ts', 'export const value=3')
  repo.commit()
  expectMode(repo.plan('push', repo.push(before)), 'full')
  assert.equal(repo.run('required', before, needs).status, 1)
  assert.equal(repo.run('source', before, undefined, 'drift').status, 1)
})

test('拒绝仓库、路径、摘要、字段或来源提交无效的绑定', (t) => {
  const repo = repository(t)
  const file = 'openapi/source.json'
  const source = readFileSync(new URL('../../openapi/source.json', import.meta.url), 'utf8')
  repo.write(
    'openapi/openapi.json',
    readFileSync(new URL('../../openapi/openapi.json', import.meta.url), 'utf8'),
  )
  repo.write(file, source)
  const before = repo.commit()
  const next = source.replace(
    /"backend_commit": "[0-9a-f]+"/u,
    '"backend_commit": "' + 'b'.repeat(40) + '"',
  )
  for (const invalid of [
    next.replace('Edgar-ycy', 'other'),
    next.replace('openapi/openapi', 'different/doc'),
    next.replace(/"sha256": "[0-9a-f]+"/u, '"sha256": "' + 'a'.repeat(64) + '"'),
    next.replace('{', '{"schema_version":1,'),
    next.replace('b'.repeat(40), '0'.repeat(40)),
  ]) {
    repo.write(file, invalid)
    repo.commit()
    expectMode(repo.plan('push', repo.push(before)), 'full')
    assert.equal(repo.run('source', before, undefined, 'match').status, 1)
  }
})

test('A 成功 B 代码、改名或未知输入后取消，C 只改说明不能覆盖累计范围', (t) => {
  for (const kind of ['code', 'rename', 'unknown', 'skipped']) {
    const repo = repository(t)
    if (kind === 'rename') repo.git('mv', 'src/index.ts', 'src/moved.ts')
    else repo.write(kind === 'unknown' ? 'unknown.data' : 'src/index.ts', 'changed\n')
    const before = repo.commit()
    repo.write('README.md', 'description only\n')
    const head = repo.commit()
    const query = 'prior=' + repo.base + (kind === 'skipped' ? '&fault=skipped' : '')
    const digest = expectMode(repo.plan('push', repo.push(before), head, query), 'full')
    const single = expectMode(repo.plan('push', repo.push(before)), 'docs')
    assert.equal(
      repo.run('required', before, successfulNeeds('docs', head, single), query).status,
      1,
    )
    assert.equal(
      repo.run('required', before, successfulNeeds('full', head, digest), query).status,
      0,
    )
  }
})

test('上次只改来源但取消，本次仅改文档仍须实际获取对应上游', (t) => {
  const repo = repository(t)
  const source = 'openapi/source.json'
  const file = 'openapi/openapi.json'
  const bytes = readFileSync(new URL('../../openapi/openapi.json', import.meta.url), 'utf8')
  const metadata = JSON.parse(
    readFileSync(new URL('../../openapi/source.json', import.meta.url), 'utf8'),
  )
  metadata.sha256 = createHash('sha256').update(bytes).digest('hex')
  metadata.openapi_version = JSON.parse(bytes).openapi
  const pin = (letter: string) =>
    JSON.stringify({ ...metadata, backend_commit: letter.repeat(40) }, null, 2) + '\n'
  repo.write(file, bytes)
  repo.write(source, pin('a'))
  const a = repo.commit()
  repo.write(source, pin('b'))
  const b = repo.commit()
  repo.write('README.md', 'only documentation\n')
  const head = repo.commit()
  const prior = 'prior=' + a
  const digest = expectMode(repo.plan('push', repo.push(b), head, prior), 'full', true, false)
  assert.notEqual(digest, 'full')
  assert.equal(
    repo.run('required', b, successfulNeeds('full', head, digest, true), prior).status,
    0,
  )
  assert.equal(
    repo.run('required', b, successfulNeeds('full', head, digest, false), prior).status,
    1,
  )
  assert.equal(repo.run('source', b, undefined, 'drift').status, 1)
  assert.equal(repo.run('source', b, undefined, 'match').status, 0)
  assert.equal(repo.receipt().trim(), 'verified_commit=' + head)
  // A 普通成功，B 改来源后取消，C 全量并锁定来源。D 仅改说明。
  repo.write('README.md', 'another note\n')
  const d = repo.commit()
  const bridge = prior + '&bridge=' + b
  const docs = expectMode(repo.plan('push', repo.push(head), d, bridge), 'docs')
  const needs = successfulNeeds('docs', d, docs)
  assert.equal(repo.run('required', head, needs, bridge).status, 0)
  assert.equal(repo.run('required', head, needs, bridge + '&fault=changed-pinned').status, 1)
  expectMode(repo.plan('push', repo.push(head), d, bridge + '&fault=source-only'), 'full', true)
  for (const fault of ['missing-budget', 'missing-identity', 'pinned-install']) {
    assert.equal(
      expectMode(repo.plan('push', repo.push(head), d, bridge + '&fault=' + fault), 'full'),
      'full',
    )
  }
  repo.write(source, pin('c'))
  const next = repo.commit()
  expectMode(repo.plan('push', repo.push(d), next, bridge), 'contract-source', true)
  repo.write('src/index.ts', 'export const value = 2\n')
  const changed = repo.commit()
  repo.write('README.md', 'business change within previous interval\n')
  const latest = repo.commit()
  expectMode(repo.plan('push', repo.push(changed), latest, bridge), 'full', true, true)
  expectMode(repo.plan('push', repo.push(changed), latest, bridge + '&fault=dual'), 'docs')
  assert.equal(
    expectMode(
      repo.plan('push', repo.push(changed), latest, bridge + '&fault=dual-missing'),
      'full',
      true,
      true,
    ),
    'full',
  )
})

test('不完整、非本仓或缺少实际成功步骤的历史均回退完整门禁', (t) => {
  const repo = repository(t)
  repo.write('README.md', 'description only\n')
  const head = repo.commit()
  const push = repo.push(repo.base, head)
  for (const fault of [
    'unavailable',
    'repo',
    'workflow',
    'branch',
    'pr',
    'future',
    'duplicate-run',
    'no-success',
    'truncated',
    'missing-job',
    'duplicate-job',
    'stale',
    'attempt',
    'wrong-run',
    'source',
    'missing-step',
    'failed-step',
    'failed-job',
    'required',
    'duplicate-step',
    'missing-checkout',
    'replaced-node',
    'failed-pnpm',
    'cancelled-install',
    'missing-chromium',
    'late-chromium',
    'duplicate-setup',
  ]) {
    assert.equal(
      expectMode(repo.plan('push', push, head, 'fault=' + fault), 'full', true, true),
      'full',
    )
  }
  const fallback = successfulNeeds('full', head, 'full', true, true)
  assert.equal(repo.run('required', repo.base, fallback, 'fault=unavailable').status, 0)
  fallback.plan.outputs.pinned = 'false'
  assert.equal(repo.run('required', repo.base, fallback, 'fault=unavailable').status, 1)
  const digest = expectMode(repo.plan('push', push, head), 'docs')
  assert.equal(
    repo.run('required', repo.base, successfulNeeds('docs', head, digest), 'fault=source').status,
    1,
  )
})

test('B 改动后取消，C 撤销代码并改文档时保留本次执行范围', (t) => {
  const repo = repository(t)
  repo.write('src/index.ts', 'export const value = 1\n')
  const b = repo.commit()
  repo.write('src/index.ts', 'export const value = 0\n')
  repo.write('README.md', 'description only\n')
  const c = repo.commit()
  const prior = 'prior=' + repo.base
  const net = expectMode(repo.plan('push', repo.push(repo.base)), 'docs')
  const digest = expectMode(repo.plan('push', repo.push(b), c, prior), 'full')
  assert.notEqual(digest, 'full')
  assert.equal(repo.run('required', b, successfulNeeds('docs', c, net), prior).status, 1)
  assert.equal(repo.run('required', b, successfulNeeds('full', c, digest), prior).status, 0)
})

test('Required 拒绝模式相同但成功作业或摘要不同的计划', (t) => {
  const repo = repository(t)
  repo.write('README.md', 'second\n')
  const b = repo.commit()
  repo.write('README.md', 'third\n')
  const c = repo.commit()
  const query = 'prior=' + repo.base
  const digest = expectMode(repo.plan('push', repo.push(b), c, query), 'docs')
  const drift = query + '&fault=different-id'
  const other = expectMode(repo.plan('push', repo.push(b), c, drift), 'docs')
  assert.notEqual(digest, other)
  const needs = successfulNeeds('docs', c, digest)
  assert.equal(repo.run('required', b, needs, query).status, 0)
  assert.equal(repo.run('required', b, needs, drift).status, 1)
  for (const bad of [undefined, 'full', '1'.repeat(64)]) {
    needs.plan.outputs.scope_digest = bad
    assert.equal(repo.run('required', b, needs, query).status, 1)
  }
})
