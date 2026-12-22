import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { sha256 } from '../build-source-inventory.ts'
import { restoreRuntimeFixture } from './build-receipt-fixture.ts'

const command = fileURLToPath(new URL('../restore-configuration-check.ts', import.meta.url))
const sentinel = 'PRIVATE_NEVER_PRINT'
const tenantIds = Array.from({ length: 11 }, (_, index) => 'tenant-' + index)

function write(file: string, value: unknown) {
  mkdirSync(path.dirname(file), { recursive: true })
  const bytes = Buffer.from(JSON.stringify(value))
  writeFileSync(file, bytes)
  return { path: file, bytes: bytes.length, sha256: sha256(bytes) }
}

function fixture(t: TestContext, tenants = tenantIds, mismatch = false) {
  const base = path.resolve('.local-tests/node-unit')
  mkdirSync(base, { recursive: true })
  const root = mkdtempSync(path.join(base, 'core-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const config = path.join(root, '.local-tests/frontend-tools.json')
  const control = path.join(root, '.local-tests/browser-control.json')
  const coordinator = path.join(root, 'coordinator')
  const store = path.join(coordinator, '.local-tests')
  const verifier = path.join(root, 'verifier')
  const runtimeDir = path.join(store, 'browser')
  mkdirSync(runtimeDir, { recursive: true })
  const runtime = restoreRuntimeFixture({ directory: store })
  const dataset = write(path.join(store, 'lineage.json'), {
    format_version: 1,
    restore_qualified: false,
    kind: 'restore-candidate-direct-dataset-lineage',
    status: 'candidate_direct_dataset_verified',
    scale: { tenants: 11 },
    tenants: tenants.map((tenant_id) => ({ tenant_id })),
  })
  const source = write(path.join(store, 'source-runtime.json'), {
    format_version: 4,
    kind: 'restore-candidate-direct-source-runtime',
    status: 'source_runtime_verified',
    dataset_lineage: mismatch ? { ...dataset, sha256: '0'.repeat(64) } : dataset,
  })
  const generation = write(path.join(store, 'stop.json'), {
    format_version: 1,
    remote_writes: 0,
    restore_qualified: false,
    kind: 'restore-candidate-direct-source-stop',
    status: 'candidate_direct_source_stopped',
    source_runtime: source,
    dataset_lineage: dataset,
  })
  const manifest = write(path.join(store, 'manifest.json'), runtime.binding.manifest)
  const backup = write(path.join(store, 'backup.json'), {
    command: 'backup',
    status: 'completed',
    result: {
      format_version: 2,
      kind: 'restore-reference-backup',
      source_generation: generation,
      source_export: { source_generation: generation },
      manifest,
    },
  })
  const plan = {
    ...runtime.targetPlan,
    format_version: 2,
    backup_receipt: backup,
    candidate_arm_sha256: 'f'.repeat(64),
    candidate_sources: write(path.join(store, 'candidate.json'), {}),
  }
  for (const field of ['comparison_sources', 'comparison_arm', 'comparison_arm_sha256'])
    Reflect.deleteProperty(plan, field)
  const target = write(path.join(store, 'target.json'), plan)
  const receipt = write(path.join(store, 'runtime.json'), runtime.runtime)
  write(runtime.paths.bindings, runtime.binding)
  // 使用普通文本文件充当原件。预检不应执行文件路径指向的程序。
  const executable = write(path.join(verifier, 'registered-tool'), sentinel)
  const policy = write(path.join(verifier, 'xtask/source-inventory.json'), {
    format_version: 1,
    files: ['xtask/source-inventory.json'],
    trees: [],
    excluded_directories: [],
  })
  const binding = write(path.join(verifier, '.local-tests/frontend-origin-tool.json'), {
    format_version: 1,
    kind: 'frontend-origin-tool',
    executable: { path: executable.path, sha256: executable.sha256 },
    sources: [{ path: 'xtask/source-inventory.json', sha256: policy.sha256 }],
  })
  const input = {
    scopeId: runtime.binding.record.plan.scope_id,
    tenantId: tenantIds[0],
    username: sentinel,
    password: sentinel,
    fixture: 'core',
    serverMode: 'preview',
    workerTool: { root: verifier, binding },
    backendDir: runtime.paths.backendExecutionRoot,
    runtimeDir,
    requestCapacity: 100,
    requestWindowSeconds: 60,
    loginCapacity: 5,
    loginWindowSeconds: 60,
    loginBudgetState: path.join(runtimeDir, 'budget.json'),
    baseURL: runtime.runtime.endpoints.frontend,
    restore: {
      bindings: runtime.paths.bindings,
      runtimeReceipt: receipt.path,
      targetPlan: target.path,
      coordinatorDir: coordinator,
      coordinatorSha: 'a'.repeat(40),
      verifierDir: verifier,
      verifierSha: 'b'.repeat(40),
      runnerSha: 'c'.repeat(40),
    },
    restorePasswords: Object.fromEntries(tenantIds.map((id) => [id, sentinel])),
  }
  const save = (changes: Record<string, unknown> = {}) =>
    write(config, { real_browser: { ...input, ...changes } })
  save()
  return {
    root,
    input,
    config,
    control,
    save,
    receipt,
    backup,
    dataset,
    policy,
    executable,
    binding,
  }
}

function snapshot(root: string) {
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .sort()
    .map((name) => {
      const file = path.join(root, name)
      const stat = statSync(file, { bigint: true })
      return [name, stat.mtimeNs, stat.isFile() ? sha256(readFileSync(file)) : null]
    })
}

function run(root: string, stage?: string, ...args: string[]) {
  const before = snapshot(root)
  const result = spawnSync(process.execPath, [command, ...args], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    stdio: 'pipe',
  })
  assert.deepEqual(snapshot(root), before)
  assert.ifError(result.error)
  assert.equal(result.signal, null)
  for (const secret of [sentinel, root, ...tenantIds]) {
    assert.equal((result.stdout + result.stderr).includes(secret), false)
  }
  if (stage) {
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.ok(result.stderr.startsWith(stage + '检查失败'))
    assert.equal(result.stderr.trim().split('\n').length, 1)
  } else {
    assert.equal(result.status, 0)
    assert.equal(result.stderr, '')
    assert.deepEqual(JSON.parse(result.stdout), { tenants: 11 })
  }
}

test('仅从 runner 本地收据检查 11 个租户，不启动工具或产出证明', (t) => {
  const { root, save } = fixture(t)
  run(root)
  save({ fixture: undefined, serverMode: undefined })
  run(root)
  run(root, '参数', sentinel)
})

test('普通 core、错误站点、运行绑定缺项和损坏的私有配置无法进入恢复流程', (t) => {
  const { root, input, config, save } = fixture(t)
  for (const change of [
    { restore: undefined },
    { baseURL: undefined },
    { serverMode: 'dev' },
    { fixture: 'business' },
    { restore: { ...input.restore, runnerSha: sentinel } },
    { restore: { ...input.restore, targetPlan: undefined } },
  ]) {
    save(change)
    run(root, '配置')
  }
  save({ baseURL: 'http://127.0.0.1:4175' })
  run(root, '运行')
  writeFileSync(config, '{"real_browser":"' + sentinel)
  run(root, '配置')
  rmSync(config)
  run(root, '配置')
})

test('控制文件即使非 JSON 也先拒绝并保留，不能覆盖本次参数', (t) => {
  const { root, control } = fixture(t)
  writeFileSync(control, sentinel)
  run(root, '控制')
})

test('登录映射拒绝缺失、缺项、键数相同但租户错位及重复来源', (t) => {
  const { root, input, save } = fixture(t)
  save({ tenantId: 'not-a-restored-tenant' })
  run(root, '租户')
  const copy = { ...input.restorePasswords }
  Reflect.deleteProperty(copy, tenantIds[0])
  for (const mapping of [
    undefined,
    copy,
    { ...copy, wrong: sentinel },
    { ...input.restorePasswords, extra: sentinel },
  ]) {
    save({ restorePasswords: mapping })
    run(root, '租户')
  }
  save({ restorePasswords: { ...input.restorePasswords, [tenantIds[0]]: ' ' } })
  run(root, '配置')
  run(fixture(t, [...tenantIds.slice(1), tenantIds[1]]).root, '血缘')
  run(fixture(t, tenantIds, true).root, '血缘')
})

test('完整的凭据映射也不能接受自报的工具来源及声明覆盖', (t) => {
  const { root, save, input, executable, binding } = fixture(t)
  const forged = write(binding.path, {
    format_version: 1,
    kind: 'frontend-origin-tool',
    executable: { path: executable.path, sha256: executable.sha256 },
    sources: [{ path: '../' + sentinel, sha256: executable.sha256 }],
  })
  save({ workerTool: { ...input.workerTool, binding: forged } })
  run(root, '工具')
  write(path.join(root, 'config/tools.json'), { real_browser: { password: sentinel } })
  run(root, '配置')
})

test('拒绝工具绑定、程序、源码、运行及备份链原件伪造', (t) => {
  for (const field of [
    'binding',
    'policy',
    'executable',
    'receipt',
    'backup',
    'dataset',
  ] as const) {
    const f = fixture(t)
    write(f[field].path, { forged: sentinel })
    run(
      f.root,
      field === 'receipt' ? '运行' : field === 'backup' || field === 'dataset' ? '血缘' : '工具',
    )
  }
})
