import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { sha256 } from '../build-source-inventory.ts'
import setup from '../restore-global-setup.ts'
import { verifyRuntime } from '../restore-verification.ts'
import { captureRestoreProof } from '../restore-staged-proof.ts'
import type { RestoreFileDescriptor } from '../restore-dataset-record.ts'
import { fixture, reporterConfig } from './helpers/restore-reporter-fixture.ts'
import { restoreRuns } from './restore-proof-fixture.ts'

type RestoreReporterFixture = ReturnType<typeof fixture>

type RestoreTestReceipt = {
  runs: unknown
  kind: string
  sources: Record<'coordinator' | 'runner' | 'verifier', { root: string; sha: string }>
  runtime: RestoreFileDescriptor
  target_plan: RestoreFileDescriptor
  source_generation: RestoreFileDescriptor
  dataset_lineage: RestoreFileDescriptor
}

test('全部测试完成后重新核验来源，并保存与证明摘要对应的运行收据', (t) => {
  let calls = 0
  const item = fixture(t, (digest) => {
    calls++
    return digest
  })
  assert.equal(calls, 1)
  assert.equal(item.boundTools.length, 1)
  assert.equal(item.reporter.onEnd({ status: 'passed' }), undefined)
  assert.equal(calls, 2)
  assert.equal(item.boundTools.length, 2)
  for (const suffix of ['', '-tests', '-runtime']) {
    assert.equal(existsSync(item.output.replace('.json', suffix + '.json')), false)
  }
  const publish = captureRestoreProof(
    item.privateDirectory,
    item.reporter.restoreId,
    item.browserBinding.restore,
  )
  assert.equal(existsSync(item.output), false)
  publish()
  const proof: Record<string, unknown> = JSON.parse(readFileSync(item.output).toString())
  const tests: RestoreTestReceipt = JSON.parse(
    readFileSync(item.output.replace('.json', '-tests.json')).toString(),
  )
  assert.equal(proof.runtime_receipt_sha256, item.digest)
  assert.equal(proof.runner_sha, 'f'.repeat(40))
  assert.equal(proof.verifier_sha, 'e'.repeat(40))
  assert.equal(
    proof.tests_receipt_sha256,
    sha256(readFileSync(item.output.replace('.json', '-tests.json'))),
  )
  assert.equal(sha256(readFileSync(item.output.replace('.json', '-runtime.json'))), item.digest)
  assert.deepEqual(tests.runs, restoreRuns())
  assert.equal(tests.kind, 'restore-browser-tests')
  assert.equal(tests.sources.runner.sha, proof.runner_sha)
  assert.equal(tests.sources.verifier.sha, proof.verifier_sha)
  assert.deepEqual(tests.sources.coordinator, {
    root: item.reporter.coordinatorRoot,
    sha: 'd'.repeat(40),
  })
  assert.notEqual(tests.sources.coordinator.root, tests.sources.verifier.root)
  assert.notEqual(tests.sources.runner.root, tests.sources.verifier.root)
  assert.equal(tests.runtime.sha256, proof.runtime_receipt_sha256)
  assert.equal(tests.target_plan.sha256, proof.target_plan_sha256)
  assert.deepEqual(tests.source_generation, item.lineage.sourceGeneration)
  assert.deepEqual(tests.dataset_lineage, item.lineage.datasetLineage)
  assert.equal(proof.source_generation_sha256, item.lineage.sourceGeneration.sha256)
  assert.equal(proof.dataset_lineage_sha256, item.lineage.datasetLineage.sha256)
  assert.equal(tests.runtime.path, item.output.replace('.json', '-runtime.json'))
  assert.equal(path.dirname(tests.runtime.path), path.dirname(item.output))
})

test('目录、项目、标题路径错配或空业务标题在完整终检后拒绝暂存', (t) => {
  t.mock.method(console, 'error', () => {})
  const spec = 'full-stack.spec.ts'
  for (const [file, title] of [
    ['other/full-stack.spec.ts', ['', '', spec, '登录']],
    ['session.spec.ts', ['', '', spec, '登录']],
    [spec, ['', 'chromium', spec, '登录']],
    [spec, ['', '', 'tests/browser-real/' + spec, '登录']],
    [spec, ['', '', 'browser-real/' + spec, '登录']],
    [spec, ['', '', spec, '', '登录']],
    [spec, ['', spec, spec, '登录']],
    [spec, [spec, '', spec, '登录']],
    [spec, ['', '', spec, '']],
    [spec, ['', '', spec, '   ']],
  ] satisfies [string, string[]][]) {
    let calls = 0
    const item = fixture(t, (digest) => {
      calls++
      return digest
    })
    item.reporter.runs.shift()
    item.reporter.onTestEnd(
      {
        titlePath: () => title,
        location: { file: path.resolve('tests/browser-real', file), line: 1, column: 1 },
        annotations: [{ type: 'restore-scenario', description: 'login' }],
      },
      { status: 'passed', retry: 0 },
    )
    assert.deepEqual(item.reporter.onEnd({ status: 'passed' }), { status: 'failed' })
    assert.equal(calls, 2)
    assert.equal(existsSync(path.join(item.privateDirectory, 'pending-proof.json')), false)
    assert.equal(existsSync(item.output), false)
  }
})

test('失败的浏览器结果既不暂存也不发布，不能用第二次结束回调改判', (t) => {
  const item = fixture(t, (digest) => digest)
  t.mock.method(console, 'error', () => {})
  assert.deepEqual(item.reporter.onEnd({ status: 'failed' }), { status: 'failed' })
  assert.deepEqual(item.reporter.onEnd({ status: 'passed' }), { status: 'failed' })
  for (const name of ['proof', 'runtime', 'tests'])
    assert.equal(existsSync(path.join(item.privateDirectory, 'pending-' + name + '.json')), false)
  assert.equal(existsSync(item.output), false)
})

test('reporter 开始与结束都重验配置阶段冻结的同一数据权威', (t) => {
  const observed: unknown[] = []
  const item = fixture(
    t,
    (digest) => digest,
    undefined,
    (root) => root,
    (authority, lineage) => (input, options) => {
      assert.equal(Object.hasOwn(input, 'python'), false)
      observed.push(options!.expected)
      return { authority, lineage: lineage.lineage }
    },
  )
  assert.equal(observed.length, 1)
  assert.deepEqual(observed[0], item.authority)
  assert.equal(item.reporter.onEnd({ status: 'passed' }), undefined)
  assert.equal(observed.length, 2)
  assert.deepEqual(observed[1], item.authority)
})

test('reporter 结束时权威变化会拒绝证明', (t) => {
  let calls = 0
  const item = fixture(
    t,
    (digest) => digest,
    undefined,
    (root) => root,
    (authority, lineage) => () => {
      calls++
      if (calls === 1) return { authority, lineage: lineage.lineage }
      return {
        authority: {
          ...authority,
          source_generation: { ...authority.source_generation, sha256: '0'.repeat(64) },
        },
        lineage: lineage.lineage,
      }
    },
  )
  t.mock.method(console, 'error', () => {})
  assert.deepEqual(item.reporter.onEnd({ status: 'passed' }), { status: 'failed' })
  assert.equal(existsSync(item.output), false)
})

test('准备或终检的运行核验超时均不重试、不暂存也不发布证明', (t) => {
  const messages: unknown[][] = []
  t.mock.method(console, 'error', (...args: unknown[]) => messages.push(args))
  for (const failAt of [1, 2]) {
    let calls = 0
    let output = ''
    let directory = ''
    const timeouts: (number | undefined)[] = []
    const prepare = () =>
      fixture(
        t,
        (digest, input) => {
          if (++calls !== failAt) return digest
          return verifyRuntime(input, (_program, _args, options) => {
            timeouts.push(options.timeout)
            throw Object.assign(new Error('PRIVATE'), { code: 'ETIMEDOUT' })
          })
        },
        undefined,
        undefined,
        undefined,
        (file, staging) => {
          output = file
          directory = staging
        },
      )
    if (failAt === 1) {
      assert.throws(prepare, { message: '后端恢复运行核验失败（超时）' })
      assert.deepEqual(messages, [])
    } else {
      const { reporter } = prepare()
      assert.deepEqual(reporter.onEnd({ status: 'passed' }), { status: 'failed' })
      assert.deepEqual(reporter.onEnd({ status: 'passed' }), { status: 'failed' })
      assert.deepEqual(messages, [['后端恢复运行核验失败（超时）']])
    }
    assert.equal(calls, failAt)
    assert.deepEqual(timeouts, [60_000])
    for (const name of ['proof', 'runtime', 'tests']) {
      assert.equal(existsSync(path.join(directory, 'pending-' + name + '.json')), false)
      const suffix = name === 'proof' ? '' : '-' + name
      assert.equal(existsSync(output.replace('.json', suffix + '.json')), false)
    }
  }
})

test('测试结束时进程或源码核验失败不会写成功证明', (t) => {
  let calls = 0
  const item = fixture(t, (digest) => {
    if (++calls > 1) throw new Error('PRIVATE Bearer token; Cookie: session; password=password')
    return digest
  })
  const messages: unknown[][] = []
  t.mock.method(console, 'error', (...args: unknown[]) => messages.push(args))
  assert.deepEqual(item.reporter.onEnd({ status: 'passed' }), { status: 'failed' })
  assert.deepEqual(messages, [['恢复运行产物终检失败']])
  assert.equal(calls, 2)
  assert.equal(existsSync(item.output), false)
})

test('测试结束时 runner 或 verifier 源码变化会拒绝证明', (t) => {
  t.mock.method(console, 'error', () => {})
  for (const changedLabel of ['恢复测试 runner 源码', '恢复证明协调后端', '恢复证明核验源码']) {
    let checks = 0
    const item = fixture(
      t,
      (digest) => digest,
      undefined,
      (root, _sha, label) => {
        if (label === changedLabel && ++checks === 2) throw new Error(`${label} changed`)
        return root
      },
    )
    assert.deepEqual(item.reporter.onEnd({ status: 'passed' }), { status: 'failed' })
    assert.equal(existsSync(item.output), false)
  }
})

test('测试中替换任一恢复输入会拒绝成功证明', (t) => {
  t.mock.method(console, 'error', () => {})
  const selectors: ((item: RestoreReporterFixture) => string)[] = [
    (item) => item.runtime,
    (item) => item.bindings,
    (item) => item.targetPlan,
    (item) => item.lineage.sourceGeneration.path,
    (item) => item.lineage.datasetLineage.path,
  ]
  for (const selected of selectors) {
    const item = fixture(t, (digest) => digest)
    writeFileSync(selected(item), '{}')
    assert.deepEqual(item.reporter.onEnd({ status: 'passed' }), { status: 'failed' })
    assert.equal(existsSync(item.output), false)
  }
})

test('任一证明输出已存在时不会留下其他部分收据', (t) => {
  const item = fixture(t, (digest) => digest)
  const testsOutput = item.output.replace('.json', '-tests.json')
  writeFileSync(testsOutput, 'existing')
  t.mock.method(console, 'error', () => {})
  assert.deepEqual(item.reporter.onEnd({ status: 'passed' }), { status: 'failed' })
  assert.equal(existsSync(item.output), false)
  assert.equal(existsSync(item.output.replace('.json', '-runtime.json')), false)
  assert.equal(readFileSync(testsOutput, 'utf8'), 'existing')
})

test('任一旧证明都会在运行核验和用例派发前拒绝，不改动原件', (t) => {
  for (const suffix of ['', '-runtime', '-tests']) {
    let previous = ''
    let checks = 0
    assert.throws(
      () =>
        fixture(
          t,
          (digest) => {
            checks++
            return digest
          },
          undefined,
          undefined,
          undefined,
          (output) => {
            previous = output.replace(/\.json$/u, suffix + '.json')
            writeFileSync(previous, 'existing', { flag: 'wx' })
          },
        ),
      /全新|已存在/u,
    )
    assert.equal(checks, 0)
    assert.equal(readFileSync(previous, 'utf8'), 'existing')
  }
})

test('全局准备只交接本轮 reporter 一次，缺失或复制的配置不能复用', (t) => {
  let checks = 0
  const item = fixture(t, (digest) => {
    checks++
    return digest
  })
  assert.throws(() => setup(item.config), /重复|失效/u)
  assert.throws(() => setup({ ...item.config, reporter: [['line']] }), /唯一/u)
  assert.throws(() => setup(structuredClone(item.config)), /身份|失效/u)
  assert.equal(checks, 1)
})

test('恢复输入必须使用绝对普通文件且 scope 必须精确匹配', (t) => {
  const item = fixture(t, (digest) => digest)
  item.browserBinding.restore.bindings = 'bindings.json'
  assert.throws(() => item.reporter.prepare(reporterConfig('http://127.0.0.1:4174')), /绝对路径/u)
  item.browserBinding.restore.bindings = item.bindings
  item.browserBinding.scopeId = 'other'
  assert.throws(() => item.reporter.prepare(reporterConfig('http://127.0.0.1:4174')), /scope/u)
})

test('reporter 拒绝与配置预检不一致的恢复绑定', (t) => {
  assert.throws(() => fixture(t, (digest) => digest, '0'.repeat(64)), /预检结果/u)
})

test('reporter 分别拒绝协调器、核验器与 runner 的根或 SHA 错配', (t) => {
  const changes: [
    keyof RestoreReporterFixture['browserBinding']['restore'],
    (item: RestoreReporterFixture) => string,
  ][] = [
    ['coordinatorDir', (item) => item.reporter.verifierRoot],
    ['coordinatorSha', () => '1'.repeat(40)],
    ['verifierDir', (item) => item.reporter.coordinatorRoot],
    ['verifierSha', () => '2'.repeat(40)],
    ['runnerSha', () => '3'.repeat(40)],
  ]
  for (const [field, changed] of changes) {
    const item = fixture(t, (digest) => digest)
    item.browserBinding.restore[field] = changed(item)
    assert.throws(
      () => item.reporter.prepare(reporterConfig('http://127.0.0.1:4174')),
      /预检结果不一致/u,
    )
    assert.equal(existsSync(item.output), false)
  }
})

test('reporter 拒绝与已登记核验源码不同的实际工具根', (t) => {
  const item = fixture(t, (digest) => digest)
  item.workerTool.root = item.reporter.coordinatorRoot
  assert.throws(
    () => item.reporter.prepare(reporterConfig('http://127.0.0.1:4174')),
    /Worker 工具来源根不同/u,
  )
  t.mock.method(console, 'error', () => {})
  assert.deepEqual(item.reporter.onEnd({ status: 'passed' }), { status: 'failed' })
  assert.equal(existsSync(item.output), false)
})
