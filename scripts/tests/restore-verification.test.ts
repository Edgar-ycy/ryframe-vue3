import assert from 'node:assert/strict'
import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { sha256 } from '../build-source-inventory.ts'
import { evidenceFile, verifiedCheckout, verifyRuntime } from '../restore-verification.ts'
import { b0BuildSources, jsonBytes, legacyB0FrontendBuild } from './build-receipt-fixture.ts'
import { fixture as checkoutFixture } from './restore-build-fixture.ts'
import { fixture, verificationOutput } from './restore-verification-fixture.ts'

type VerificationFixture = ReturnType<typeof fixture>
type VerificationOutput = ReturnType<typeof verificationOutput>

test('候选核验使用 v2 权威、v3 收据和明确的三类源码路径', (t) => {
  const value = fixture(t)
  const expectedDigest = sha256(evidenceFile(value.receipt, '收据').bytes)
  let command:
    | { executable: string; argv: string[]; options: ExecFileSyncOptionsWithStringEncoding }
    | undefined
  const inherited = {
    PATH: 'fixed-path',
    RYFRAME_DEVEX_TARGET_ROOT: path.join(value.root, '错误 target'),
    RYFRAME_RESTORE_RUNTIME_RECEIPT: value.receipt,
    RYFRAME_RESTORE_RUNTIME_PROTOCOL: 'untrusted runtime protocol',
    RYFRAME_RESTORE_RUNTIME_UNKNOWN: 'untrusted runtime value',
    RYFRAME_RESTORE_SOURCE_PROTOCOL: 'untrusted source protocol',
    RYFRAME_WORKSPACE_ROOT: path.join(value.root, '错误 workspace'),
    pythonioencoding: 'ascii:strict',
    pythonutf8: '0',
    ryframe_devex_target_root: path.join(value.root, '混合大小写错误 target'),
    ryframe_python: path.join(value.root, '错误 python.exe'),
    ryframe_restore_runtime_receipt: value.receipt,
    ryframe_restore_source_protocol: 'mixed-case source protocol',
    ryframe_workspace_root: path.join(value.root, '混合大小写错误 workspace'),
  }
  const digest = verifyRuntime(
    value.input,
    (executable, argv, options) => {
      value.toolChecks.push('execute')
      command = { executable, argv, options }
      return JSON.stringify(verificationOutput(value))
    },
    inherited,
  )
  assert.equal(digest, expectedDigest)
  assert.ok(command)
  assert.equal(command.executable, value.input.tool.executable)
  assert.deepEqual(value.toolChecks, ['verify', 'execute', 'verify'])
  assert.deepEqual(command.argv, [
    'check',
    'recovery',
    'runtime',
    'verify',
    '--source-backend',
    value.paths.backendExecutionRoot,
    '--source-frontend',
    value.paths.frontendRoot,
    '--receipt',
    value.receipt,
    '--bindings',
    value.paths.bindings,
  ])
  assert.equal(command.options.cwd, value.coordinator)
  assert.equal(command.options.windowsHide, true)
  assert.equal(command.options.encoding, 'utf8')
  assert.equal(command.options.stdio, 'pipe')
  assert.equal(command.options.timeout, 60_000)
  assert.equal(command.options.maxBuffer, 16 * 1024 * 1024)
  assert.deepEqual(JSON.parse(command.options.input as string), value.expected.authority)
  assert.deepEqual(command.options.env, {
    PATH: 'fixed-path',
    pythonioencoding: 'ascii:strict',
    pythonutf8: '0',
  })
})

test('运行核验的超时和工具来源终检失败均保留，错误链排除原始输入输出', (t) => {
  const value = fixture(t)
  let checks = 0
  let calls = 0
  const secret = 'PRIVATE Authorization: Bearer token; Cookie: session; password=password'
  const failure = Object.assign(new Error(secret, { cause: secret }), {
    code: 'ETIMEDOUT',
    stderr: secret,
    stdout: secret,
    input: secret,
    stack: secret,
  })
  const tool = {
    ...value.input.tool,
    verifyUnchanged() {
      if (++checks === 2) throw failure
    },
  }
  assert.throws(
    () =>
      verifyRuntime({ ...value.input, tool }, () => {
        calls++
        throw failure
      }),
    (error) => {
      assert.ok(error instanceof AggregateError)
      assert.match(error.message, /运行核验失败.*超时.*工具来源终检失败/u)
      assert.equal(error.errors.length, 2)
      assert.equal(error.cause, error.errors[1])
      for (const item of [error, ...error.errors]) {
        assert.ok(item instanceof Error)
        assert.notEqual(item, failure)
        assert.doesNotMatch(item.message, /PRIVATE/u)
        assert.equal(item.stack, `${item.name}: ${item.message}`)
        assert.deepEqual(Object.keys(item), [])
        if (item !== error) assert.equal(item.cause, undefined)
      }
      return true
    },
  )
  assert.equal(checks, 2)
  assert.equal(calls, 1)
})

test('B0 适配核验保持备份、产品、执行和前端四类身份互不混用', (t) => {
  const value = fixture(t, {
    backupSourceSha: 'a'.repeat(40),
    ...b0BuildSources,
    frontendBuildReceipt: legacyB0FrontendBuild,
  })
  let command:
    { argv: string[]; authority: VerificationFixture['expected']['authority'] } | undefined
  const digest = verifyRuntime(value.input, (_executable, argv, options) => {
    command = { argv, authority: JSON.parse(options.input as string) }
    return JSON.stringify(verificationOutput(value))
  })
  assert.equal(digest, sha256(value.runtimeBytes))
  assert.ok(command)
  assert.deepEqual(
    {
      backup: command.authority.backup_source_sha,
      product: command.authority.backend_product_sha,
      execution: command.authority.backend_execution_sha,
      frontend: command.authority.frontend_sha,
    },
    {
      backup: 'a'.repeat(40),
      product: b0BuildSources.backendProductSha,
      execution: b0BuildSources.backendExecutionSha,
      frontend: b0BuildSources.frontendSha,
    },
  )
  assert.deepEqual(command.argv.slice(-4), [
    '--adapter-contract',
    'legacy-stable-readiness-b0-v1',
    '--product-backend',
    value.paths.backendProductRoot,
  ])
  const mutations: [mutate: (output: VerificationOutput) => void, message: RegExp][] = [
    [(output) => (output.runtime_receipt_sha256 = '0'.repeat(64)), /外部核验器/u],
    [(output) => (output.build_receipts.frontend.sha256 = '0'.repeat(64)), /构建收据/u],
  ]
  for (const [mutate, message] of mutations) {
    assert.throws(
      () =>
        verifyRuntime(value.input, () => {
          const output = verificationOutput(value)
          mutate(output)
          return JSON.stringify(output)
        }),
      message,
    )
  }
})

test('非法运行收据和伪造目标计划在启动 Rust 核验器前失败', (t) => {
  const mutations: ((value: VerificationFixture) => void)[] = [
    (value) => {
      value.runtime.restore.scope_id = 'scope-'
      writeFileSync(value.receipt, jsonBytes(value.runtime))
    },
    (value) => {
      value.targetPlan.product_execution.backend_execution_sha = '9'.repeat(40)
      writeFileSync(value.targetPlanPath, jsonBytes(value.targetPlan))
    },
    (value) => {
      value.targetPlan.product_plan.frontend_sha = '9'.repeat(40)
      writeFileSync(value.targetPlanPath, jsonBytes(value.targetPlan))
    },
  ]
  for (const mutate of mutations) {
    const value = fixture(t)
    mutate(value)
    let calls = 0
    assert.throws(() =>
      verifyRuntime(value.input, () => {
        calls++
        return '{}'
      }),
    )
    assert.equal(calls, 0)
  }
})

test('缺失、多余、错误摘要或另一演练绑定的完整结果均拒绝', (t) => {
  const mutations: ((output: VerificationOutput) => void)[] = [
    (output) => Reflect.deleteProperty(output, 'status'),
    (output) => Object.assign(output, { warning: 'ignored' }),
    (output) => Object.assign(output, { runtime_receipt_sha256: 'a'.repeat(64) }),
    (output) => Object.assign(output.restore, { scope_id: 'another.scope' }),
    (output) => Reflect.deleteProperty(output.processes, 'frontend'),
    (output) => Object.assign(output.build_receipts.launch, { sha256: '9'.repeat(64) }),
    (output) => Object.assign(output.processes.api.identity, { pid: 102 }),
    (output) => Object.assign(output.processes.frontend.executable, { sha256: 'invalid' }),
    (output) => Object.assign(output.api_readiness, { mysql: 'down' }),
    (output) => Object.assign(output.frontend.files[0], { sha256: '9'.repeat(64) }),
  ]
  for (const mutate of mutations) {
    const value = fixture(t)
    const output = verificationOutput(value)
    mutate(output)
    assert.throws(() => verifyRuntime(value.input, () => JSON.stringify(output)))
  }
})

test('运行收据的 bindings 和三类源码路径必须对应本次目标计划', (t) => {
  const mutations: ((value: VerificationFixture) => void)[] = [
    (value) => {
      value.runtime.paths.bindings = path.join(value.root, 'other-bindings.json')
    },
    (value) => {
      value.runtime.paths.backend_product_root = value.paths.backendExecutionRoot
    },
    (value) => {
      value.runtime.paths.frontend_root = value.root
    },
  ]
  for (const mutate of mutations) {
    const value = fixture(t, {
      ...b0BuildSources,
      frontendBuildReceipt: legacyB0FrontendBuild,
    })
    mutate(value)
    writeFileSync(value.receipt, jsonBytes(value.runtime))
    assert.throws(() => verifyRuntime(value.input, () => JSON.stringify(verificationOutput(value))))
  }
})

test('核验期间替换任一输入证据会失败关闭', (t) => {
  for (const target of ['receipt', 'bindings', 'targetPlan'] as const) {
    const value = fixture(t)
    const output = verificationOutput(value)
    assert.throws(
      () =>
        verifyRuntime(value.input, () => {
          writeFileSync(value.input[target], '{"changed":true}')
          return JSON.stringify(output)
        }),
      /输入收据发生变化/u,
    )
  }
})

test('相对路径、空文件和缺失目标计划在执行核验前被拒绝', (t) => {
  const value = fixture(t)
  let calls = 0
  const execute = () => {
    calls++
    return JSON.stringify(verificationOutput(value))
  }
  assert.throws(
    () => verifyRuntime({ ...value.input, receipt: 'runtime.json' }, execute),
    /绝对路径/u,
  )
  writeFileSync(value.targetPlanPath, '')
  assert.throws(() => verifyRuntime(value.input, execute), /非空普通文件/u)
  assert.equal(calls, 0)
})

test('runner 源码只接受显式 SHA 的干净仓库根', (t) => {
  const local = path.resolve('.local-tests/node-unit')
  mkdirSync(local, { recursive: true })
  const root = mkdtempSync(path.join(local, 'restore-runner-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const head = 'a'.repeat(40)
  let dirty = ''
  const execute = (
    executable: string,
    argv: string[],
    options: ExecFileSyncOptionsWithStringEncoding,
  ) => {
    assert.equal(options.stdio, 'pipe')
    assert.equal(executable, 'git')
    assert.deepEqual(argv.slice(0, 2), ['-C', root])
    const operation = argv.slice(2)
    if (operation[0] === 'rev-parse') {
      if (operation[1] === '--show-toplevel') {
        assert.deepEqual(operation, ['rev-parse', '--show-toplevel'])
        return root
      }
      assert.deepEqual(operation, ['rev-parse', 'HEAD'])
      return head
    }
    assert.deepEqual(operation, [
      '--no-optional-locks',
      'status',
      '--porcelain',
      '--untracked-files=all',
    ])
    return dirty
  }
  assert.throws(
    () =>
      verifiedCheckout(root, head, '恢复测试 runner 源码', () => {
        throw Object.assign(new Error('PRIVATE'), { status: 128, stderr: 'PRIVATE' })
      }),
    (error) =>
      error instanceof Error &&
      error.message === '恢复源码 Git 核验失败（退出码 128）' &&
      error.stack === `Error: ${error.message}` &&
      error.cause === undefined,
  )
  assert.equal(verifiedCheckout(root, head, '恢复测试 runner 源码', execute), root)
  assert.throws(
    () => verifiedCheckout(root, '0'.repeat(40), '恢复测试 runner 源码', execute),
    /预期 SHA/u,
  )
  dirty = ' M runner.txt'
  assert.throws(() => verifiedCheckout(root, head, '恢复测试 runner 源码', execute), /干净/u)
})

test('runner 核验不刷新时间漂移的索引，仍拒绝跟踪和未跟踪改动', (t) => {
  const root = checkoutFixture(t)
  const head = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const index = path.join(root, '.git', 'index')
  const before = readFileSync(index)
  const tracked = path.join(root, 'app.js')
  const original = readFileSync(tracked)
  const { atime, mtimeMs } = statSync(tracked)
  utimesSync(tracked, atime, new Date(mtimeMs - 60_000))
  assert.notEqual(statSync(tracked).mtimeMs, mtimeMs)
  const verify = () => verifiedCheckout(root, head, '恢复测试 runner 源码')
  assert.equal(verify(), root)
  assert.deepEqual(readFileSync(index), before)

  writeFileSync(tracked, 'export const answer = 0\n')
  assert.throws(verify, /干净/u)
  writeFileSync(tracked, original)
  assert.equal(verify(), root)
  writeFileSync(path.join(root, 'untracked.ts'), 'export {}\n')
  assert.throws(verify, /干净/u)
  assert.deepEqual(readFileSync(index), before)
})
