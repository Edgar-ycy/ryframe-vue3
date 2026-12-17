import { toolProcessEnvironment } from '../tool-inputs.ts'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import path from 'node:path'
import test from 'node:test'
import {
  restoreDatasetAuthority,
  restoreDatasetEvidence,
  type ReadDatasetEvidence,
} from '../restore-dataset-record.ts'
import { verifyRestoreDatasetAuthority } from '../restore-dataset.ts'
import { evidenceFile } from '../restore-verification.ts'
import { fixture } from './restore-dataset-fixture.ts'

type ChangedAuthority = ReturnType<typeof fixture>['authority'] & { unknown?: boolean }

test('登记原生工具只读预检绑定当前输入并返回递归冻结的权威', () => {
  const item = fixture()
  assert.deepEqual(restoreDatasetAuthority(item.authority), item.authority)
  const result = verifyRestoreDatasetAuthority(item.input, { execute: item.execute })
  assert.deepEqual(result.authority, item.authority)
  assert.deepEqual(result.lineage, item.lineage)
  assert.equal(Object.isFrozen(result), true)
  assert.equal(Object.isFrozen(result.authority.target), true)
  assert.equal(Object.isFrozen(result.lineage.scale), true)
  assert.throws(() => {
    result.lineage.scale.post_samples = 1
  }, TypeError)
  assert.equal(item.calls.length, 1)
  const [call] = item.calls
  assert.equal(call.program, item.input.tool.executable)
  assert.deepEqual(call.args, ['__source-evidence'])
  assert.deepEqual(item.toolChecks, ['verify', 'execute', 'verify'])
  assert.equal(call.settings.cwd, item.coordinatorRoot)
  assert.equal(call.settings.stdio, 'pipe')
  assert.deepEqual(JSON.parse(call.settings.input as string), {
    operation: 'restore-dataset-authority',
    arguments: {
      backend_dir: item.coordinatorRoot,
      runtime_receipt: item.input.runtimeReceipt,
      target_plan: item.input.targetPlan,
    },
    write: false,
  })
  assert.deepEqual(call.settings.env, toolProcessEnvironment())
})

test('伪造链由后端失败关闭且不会产生可供登录使用的权威', () => {
  const item = fixture({ failure: 'forged chain' })
  assert.throws(
    () => verifyRestoreDatasetAuthority(item.input, { execute: item.execute }),
    /只读预检失败/u,
  )
  assert.equal(item.calls.length, 1)
  assert.deepEqual(item.toolChecks, ['verify', 'execute', 'verify'])
})

test('worker 只消费配置冻结权威，不重读可替换的 target plan', () => {
  const item = fixture()
  writeFileSync(item.input.targetPlan, '{replaced')
  const restored = restoreDatasetEvidence(item.authority)
  assert.deepEqual(restored.authority, item.authority)
  assert.deepEqual(restored.lineage, item.lineage)
  writeFileSync(item.authority.dataset_lineage.path, '{}')
  assert.throws(() => restoreDatasetEvidence(item.authority), /登记摘要/u)
})

test('输出必须精确绑定当前 runtime、target、目标与配置阶段权威', () => {
  const mutations: ((value: ChangedAuthority) => void)[] = [
    (value) => (value.unknown = true),
    (value) => (value.runtime.sha256 = '0'.repeat(64)),
    (value) => (value.target_plan.path = path.resolve('other.json')),
    (value) => (value.target.scope_id = 'other-scope'),
    (value) => (value.execution_backend = path.resolve('other-backend')),
  ]
  for (const mutate of mutations) {
    const item = fixture()
    const changed = structuredClone(item.authority)
    mutate(changed)
    assert.throws(
      () =>
        verifyRestoreDatasetAuthority(item.input, {
          execute: () => JSON.stringify({ ok: true, result: { value: changed } }),
        }),
      /权威|不一致/u,
    )
  }
  const item = fixture()
  const expected = structuredClone(item.authority)
  expected.source_generation.sha256 = '1'.repeat(64)
  assert.throws(
    () =>
      verifyRestoreDatasetAuthority(item.input, {
        expected,
        execute: item.execute,
      }),
    /冻结结果/u,
  )
})

test('证据拒绝 canonical 路径不符和同文件同长度改写', () => {
  const alias = fixture()
  const aliasRead: ReadDatasetEvidence = (filename, label) => {
    const file = evidenceFile(filename, label)
    if (label === '来源 STOP 代次') return { ...file, path: path.join(alias.directory, 'other') }
    return file
  }
  assert.throws(
    () => verifyRestoreDatasetAuthority(alias.input, { execute: alias.execute, read: aliasRead }),
    /路径不一致/u,
  )

  const changed = fixture()
  let reads = 0
  const changingRead: ReadDatasetEvidence = (filename, label) => {
    if (label === 'C52 派生数据血缘' && ++reads === 2) {
      const before = readFileSync(filename)
      writeFileSync(filename, Buffer.from(' '.repeat(before.byteLength)))
    }
    return evidenceFile(filename, label)
  }
  assert.throws(
    () =>
      verifyRestoreDatasetAuthority(changed.input, {
        execute: changed.execute,
        read: changingRead,
      }),
    /读取期间发生变化/u,
  )
})

test('错误或不完整的原生封装不能作为数据权威且不重试', () => {
  const item = fixture()
  for (const output of [
    item.authority,
    {
      ok: false,
      error: {
        category: 'SourceEvidenceRejected',
        message: 'rejected',
        remote_write_may_have_occurred: false,
        automatic_retry_permitted: false,
      },
    },
    { ok: true, result: item.authority },
    { ok: true, result: { value: item.authority, unknown: true } },
    { ok: true, result: { value: item.authority }, unknown: true },
  ]) {
    let calls = 0
    assert.throws(
      () =>
        verifyRestoreDatasetAuthority(item.input, {
          execute: () => {
            calls++
            return JSON.stringify(output)
          },
        }),
      /只读预检失败/u,
    )
    assert.equal(calls, 1)
  }
})

test('只读预检只报告安全退出信息，调用期间输入漂移不能接受成功', () => {
  const item = fixture()
  let calls = 0
  let getters = 0
  const secret = 'PRIVATE Cookie: session; {"password":"PRIVATE"}'
  const fake = Object.defineProperty(new Error(secret), 'code', {
    get() {
      getters++
      throw new Error(secret)
    },
  })
  for (const [failure, detail] of [
    [Object.assign(new Error(secret), { status: 2, stderr: secret }), '（退出码 2）'],
    [{ code: 'ETIMEDOUT', stdout: secret, stack: secret }, '（超时）'],
    [{ status: secret, signal: secret, code: secret }, ''],
    [Object.create({ status: 42 }), ''],
    [fake, ''],
  ] as const) {
    const before = calls
    assert.throws(
      () =>
        verifyRestoreDatasetAuthority(item.input, {
          execute: () => {
            calls++
            throw failure
          },
        }),
      (error) =>
        error instanceof Error &&
        error.message === '后端恢复数据只读预检失败' + detail &&
        error.stack === `Error: ${error.message}` &&
        error.cause === undefined &&
        Object.keys(error).length === 0,
    )
    assert.equal(calls, before + 1)
  }
  assert.equal(getters, 0)
  for (const filename of [item.input.runtimeReceipt, item.input.targetPlan]) {
    const before = readFileSync(filename)
    try {
      assert.throws(
        () =>
          verifyRestoreDatasetAuthority(item.input, {
            execute: (...args) => {
              const output = item.execute(...args)
              writeFileSync(filename, Buffer.from(' '.repeat(before.byteLength)))
              return output
            },
          }),
        /预检期间.*发生变化/u,
      )
    } finally {
      writeFileSync(filename, before)
    }
  }
})

let request: (tool: unknown, target: unknown) => string
export const requestWindowTarget = (tool: unknown, target: unknown) => request(tool, target)
export const execFileSync = () => assert.fail('恢复预检不得回退 CLI')

test(
  'Windows 数据权威绑定原目标，窗口失败不重试，来源检查仍前后执行',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const entry = new URL('../restore-dataset.ts?target', import.meta.url).href
    const hooks = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (
          context.parentURL === entry &&
          ['node:child_process', './restore-window.ts'].includes(specifier)
        )
          return { url: import.meta.url, shortCircuit: true }
        return nextResolve(specifier, context)
      },
    })
    t.after(() => hooks.deregister())
    const dataset = (await import(entry)) as typeof import('../restore-dataset.ts')
    for (const fault of [false, true]) {
      const item = fixture()
      let calls = 0
      request = (tool, target) => {
        calls++
        assert.equal(tool, item.input.tool)
        assert.deepEqual(target, {
          action: 'authority',
          job: '',
          backend: item.coordinatorRoot,
          runtime: item.input.runtimeReceipt,
          target: item.input.targetPlan,
        })
        if (fault) throw new Error('PRIVATE')
        return JSON.stringify({ ok: true, result: { value: item.authority } })
      }
      const run = () => dataset.verifyRestoreDatasetAuthority(item.input)
      if (fault) assert.throws(run, /^Error: 后端恢复数据只读预检失败$/u)
      else assert.deepEqual(run().authority, item.authority)
      assert.equal(calls, 1)
      assert.deepEqual(item.toolChecks, ['verify', 'verify'])
    }
  },
)
