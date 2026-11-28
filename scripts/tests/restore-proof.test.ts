import assert from 'node:assert/strict'
import test from 'node:test'
import { sha256 } from '../build-source-inventory.ts'
import { restoreProofBindings } from '../restore-proof-bindings.ts'
import { buildRestoreEvidence } from '../restore-proof.ts'
import { b0BuildSources, legacyB0FrontendBuild } from './build-receipt-fixture.ts'
import { buildRestoreProof, fixture, type ProofFixture } from './restore-proof-fixture.ts'

type ChangeFixture = (value: ProofFixture) => void

test('证明绑定完整真实测试结果、数据验证时刻、运行收据与精确源码', () => {
  const value = fixture()
  const result = buildRestoreProof(value)
  assert.equal(result.plan_hash, value.bindings.record.plan_hash)
  assert.equal((result.scenarios as readonly unknown[]).length, 9)
  assert.equal(result.completed_at, new Date(3000).toISOString())
  assert.equal(result.runtime_receipt_sha256, value.verifiedRuntimeDigest)
  assert.equal(result.backup_source_sha, value.runtime.source.backup_source_sha)
  assert.equal(result.backend_product_sha, value.runtime.source.backend_product_sha)
  assert.equal(result.backend_execution_sha, value.runtime.source.backend_execution_sha)
  assert.equal(result.runner_sha, value.runnerSha)
  assert.equal(result.verifier_sha, value.verifierSha)
  assert.match(result.tests_receipt_sha256 as string, /^[a-f0-9]{64}$/u)
  assert.equal(result.target_plan_sha256, sha256(value.targetPlanBytes))
  assert.equal(result.source_generation_sha256, value.sourceGeneration.sha256)
  assert.equal(result.dataset_lineage_sha256, value.datasetLineage.sha256)
})

test('B0 业务证明区分备份、产品、执行与适配来源', () => {
  const value = fixture({
    backupSourceSha: 'a'.repeat(40),
    ...b0BuildSources,
    frontendBuildReceipt: legacyB0FrontendBuild,
  })
  const proof = buildRestoreProof(value)
  assert.equal(proof.backup_source_sha, 'a'.repeat(40))
  assert.equal(proof.backend_product_sha, b0BuildSources.backendProductSha)
  assert.equal(proof.backend_execution_sha, b0BuildSources.backendExecutionSha)
  assert.equal(proof.frontend_sha, b0BuildSources.frontendSha)
  assert.equal(proof.backend_adapter_contract, 'legacy-stable-readiness-b0-v1')
})

test('runner、协调器与 verifier 必须使用精确源码路径和 SHA', () => {
  for (const change of [
    (value) => {
      value.runnerSha = 'a'.repeat(39)
    },
    (value) => {
      value.verifierSha = 'A'.repeat(40)
    },
    (value) => {
      value.runnerRoot = 'runner'
    },
    (value) => {
      value.coordinatorRoot = 'coordinator'
    },
    (value) => {
      value.coordinatorSha = 'D'.repeat(40)
    },
  ] satisfies ChangeFixture[]) {
    const value = fixture()
    change(value)
    assert.throws(() => buildRestoreProof(value), /runner|verifier|coordinator/u)
  }
})

test('来源 STOP 与 C52 血缘必须使用不同的完整文件描述', () => {
  for (const change of [
    (value) => {
      value.sourceGeneration.bytes = 0
    },
    (value) => {
      value.datasetLineage.sha256 = 'A'.repeat(64)
    },
    (value) => {
      value.datasetLineage.path = value.sourceGeneration.path
    },
    (value) => {
      Reflect.set(value.sourceGeneration, 'unknown', true)
    },
  ] satisfies ChangeFixture[]) {
    const value = fixture()
    change(value)
    assert.throws(() => buildRestoreProof(value), /STOP|血缘/u)
  }
})

test('测试 sidecar 绑定运行副本、目标计划、五类来源和执行源码', () => {
  const value = fixture({
    backupSourceSha: 'a'.repeat(40),
    ...b0BuildSources,
    frontendBuildReceipt: legacyB0FrontendBuild,
  })
  const evidence = buildRestoreEvidence(value)
  assert.deepEqual(
    Object.keys(evidence.proof).sort(),
    [
      'axe_serious_or_critical',
      'backend_adapter_contract',
      'backend_execution_sha',
      'backend_product_sha',
      'backup_source_sha',
      'completed_at',
      'dataset_lineage_sha256',
      'frontend_sha',
      'frontend_url',
      'plan_hash',
      'restore_id',
      'runner_sha',
      'scenarios',
      'scope_id',
      'source_generation_sha256',
      'started_at',
      'target_plan_sha256',
      'tests_receipt_sha256',
      'unexpected_console_messages',
      'unexpected_network_failures',
      'verifier_sha',
      'runtime_receipt_sha256',
    ].sort(),
  )
  assert.deepEqual(evidence.testsReceipt, {
    format_version: 1,
    kind: 'restore-browser-tests',
    restore: {
      id: value.bindings.record.plan.id,
      plan_hash: value.bindings.record.plan_hash,
      scope_id: value.bindings.record.plan.scope_id,
    },
    runtime: {
      path: value.runtimeEvidencePath,
      bytes: value.runtimeBytes.byteLength,
      sha256: value.verifiedRuntimeDigest,
    },
    target_plan: {
      path: value.targetPlanPath,
      bytes: value.targetPlanBytes.byteLength,
      sha256: sha256(value.targetPlanBytes),
    },
    source_generation: value.sourceGeneration,
    dataset_lineage: value.datasetLineage,
    sources: {
      ...value.runtime.source,
      runner: { root: value.runnerRoot, sha: value.runnerSha },
      coordinator: { root: value.coordinatorRoot, sha: value.coordinatorSha },
      verifier: { root: value.verifierRoot, sha: value.verifierSha },
    },
    frontend_url: value.frontendEndpoint,
    started_at: new Date(value.started).toISOString(),
    completed_at: new Date(value.completed).toISOString(),
    runs: value.runs,
  })
  assert.equal(evidence.proof.tests_receipt_sha256, sha256(evidence.testsBytes))
})

test('恢复 ID 与资源 scope 使用正式生产边界', () => {
  const bytesAfter = (
    value: ProofFixture,
    field: 'id' | 'backup_id' | 'scope_id',
    fieldValue: string,
  ) => {
    value.bindings.record.plan[field] = fieldValue
    if (field === 'backup_id') value.bindings.manifest.id = fieldValue
    if (field === 'scope_id') value.bindings.record.plan.object_prefix = `${fieldValue}/`
    value.bindings.record.plan_hash = sha256(
      Buffer.from(JSON.stringify(value.bindings.record.plan)),
    )
    return Buffer.from(JSON.stringify(value.bindings))
  }

  for (const [field, value] of [
    ['id', 'r'.repeat(64)],
    ['backup_id', 'b'.repeat(64)],
    ['scope_id', 'a1'],
    ['scope_id', `a${'_'.repeat(46)}z`],
  ] as const) {
    assert.doesNotThrow(() => restoreProofBindings(bytesAfter(fixture(), field, value)))
  }
  for (const [field, value] of [
    ['id', 'Restore'],
    ['id', 'restore.v2'],
    ['id', '_restore'],
    ['id', 'r'.repeat(65)],
    ['backup_id', 'Backup'],
    ['backup_id', 'backup.v2'],
    ['backup_id', 'b'.repeat(65)],
    ['scope_id', 'a'],
    ['scope_id', `a${'_'.repeat(47)}z`],
    ['scope_id', 'Scope'],
    ['scope_id', 'scope.dot'],
    ['scope_id', '-scope'],
    ['scope_id', 'scope-'],
  ] as const) {
    assert.throws(() => restoreProofBindings(bytesAfter(fixture(), field, value)))
  }

  for (const scope of ['a1', `a${'_'.repeat(46)}z`]) {
    const value = fixture()
    value.bindings.manifest.scope_id = scope
    assert.doesNotThrow(() => restoreProofBindings(Buffer.from(JSON.stringify(value.bindings))))
  }
  for (const scope of [
    undefined,
    'a',
    `a${'_'.repeat(47)}z`,
    'Source',
    'source.v2',
    '-source',
    'source-',
    'isolated-v3',
  ]) {
    const value = fixture()
    if (scope === undefined) Reflect.deleteProperty(value.bindings.manifest, 'scope_id')
    else value.bindings.manifest.scope_id = scope
    assert.throws(() => restoreProofBindings(Buffer.from(JSON.stringify(value.bindings))))
  }
})

test('仅格式正确的摘要、替换的运行收据或绑定收据不能生成证明', () => {
  const wrongDigest = fixture()
  wrongDigest.verifiedRuntimeDigest = 'd'.repeat(64)
  assert.throws(() => buildRestoreProof(wrongDigest), /实际摘要/u)

  const changedRuntime = fixture()
  changedRuntime.runtime.restore.scope_id = 'other'
  changedRuntime.runtimeBytes = Buffer.from(JSON.stringify(changedRuntime.runtime))
  changedRuntime.verifiedRuntimeDigest = sha256(changedRuntime.runtimeBytes)
  assert.throws(() => buildRestoreProof(changedRuntime), /运行产物收据/u)

  const changedBindings = fixture()
  changedBindings.bindings.record.plan.scope_id = 'other'
  changedBindings.bindingsBytes = Buffer.from(JSON.stringify(changedBindings.bindings))
  assert.throws(() => buildRestoreProof(changedBindings), /恢复业务验收/u)
})
