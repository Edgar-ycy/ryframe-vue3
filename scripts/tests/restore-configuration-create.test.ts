import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { canonicalDigest, sha256 } from '../build-source-inventory.ts'
import { createRestoreConfiguration } from '../restore-configuration-create.ts'
import { publishPrivate } from '../restore-configuration-files.ts'
import { restoreRuntimeBinding } from '../restore-runtime-binding.ts'
import { restoreRuntimeFixture } from './build-receipt-fixture.ts'

const secret = 'Private-Activated!913'
const cli = fileURLToPath(new URL('../restore-configuration-create.ts', import.meta.url))
function store(file: string, value: unknown) {
  mkdirSync(path.dirname(file), { recursive: true })
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value))
  writeFileSync(file, bytes, { mode: 0o600 })
  return { path: file, bytes: bytes.length, sha256: sha256(bytes) }
}

type Fault =
  | 'duplicate'
  | 'username'
  | 'wrong-account'
  | 'weak'
  | 'unconfirmed'
  | 'other-user'
  | 'other-plan'
  | 'broken-chain'
function fixture(t: TestContext, fault?: Fault) {
  const directory = path.resolve('.local-tests/node-unit')
  mkdirSync(directory, { recursive: true })
  const root = mkdtempSync(path.join(directory, 'p15-private-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const parent = path.join(root, '.local-tests')
  const input = path.join(parent, 'registration.json')
  const output = path.join(parent, 'frontend-tools.json')
  const coordinatorDir = path.join(root, 'coordinator')
  const coordinatorSha = 'a'.repeat(40)
  const verifierDir = path.join(root, 'verifier')
  const verifierSha = 'b'.repeat(40)
  const runnerSha = 'c'.repeat(40)
  const base = path.join(coordinatorDir, '.local-tests')
  const live = restoreRuntimeFixture({ directory: base })
  const backend = live.paths.backendExecutionRoot
  const source = path.join(backend, '.local-tests')
  const runtimeDir = path.join(base, 'artifact')
  mkdirSync(runtimeDir, { recursive: true })
  const tool = store(
    path.join(verifierDir, 'controller.exe'),
    Buffer.from('fixture tool must not execute'),
  )
  const policy = store(path.join(verifierDir, 'xtask/source-inventory.json'), {})
  const toolBinding = store(path.join(verifierDir, '.local-tests/frontend-origin-tool.json'), {
    format_version: 1,
    kind: 'frontend-origin-tool',
    executable: { path: tool.path, sha256: tool.sha256 },
    sources: [{ path: 'xtask/source-inventory.json', sha256: policy.sha256 }],
  })
  const user = 'fixture-actor'
  const account = store(
    path.join(source, 'current.toml'),
    Buffer.from(
      '[administrator]\ntenant_id = "system"\nusername = "' +
        (fault === 'wrong-account' ? 'other' : user) +
        '"\npassword = "' +
        (fault === 'weak' ? 'unusable' : secret) +
        '"\n',
    ),
  )
  const actors = Array.from({ length: 11 }, (_, index) => ({
    tenant_id: index === 0 ? 'system' : 'tenant-' + index,
    username: index === 0 ? user : 'owner-' + index,
  }))
  const scope = 'original-source'
  const plan = {
    source: { scope_id: scope },
    dataset: { admin: actors[0], administrator_credentials: account },
  }
  const reference_plan = store(path.join(source, 'plan.json'), plan)
  const dataset = store(path.join(source, 'dataset.json'), {
    tenants: actors,
    source_scope_id: scope,
  })
  const generation = path.join(base, 'generation')
  const verification = path.join(generation, 'verification')
  const source_authority = store(path.join(generation, 'candidate-admission.json'), {
    kind: 'restore-candidate-direct-session-intent',
    format_version: 1,
    admission: {
      format_version: 1,
      kind: 'restore-candidate-direct-admission',
      dataset_plan: reference_plan,
      dataset,
      scope_id: scope,
      runtime: store(path.join(base, 'registration.json'), {
        backend_root: backend,
        scope_id: scope,
      }),
    },
  })
  const activations = actors.flatMap((actor, index) => {
    const prefix = path.join(source, 'activation-' + String(index).padStart(2, '0'))
    const subject_id = String(100 + index)
    const intent = {
      ...actor,
      format_version: 1,
      kind: 'dataset-password-intent',
      scope_id: scope,
      subject_id,
      administrator_credentials: account,
      operation: 'put_auth_profile_password',
      plan_sha256: fault === 'other-plan' && index === 9 ? 'f'.repeat(64) : canonicalDigest(plan),
    }
    const intent_sha256 = canonicalDigest(intent)
    const confirmed = {
      format_version: 1,
      kind: 'dataset-password-confirmed',
      intent_sha256,
      subject_id,
    }
    return [
      store(prefix + '.intent.json', intent),
      store(prefix + '.confirmed.json', confirmed),
      store(prefix + '.completed.json', {
        format_version: 1,
        kind: fault === 'unconfirmed' && index === 10 ? 'pending' : 'dataset-password-activated',
        intent_sha256,
        subject_id: fault === 'other-user' && index === 7 ? '199' : subject_id,
        confirmed_sha256:
          fault === 'broken-chain' && index === 2 ? 'b'.repeat(64) : canonicalDigest(confirmed),
      }),
    ]
  })
  const activationAudit = store(path.join(verification, 'audit/dataset-redis-expiry.json'), {
    format_version: 1,
    kind: 'restore-candidate-dataset-redis-expiry',
    remote_writes: 0,
    activations,
  })
  const current_image = store(path.join(verification, 'before/image.json'), {})
  const tenants = structuredClone(actors)
  if (fault === 'duplicate') tenants[9].tenant_id = tenants[8].tenant_id
  if (fault === 'username') tenants[2].username = 'other'
  const dataset_lineage = store(path.join(verification, 'lineage.json'), {
    format_version: 1,
    kind: 'restore-candidate-direct-dataset-lineage',
    status: 'candidate_direct_dataset_verified',
    restore_qualified: false,
    reference_plan,
    dataset,
    source_authority,
    current_image,
    tenants,
    scale: { tenants: 11 },
    scopes: { origin_tenant_scope_id: scope },
  })
  const source_runtime = store(path.join(verification, 'source-runtime.json'), {
    format_version: 4,
    kind: 'restore-candidate-direct-source-runtime',
    status: 'source_runtime_verified',
    restore_qualified: false,
    dataset_lineage,
    before: current_image,
    source_generation: source_authority,
  })
  const source_generation = store(path.join(generation, 'stop.json'), {
    format_version: 1,
    kind: 'restore-candidate-direct-source-stop',
    status: 'candidate_direct_source_stopped',
    restore_qualified: false,
    remote_writes: 0,
    dataset_lineage,
    source_runtime,
    candidate_admission: source_authority,
  })
  const backup_receipt = store(path.join(base, 'backup.json'), {
    command: 'backup',
    status: 'completed',
    result: {
      format_version: 2,
      kind: 'restore-reference-backup',
      source_generation,
      source_export: { source_generation },
      manifest: store(path.join(base, 'manifest.json'), live.binding.manifest),
    },
  })
  const planValue = {
    ...live.targetPlan,
    format_version: 2,
    candidate_sources: store(path.join(base, 'candidate.json'), {}),
    candidate_arm_sha256: 'c'.repeat(64),
    backup_receipt,
  }
  for (const key of ['comparison_sources', 'comparison_arm', 'comparison_arm_sha256'])
    Reflect.deleteProperty(planValue, key)
  const targetPlan = store(path.join(base, 'target.json'), planValue)
  const bindings = store(live.paths.bindings, live.bindingsBytes)
  const folder = path.join(source, 'configuration')
  const common = store(
    path.join(folder, 'app.toml'),
    Buffer.from('[rate_limit]\ncapacity=191\nwindow_secs=17\napi_window_secs=63\n'),
  )
  const config = store(
    path.join(folder, 'app.test.toml'),
    Buffer.from(
      '[rate_limit]\ncapacity=202\n[rate_limit.api_limits]\n"POST /api/v1/auth/login"=13\n',
    ),
  )
  const { authority } = restoreRuntimeBinding({
    ...live.binding,
    targetPlanBytes: readFileSync(targetPlan.path),
    frontendEndpoint: live.runtime.endpoints.frontend,
  })
  const launch = store(path.join(live.paths.runtimeDir, 'runtime-launch.json'), {
    request: {
      format_version: 2,
      kind: 'restore-runtime-launch-request',
      runtime_directory: live.paths.runtimeDir,
      authority,
      paths: { bindings: bindings.path },
      digests: { bindings: bindings.sha256 },
      tools: {
        coordinator_root: coordinatorDir,
        coordinator_head: coordinatorSha,
        frontend_server: tool,
      },
      environment: {
        configurations: {
          api: {
            directory: folder,
            files: {
              'app.toml': { bytes: common.bytes, sha256: common.sha256 },
              'app.test.toml': { bytes: config.bytes, sha256: config.sha256 },
            },
          },
        },
      },
    },
  })
  live.runtime.paths.launch = launch.path
  live.runtime.digests.launch = launch.sha256
  const runtimeReceipt = store(path.join(base, 'runtime.json'), live.runtime)
  const request = {
    format_version: 1,
    kind: 'restore-browser-configuration',
    runnerRoot: root,
    runnerSha,
    coordinatorDir,
    coordinatorSha,
    verifierDir,
    verifierSha,
    toolBinding,
    bindings,
    runtimeReceipt,
    targetPlan,
    activationAudit,
    runtimeDir,
    loginBudgetState: path.join(runtimeDir, 'login-budget.json'),
  }
  store(input, request)
  const expected = new Map([
    [root, runnerSha],
    [coordinatorDir, coordinatorSha],
    [verifierDir, verifierSha],
  ])
  const checks = {
    owner: (dir: string, executable: string) => {
      assert.equal(dir, parent)
      assert.equal(executable, tool.path)
      return 'local-only'
    },
    checkout: (dir: string, sha: string) => {
      assert.equal(expected.get(dir), sha)
      return dir
    },
  }
  const args = ['--input', input, '--tool', tool.path, '--write']
  const run = () => createRestoreConfiguration(root, args, checks)
  return {
    root,
    parent,
    input,
    output,
    args,
    request,
    checks,
    run,
    account,
    actors,
    tool,
    config,
    launch,
    activations,
  }
}

function unchanged(f: ReturnType<typeof fixture>, run = f.run) {
  const listing = () =>
    readdirSync(f.parent)
      .sort()
      .map((name) => [name, sha256(readFileSync(path.join(f.parent, name)))])
  const before = listing()
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /恢复配置生成失败/u)
    for (const value of [secret, f.root, f.actors[0].username])
      assert.ok(!error.message.includes(value))
    return true
  })
  assert.deepEqual(listing(), before)
}

test('按登记的真实输入形状首次生成 core preview，重用自检，11 租户与限流一致', (t) => {
  const f = fixture(t)
  assert.equal(f.run(), 11)
  const result = JSON.parse(readFileSync(f.output, 'utf8'))
  assert.deepEqual(Object.keys(result), ['real_browser'])
  const config = result.real_browser
  assert.equal(config.fixture, 'core')
  assert.equal(config.serverMode, 'preview')
  assert.equal(config.baseURL, 'http://127.0.0.1:4174')
  assert.equal(config.scopeId, 'target-v3')
  assert.equal(config.tenantId, 'system')
  assert.equal(config.username, f.actors[0].username)
  assert.ok(config.password === secret)
  assert.deepEqual(
    Object.keys(config.restorePasswords),
    f.actors.map((actor) => actor.tenant_id),
  )
  assert.ok(Object.values(config.restorePasswords).every((value) => value === secret))
  assert.equal(config.credentialEndpoint, undefined)
  assert.equal(config.requestCapacity, 202)
  assert.equal(config.requestWindowSeconds, 17)
  assert.equal(config.loginCapacity, 13)
  assert.equal(config.loginWindowSeconds, 63)
  assert.equal(statSync(f.output).nlink, 1)
  if (process.platform !== 'win32') assert.equal(statSync(f.output).mode & 0o777, 0o600)
  const check = fileURLToPath(new URL('../restore-configuration-check.ts', import.meta.url))
  const resultCheck = spawnSync(process.execPath, [check], {
    cwd: f.root,
    encoding: 'utf8',
    windowsHide: true,
  })
  assert.equal(resultCheck.status, 0)
  assert.equal(resultCheck.stderr, '')
  assert.equal(resultCheck.stdout.trim(), '{"tenants":11}')
  unchanged(f)
})

test('错位或重复租户、伪造凭据、未改密及激活链不完整均不写入', (t) => {
  for (const fault of [
    'duplicate',
    'username',
    'wrong-account',
    'weak',
    'unconfirmed',
    'other-user',
    'other-plan',
    'broken-chain',
  ] as const)
    unchanged(fixture(t, fault))
})

test('拒绝口令传参、业务入口、额外字段、错位工具或 SHA、控制文件和锁冲突', (t) => {
  const f = fixture(t)
  for (const args of [
    [],
    f.args.slice(0, -1),
    [...f.args, '--password', secret],
    ['--input', secret, '--tool', f.tool.path, '--write'],
  ]) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: f.root,
      encoding: 'utf8',
      windowsHide: true,
    })
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /恢复配置生成失败/u)
    assert.ok(!result.stderr.includes(secret) && !result.stderr.includes(f.root))
    assert.ok(!existsSync(f.output))
  }
  for (const change of [
    { credentialEndpoint: 'http://127.0.0.1:2' },
    { password: secret },
    { password_env: 'IGNORED' },
    { runnerRoot: f.request.verifierDir },
    { runnerSha: 'e'.repeat(40) },
    { coordinatorSha: 'e'.repeat(40) },
    { verifierSha: 'e'.repeat(40) },
    { runtimeDir: f.root },
    { loginBudgetState: f.output },
    { runtimeReceipt: f.request.bindings },
    { targetPlan: f.request.runtimeReceipt },
    { activationAudit: f.request.targetPlan },
  ]) {
    store(f.input, { ...f.request, ...change })
    unchanged(f)
  }
  const duplicate = JSON.stringify(f.request).replace('{', '{"runnerSha":"' + secret + '",')
  writeFileSync(f.input, duplicate)
  unchanged(f)
  store(f.input, f.request)
  for (const name of ['browser-control.json', 'frontend-tools.json.lock', 'frontend-tools.json']) {
    const other = path.join(f.parent, name)
    writeFileSync(other, secret)
    unchanged(f)
    unlinkSync(other)
  }
})

test('已登记凭据、API 绑定和工具原件漂移时拒绝，无父目录权限证明时零写入', (t) => {
  const f = fixture(t)
  const owner = f.checks.owner
  let calls = 0
  const savedTool = readFileSync(f.tool.path)
  writeFileSync(f.tool.path, Buffer.alloc(savedTool.length, 65))
  f.checks.owner = (...args) => {
    calls++
    return owner(...args)
  }
  unchanged(f)
  assert.equal(calls, 0)
  writeFileSync(f.tool.path, savedTool)
  f.checks.owner = () => {
    throw new Error(secret)
  }
  unchanged(f)
  f.checks.owner = owner
  for (const file of [f.account, f.config, f.launch, f.activations[32], f.tool]) {
    const saved = readFileSync(file.path)
    writeFileSync(file.path, secret)
    unchanged(f)
    writeFileSync(file.path, saved)
  }
  let count = 0
  f.checks.owner = (...args) => {
    if (++count === 2) writeFileSync(f.account.path, secret)
    return owner(...args)
  }
  unchanged(f)
})

test('登录预算只复用一致的原件，拒绝账本冲突与在用锁', (t) => {
  const f = fixture(t)
  const ledger = f.request.loginBudgetState
  const binding = { scope: 'target-v3', capacity: 13, windowMs: 63000 }
  const state = { version: 1, binding, observedAt: Date.now(), buckets: {} }
  store(ledger, { ...state, binding: { ...binding, capacity: 20 } })
  unchanged(f)
  const original = store(ledger, state)
  writeFileSync(ledger + '.lock', secret)
  unchanged(f)
  unlinkSync(ledger + '.lock')
  assert.equal(f.run(), 11)
  assert.equal(sha256(readFileSync(ledger)), original.sha256)
})

test('临时文件同步后如发生并发抢占，保留原目标并且不遗留自己的私有临时件', (t) => {
  const f = fixture(t)
  const before = readdirSync(f.parent)
  const winner = Buffer.from('existing protected configuration')
  assert.throws(() =>
    publishPrivate(f.parent, Buffer.from(secret), () =>
      writeFileSync(f.output, winner, { flag: 'wx' }),
    ),
  )
  assert.ok(readFileSync(f.output).equals(winner))
  assert.deepEqual(readdirSync(f.parent).sort(), [...before, 'frontend-tools.json'].sort())
})
