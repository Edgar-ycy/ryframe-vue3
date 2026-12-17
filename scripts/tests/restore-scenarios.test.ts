import assert from 'node:assert/strict'
import {
  mkdirSync as createDirectory,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { readFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { sha256 } from '../build-source-inventory.ts'
import { verifyRestoreDatasetAuthority } from '../restore-dataset.ts'
import { requiredScenarios, restoreSpecScenarios } from '../restore-proof.ts'
import {
  realTestSelection,
  restoreSpecs,
  type RestoreBrowserEnvironment,
} from '../restore-scenarios.ts'
import { b0BuildSources, legacyB0FrontendBuild } from './build-receipt-fixture.ts'
import { restoreScenarioFixture } from './restore-scenario-fixture.ts'

const root = path.resolve(import.meta.dirname, '../..')

type RestoreFixtureOptions = Parameters<typeof restoreScenarioFixture>[1]
type AuthorityInput = Parameters<typeof verifyRestoreDatasetAuthority>[0]

function restoreFixture(t: TestContext, options?: RestoreFixtureOptions) {
  const value = restoreScenarioFixture(t, options)
  return {
    ...value,
    datasetAuthority(input: AuthorityInput) {
      assert.equal(Object.hasOwn(input, 'python'), false)
      assert.equal(input.tool, value.tool)
      assert.equal(input.backendRoot, value.restore.coordinatorDir)
      return { authority: value.authority, lineage: value.lineage.lineage }
    },
  }
}

test('普通 core 与 业务 保留故障验收且不加载恢复旧数据场景', () => {
  for (const fixture of ['core', 'business'])
    assert.deepEqual(realTestSelection(undefined, fixture), {
      selection: { testIgnore: ['**/restore-existing.spec.ts'] },
      reporter: undefined,
      worker: undefined,
    })
})

test('B0 原产品前端与当前 runner 分离并绑定内嵌构建和全部运行预检证据', (t) => {
  const value = restoreFixture(t, {
    backupSourceSha: 'a'.repeat(40),
    ...b0BuildSources,
    frontendBuildReceipt: legacyB0FrontendBuild,
  })
  const calls: { directory: string; sha: string; label: string | undefined }[] = []
  const checkout = (directory: string, sha: string, label?: string) => {
    calls.push({ directory, sha, label })
    return path.resolve(directory)
  }
  const result = realTestSelection(
    value.restore,
    'core',
    value.runtime.endpoints.frontend,
    value.tool,
    root,
    checkout,
    (input) => {
      const result = value.datasetAuthority(input)
      rmSync(result.authority.source_generation.path)
      rmSync(result.authority.dataset_lineage.path)
      return result
    },
  )
  assert.deepEqual(result.selection, { testMatch: restoreSpecs })
  assert.deepEqual(restoreSpecs, [
    '**/full-stack.spec.ts',
    '**/product-tenant.spec.ts',
    '**/post-export.spec.ts',
    '**/session.spec.ts',
    '**/notice.spec.ts',
    '**/schedule.spec.ts',
    '**/restore-existing.spec.ts',
  ])
  assert.deepEqual(calls, [
    {
      directory: value.restore.coordinatorDir,
      sha: value.restore.coordinatorSha,
      label: '恢复证明协调后端',
    },
    {
      directory: value.restore.verifierDir,
      sha: value.restore.verifierSha,
      label: '恢复证明核验源码',
    },
    {
      directory: value.paths.frontendRoot,
      sha: b0BuildSources.frontendSha,
      label: '恢复产品前端源码',
    },
    { directory: root, sha: 'f'.repeat(40), label: '恢复测试 runner 源码' },
  ])
  assert.deepEqual(result.reporter, {
    binding: { path: value.paths.bindings, sha256: sha256(value.bindingsBytes) },
    target: { path: value.restore.targetPlan, sha256: sha256(value.lineage.bytes) },
    runtime: { path: value.restore.runtimeReceipt, sha256: sha256(value.runtimeBytes) },
    sourceGeneration: value.lineage.sourceGeneration,
    datasetLineage: value.lineage.datasetLineage,
    coordinatorRoot: value.restore.coordinatorDir,
    coordinatorSha: value.restore.coordinatorSha,
    verifierRoot: value.restore.verifierDir,
    verifierSha: value.restore.verifierSha,
    runnerRoot: root,
    runnerSha: value.restore.runnerSha,
    datasetAuthority: value.authority,
  })
  assert.deepEqual(result.worker, value.authority)
  assert.deepEqual(requiredScenarios, [
    'login',
    'session',
    'post',
    'notice',
    'tenant',
    'export',
    'message',
    'schedule',
    'restored-data',
  ])
})

test('数据预检命令异常穿过配置层时不携带本地路径、原异常或额外原因', (t) => {
  const value = restoreFixture(t)
  let calls = 0
  assert.throws(
    () =>
      realTestSelection(
        value.restore,
        'core',
        value.runtime.endpoints.frontend,
        value.tool,
        root,
        (directory) => directory,
        (input) =>
          verifyRestoreDatasetAuthority(input, {
            execute: () => {
              calls++
              throw Object.assign(new Error('PRIVATE'), { status: 3, stderr: 'PRIVATE' })
            },
          }),
      ),
    (error) =>
      error instanceof Error &&
      error.message === '后端恢复数据只读预检失败（退出码 3）' &&
      error.stack === `Error: ${error.message}` &&
      error.cause === undefined,
  )
  assert.equal(calls, 1)
})

test('恢复专用套件登记全部且仅一次业务证明场景', async () => {
  const observed = []
  for (const pattern of restoreSpecs) {
    const source = await readFile(
      path.join(root, 'tests', 'browser-real', pattern.slice(3)),
      'utf8',
    )
    assert.ok(source.includes("import { test } from './fixture'"))
    const markers = [
      ...source.matchAll(/type:\s*'restore-scenario',\s*description:\s*'([^']+)'/gu),
    ].map((match) => match[1])
    assert.deepEqual(markers, restoreSpecScenarios[pattern.slice(3)])
    observed.push(...markers)
  }
  assert.deepEqual([...observed].sort(), [...requiredScenarios].sort())
})

test('恢复输入、fixture 与场景来源在配置副作用前失败关闭', (t) => {
  const value = restoreFixture(t)
  const select = (
    restore: RestoreBrowserEnvironment & { unknown?: boolean; python?: string },
    fixture = 'core',
    source = root,
  ) =>
    realTestSelection(
      restore,
      fixture,
      value.runtime.endpoints.frontend,
      value.tool,
      source,
      (directory) => path.resolve(directory),
      value.datasetAuthority,
    )
  assert.throws(() => select(value.restore, 'business'), /core/u)
  assert.throws(() => select({ ...value.restore, unknown: true }), /字段/u)
  assert.throws(
    () =>
      select({ ...value.restore, python: path.join(value.restore.coordinatorDir, 'python.exe') }),
    /字段/u,
  )
  assert.throws(() => select({ ...value.restore, bindings: 'bindings.json' }), /绝对路径/u)
  writeFileSync(value.restore.targetPlan, '{invalid')
  assert.throws(() => select(value.restore), /JSON/u)
  const forged = restoreFixture(t)
  assert.throws(
    () =>
      realTestSelection(
        forged.restore,
        'core',
        forged.runtime.endpoints.frontend,
        forged.tool,
        root,
        (directory) => path.resolve(directory),
        () => {
          throw new Error('后端拒绝伪造来源链')
        },
      ),
    /后端拒绝伪造来源链/u,
  )
  const another = restoreFixture(t)
  assert.throws(
    () =>
      realTestSelection(
        another.restore,
        'core',
        another.runtime.endpoints.frontend,
        another.tool,
        path.dirname(another.restore.bindings),
        (directory) => path.resolve(directory),
        another.datasetAuthority,
      ),
    /场景不存在/u,
  )
})

test('runner 核验失败会在报告目录和服务创建前传播', (t) => {
  const value = restoreFixture(t)
  for (const error of ['恢复测试 runner 源码必须是预期 SHA', '恢复测试 runner 源码必须干净']) {
    assert.throws(
      () =>
        realTestSelection(
          value.restore,
          'core',
          value.runtime.endpoints.frontend,
          value.tool,
          root,
          (directory, _sha, label) => {
            if (label === '恢复测试 runner 源码') throw new Error(error)
            return directory
          },
          value.datasetAuthority,
        ),
      new RegExp(error, 'u'),
    )
  }
})

test('真实 Playwright 调度在恢复准备出错时不会执行用例', (t) => {
  const local = path.join(root, '.local-tests/node-unit')
  createDirectory(local, { recursive: true })
  const output = mkdtempSync(path.join(local, 'restore-dispatch-'))
  t.after(() => rmSync(output, { recursive: true, force: true }))
  const cli = fileURLToPath(import.meta.resolve('@playwright/test/cli'))
  const config = path.resolve(import.meta.dirname, 'helpers/restore-dispatch.config.ts')
  const run = spawnSync(process.execPath, [cli, 'test', '--config', config, '--output', output], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
  })
  assert.ifError(run.error)
  assert.equal(run.status, 1, run.stdout + run.stderr)
  assert.match(run.stdout + run.stderr, /缺少恢复绑定收据预检结果/u)
  assert.equal(
    readdirSync(output, { recursive: true }).some(
      (file) => path.basename(file.toString()) === 'dispatched',
    ),
    false,
  )
})

test('真实浏览器配置先完成恢复选择，再创建报告目录', async () => {
  const source = await readFile(path.join(root, 'playwright.real.config.ts'), 'utf8')
  const selection = source.indexOf('const restore = realTestSelection(')
  const report = source.indexOf('realBrowserArtifactDirectories(root, environment)')
  const directory = source.indexOf('mkdirSync(directory')
  assert.ok(selection >= 0 && selection < report && report < directory)
  assert.doesNotMatch(source, /process\.env\.(RYFRAME_|PLAYWRIGHT_CHANNEL)/u)
  assert.match(source, /if \(restore\.reporter\)[\s\S]+restore-reporter\.ts/u)
  assert.match(source, /environment\.restore \? bindWorkerTool\(environment\.workerTool\)/u)
  assert.match(source, /metadata: restore\.worker/u)
  assert.match(source, /actionTimeout: 15_000/u)
  assert.match(source, /navigationTimeout: 30_000/u)
})

test('restore worker 在首次登录前重验配置冻结的数据权威', async () => {
  const source = await readFile(
    path.join(root, 'tests/browser-real/restore-existing.spec.ts'),
    'utf8',
  )
  const expected = source.indexOf('info.config.metadata.restoreDatasetAuthority')
  const authority = source.indexOf('restoreDatasetEvidence(expectedAuthority)')
  const tool = source.indexOf('bindWorkerTool(workerTool)')
  const loginCall = source.indexOf('await login(')
  assert.ok(expected >= 0 && expected < authority && authority < tool && tool < loginCall)
  for (const name of [
    'RYFRAME_RESTORE_TARGET_PLAN',
    'RYFRAME_RESTORE_RUNTIME_RECEIPT',
    'RYFRAME_RESTORE_BINDINGS',
  ])
    assert.doesNotMatch(source, new RegExp(name, 'u'))
})

test('恢复选择在调用数据核验前拒绝错绑的工具来源根', (t) => {
  const value = restoreFixture(t)
  const tool = { ...value.tool, root: value.restore.coordinatorDir }
  assert.throws(
    () =>
      realTestSelection(
        value.restore,
        'core',
        value.runtime.endpoints.frontend,
        tool,
        root,
        (directory) => path.resolve(directory),
        () => assert.fail('错根时不得核验数据'),
      ),
    /Worker 工具来源根不同/u,
  )
})

// 仅替换真实配置和自动夹具的外部端口，不启动浏览器或创建报告目录。
let restoring = false
const events: string[] = []
const base = { extend: (fixtures: unknown) => fixtures }
const selection = (restore: unknown) => ({ selection: {}, worker: restore })
export { base as test, selection as realTestSelection }
export const defineConfig = (config: unknown) => config
export const mkdirSync = () => undefined
let disconnected = false
export function bindRestoreWorkerTool() {
  if (disconnected) throw new Error('本轮来源失联')
  events.push('window')
  return {}
}
export const restoreLocations = () => events.push('private')
export const loadRealBrowserEnvironment = () => ({
  restore: restoring ? {} : undefined,
  fixture: 'core',
  scopeId: 'retry-check',
  runId: 'retry-check',
  serverMode: 'dev',
  baseURL: 'http://127.0.0.1:5199',
})
export function guardNetwork() {
  events.push('network')
  return () => events.push('verify')
}
export const registerClientAddress = () => events.push('client')

type AddressFixture = (
  input: { context: { setExtraHTTPHeaders: () => void }; baseURL: string },
  use: () => void,
  info: {
    config: { metadata: object }
    project: { retries: number; repeatEach: number }
    repeatEachIndex: number
    retry: number
    testId: string
  },
) => Promise<void>

test('恢复模式关闭 CI 重试，重试或重复执行必须在业务副作用前拒绝', async (t) => {
  const config = new URL('../../playwright.real.config.ts', import.meta.url).href
  const fixture = new URL('../../tests/browser-real/fixture.ts?retry', import.meta.url).href
  const ports = new Set([
    '@playwright/test',
    'node:fs',
    './scripts/real-browser-environment.ts',
    './scripts/restore-scenarios.ts',
    './scripts/restore-window.ts',
    './scripts/restore-private-run.ts',
    '../../scripts/real-browser-environment.ts',
    '../../scripts/restore-window.ts',
    './network',
    './client-address',
  ])
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL
      if ((parent === fixture || parent?.startsWith(config + '?')) && ports.has(specifier))
        return { url: import.meta.url, shortCircuit: true }
      return nextResolve(specifier, context)
    },
  })
  const ci = process.env.CI
  t.after(() => {
    hooks.deregister()
    restoring = false
    if (ci === undefined) delete process.env.CI
    else process.env.CI = ci
  })
  process.env.CI = 'true'
  const normal = (await import(config + '?normal')).default
  assert.equal(normal.retries, 1)
  assert.equal(normal.globalSetup, undefined)
  restoring = true
  const restored = (await import(config + '?restore')).default
  assert.deepEqual(events, ['window', 'private'])
  assert.equal(restored.retries, 0)
  assert.equal(restored.globalSetup, './scripts/restore-global-setup.ts')
  const { test: fixtures } = (await import(fixture)) as {
    test: { clientAddress: [AddressFixture, { auto: boolean }] }
  }
  const [run, options] = fixtures.clientAddress
  assert.equal(options.auto, true)
  const attempt = (
    metadata: object,
    retries: number,
    retry: number,
    repeatEach = 1,
    repeatEachIndex = 0,
  ) => {
    events.length = 0
    const context = { setExtraHTTPHeaders: () => events.push('headers') }
    return run({ context, baseURL: restored.use.baseURL }, () => events.push('use'), {
      config: { metadata },
      project: { retries, repeatEach },
      repeatEachIndex,
      retry,
      testId: 'restore',
    })
  }
  await assert.rejects(attempt(restored.metadata, 1, 0), /禁止自动重试/u)
  assert.deepEqual(events, [])
  await assert.rejects(attempt(normal.metadata, 0, 1), /禁止自动重试/u)
  assert.deepEqual(events, [])
  await assert.rejects(attempt(normal.metadata, 0, 0, 2, 0), /禁止重复执行/u)
  assert.deepEqual(events, [])
  await attempt(restored.metadata, 0, 0)
  const expected = ['network', 'headers', 'client', 'use', 'verify']
  assert.deepEqual(events, process.platform === 'win32' ? ['window', ...expected] : expected)
  if (process.platform === 'win32') {
    disconnected = true
    await assert.rejects(attempt(restored.metadata, 0, 0), /来源失联/u)
    assert.deepEqual(events, [])
    disconnected = false
  }
  restoring = false
  await assert.rejects(attempt(restored.metadata, 0, 1), /禁止自动重试/u)
  assert.deepEqual(events, [])
  await assert.rejects(attempt(restored.metadata, 0, 0, 1, 1), /禁止重复执行/u)
  assert.deepEqual(events, [])
  await attempt(normal.metadata, 1, 1)
  assert.deepEqual(events, expected)
  await attempt(normal.metadata, 0, 0, 2, 1)
  assert.deepEqual(events, expected)
  delete process.env.CI
  assert.equal((await import(config + '?local')).default.retries, 0)
})
