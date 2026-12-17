import assert from 'node:assert/strict'
import test from 'node:test'
import { sha256 } from '../build-source-inventory.ts'
import { buildRestoreEvidence, requiredScenarios } from '../restore-proof.ts'
import { buildRestoreProof, fixture, type ProofFixture } from './restore-proof-fixture.ts'

type ChangeFixture = (value: ProofFixture) => void
type ChangeRun = (run: ProofFixture['runs'][number]) => void

test('v3 运行收据必须绑定摘要、绝对路径、精确源码与完整进程集合', () => {
  for (const change of [
    (value) => {
      value.runtime.digests.bindings = 'a'.repeat(64)
    },
    (value) => {
      value.runtime.paths.bindings = 'bindings.json'
    },
    (value) => {
      value.runtime.source.backup_source_sha = 'e'.repeat(40)
    },
    (value) => {
      value.runtime.source.backend_product_sha = 'e'.repeat(40)
    },
    (value) => {
      value.runtime.source.backend_execution_sha = 'e'.repeat(40)
    },
    (value) => {
      value.runtime.source.frontend_sha = 'e'.repeat(40)
    },
    (value) => {
      value.runtime.backend.sources.full.source.snapshot.clean = false
    },
    (value) => {
      value.runtime.processes.api.receipt_path = 'api.json'
    },
    (value) => {
      value.runtime.processes.worker.receipt_sha256 = 'invalid'
    },
    (value) => {
      Reflect.set(value.runtime.backend.artifacts.api, 'bytes', '1')
    },
    (value) => {
      value.runtime.frontend.files[0].path = '../index.html'
    },
    (value) => {
      value.runtime.endpoints.frontend = 'http://localhost:4174'
    },
    (value) => {
      Reflect.deleteProperty(value.runtime.processes, 'frontend')
    },
  ] satisfies ChangeFixture[]) {
    const value = fixture()
    change(value)
    value.runtimeBytes = Buffer.from(JSON.stringify(value.runtime))
    value.verifiedRuntimeDigest = sha256(value.runtimeBytes)
    assert.throws(() => buildRestoreProof(value), /运行产物收据/u)
  }
})

test('旧版本、字段缺失、未知字段与字段类型错误不能生成恢复证明', () => {
  for (const change of [
    (value) => {
      value.runtime.format_version = 2
    },
    (value) => {
      Reflect.deleteProperty(value.runtime.restore, 'data_verified_at')
    },
    (value) => {
      Reflect.set(value.runtime.paths, 'runtime_dir', 7)
    },
    (value) => {
      Reflect.set(value.runtime.processes.api.identity, 'pid', '101')
    },
    (value) => {
      Reflect.set(value.runtime, 'backend', [])
    },
    (value) => {
      Reflect.set(value.runtime.restore, 'unknown', true)
    },
    (value) => {
      Reflect.set(value.runtime, 'unknown', true)
    },
  ] satisfies ChangeFixture[]) {
    const value = fixture()
    change(value)
    value.runtimeBytes = Buffer.from(JSON.stringify(value.runtime))
    value.verifiedRuntimeDigest = sha256(value.runtimeBytes)
    assert.throws(() => buildRestoreProof(value), /运行产物收据/u)
  }
})

test('失败、跳过、重跑和缺失场景不能生成成功恢复证明', () => {
  for (const changed of [
    [{ title: ['失败'], status: 'failed', retry: 0, scenarios: requiredScenarios }],
    [{ title: ['跳过'], status: 'skipped', retry: 0, scenarios: requiredScenarios }],
    [{ title: ['重跑'], status: 'passed', retry: 1, scenarios: requiredScenarios }],
    [{ title: ['缺失'], status: 'passed', retry: 0, scenarios: ['login'] }],
    [
      {
        title: ['缺失恢复数据'],
        status: 'passed',
        retry: 0,
        scenarios: requiredScenarios.filter((name) => name !== 'restored-data'),
      },
    ],
    [],
  ]) {
    const value = fixture()
    value.runs = changed
    assert.throws(() => buildRestoreProof(value))
  }
  for (const [title, scenario] of [
    ['重复', requiredScenarios[0]],
    ['未知', 'unknown'],
  ]) {
    const value = fixture()
    value.runs.at(-1)!.scenarios = [scenario]
    assert.throws(
      () => buildRestoreProof(value),
      { message: '恢复业务验收场景缺失、重复或未知：restored-data' },
      title,
    )
  }
  const value = fixture()
  value.status = 'timedout'
  assert.throws(() => buildRestoreProof(value))
})

test('九项标记齐全仍须逐份核验实际七个文件，保留运行与标记原序', () => {
  for (const alter of [
    (runs) => runs.splice(0, runs.length, { ...runs[0], scenarios: [...requiredScenarios] }),
    (runs) => {
      runs[0].scenarios.push(...runs.pop()!.scenarios)
    },
    (runs) => {
      runs[0].title[0] = 'replacement.spec.ts'
    },
    (runs) => {
      runs[0].title[0] = runs[1].title[0]
    },
    (runs) => {
      runs[0].title.pop()
    },
    (runs) => {
      const login = runs[0].scenarios
      runs[0].scenarios = runs[1].scenarios
      runs[1].scenarios = login
    },
    (runs) => runs.push({ ...runs[0], scenarios: [] }),
  ] satisfies ((runs: ProofFixture['runs']) => void)[]) {
    const value = fixture()
    alter(value.runs)
    assert.throws(() => buildRestoreProof(value), /测试文件|场景与测试文件/u)
  }
  const valid = fixture()
  valid.runs[2].scenarios.reverse()
  valid.runs.reverse()
  assert.deepEqual(buildRestoreEvidence(valid).testsReceipt.runs, valid.runs)
})

test('测试 sidecar 的每个 run 必须使用后端接受的严格字段', () => {
  for (const change of [
    (run) => {
      Reflect.deleteProperty(run, 'title')
    },
    (run) => {
      run.title = []
    },
    (run) => {
      run.title = [' ']
    },
    (run) => {
      Reflect.set(run, 'scenarios', [null, ...requiredScenarios.slice(1)])
    },
    (run) => {
      Reflect.set(run, 'unknown', true)
    },
  ] satisfies ChangeRun[]) {
    const value = fixture()
    change(value.runs[0])
    assert.throws(() => buildRestoreProof(value))
  }
})

test('旧备份、不匹配计划与非单调时间被拒绝', () => {
  for (const change of [
    (value) => {
      value.started = 0
    },
    (value) => {
      value.completed = 1000
    },
    (value) => {
      value.bindings.manifest.id = 'old'
      value.bindingsBytes = Buffer.from(JSON.stringify(value.bindings))
    },
    (value) => {
      value.bindings.record.status = 'running'
      value.bindingsBytes = Buffer.from(JSON.stringify(value.bindings))
    },
    (value) => {
      value.bindings.record.plan_hash = 'a'.repeat(64)
      value.bindingsBytes = Buffer.from(JSON.stringify(value.bindings))
    },
  ] satisfies ChangeFixture[]) {
    const value = fixture()
    change(value)
    assert.throws(() => buildRestoreProof(value))
  }
})

test('数据验证时间缺少时区时，摘要匹配的运行收据仍被拒绝', () => {
  const value = fixture({ dataVerifiedAt: '1970-01-01T00:00:01.000' })
  assert.throws(() => buildRestoreProof(value), {
    message: '运行产物收据与演练、源码、构建或进程集合不一致',
  })
})

test('恢复计划分别拒绝重复的逻辑和物理数据库目标', () => {
  for (const kind of ['逻辑', '物理']) {
    const value = fixture()
    const { plan } = value.bindings.record
    const [target] = plan.databases
    plan.databases.push({
      ...target,
      source_key: 'another',
      target_key: kind === '逻辑' ? target.target_key : 'another',
      database: kind === '逻辑' ? `${target.database}_another` : target.database.toUpperCase(),
    })
    value.bindings.record.plan_hash = sha256(Buffer.from(JSON.stringify(plan)))
    value.bindingsBytes = Buffer.from(JSON.stringify(value.bindings))
    assert.throws(
      () => buildRestoreProof(value),
      { message: '恢复计划包含重复逻辑或物理数据库目标' },
      kind,
    )
  }
})
