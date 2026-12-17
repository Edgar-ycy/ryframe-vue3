import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { registerHooks } from 'node:module'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { sha256 } from '../build-source-inventory.ts'
import { buildRestoreEvidence } from '../restore-proof.ts'
import { proofPaths } from '../restore-reporter-publication.ts'
import { captureRestoreProof, stageRestoreProof } from '../restore-staged-proof.ts'
import { evidenceDirectory } from '../restore-verification.ts'
import { fakeBrowserChild } from './browser-tool-configuration-fixture.ts'
import { fixture } from './restore-proof-fixture.ts'

function sample(t: TestContext) {
  const root = path.resolve('.local-tests/playwright-real')
  const directory = path.join(root, 'private-' + randomUUID())
  mkdirSync(root, { recursive: true })
  mkdirSync(directory, { mode: 0o700 })
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const id = 'proof-' + randomUUID()
  const outputs = proofPaths(id)
  for (const file of Object.values(outputs)) {
    assert.equal(existsSync(file), false)
    t.after(() => rmSync(file, { force: true }))
  }
  const value = fixture({ id, directory })
  const restore = {
    bindings: value.paths.bindings,
    runtimeReceipt: path.join(directory, 'runtime.json'),
    targetPlan: path.join(directory, 'target.json'),
    runnerSha: value.runnerSha,
    coordinatorDir: directory,
    coordinatorSha: value.coordinatorSha,
    verifierDir: directory,
    verifierSha: value.verifierSha,
  }
  writeFileSync(restore.bindings, value.bindingsBytes)
  writeFileSync(restore.runtimeReceipt, value.runtimeBytes)
  writeFileSync(restore.targetPlan, value.targetPlanBytes)
  const evidence = buildRestoreEvidence({
    ...value,
    runnerRoot: evidenceDirectory(process.cwd(), 'runner'),
    coordinatorRoot: evidenceDirectory(directory, 'coordinator'),
    verifierRoot: evidenceDirectory(directory, 'verifier'),
    runtimeEvidencePath: outputs.runtime,
    targetPlanPath: restore.targetPlan,
  })
  const pending = {
    runtime: path.join(directory, 'pending-runtime.json'),
    tests: path.join(directory, 'pending-tests.json'),
    proof: path.join(directory, 'pending-proof.json'),
  }
  const stage = () =>
    stageRestoreProof(directory, id, evidence.proof, value.runtimeBytes, evidence.testsBytes)
  const capture = () => captureRestoreProof(directory, id, restore)
  const unpublished = () => {
    for (const file of Object.values(outputs)) assert.equal(existsSync(file), false)
  }
  return { directory, id, restore, outputs, pending, stage, capture, unpublished }
}

function redacted(error: unknown) {
  assert.ok(error instanceof Error)
  assert.doesNotMatch(String(error.stack) + JSON.stringify(error), /PRIVATE|pending-|private-/u)
  assert.equal(error.cause, undefined)
  return true
}

test('恢复证明只在父控制器终检后发布，三件逐字节一致且不可重放', (t) => {
  const item = sample(t)
  item.stage()
  item.unpublished()
  const publish = item.capture()
  item.unpublished()
  assert.throws(item.stage, redacted)
  assert.throws(item.capture, redacted)
  publish()
  for (const name of ['runtime', 'tests', 'proof'] as const) {
    assert.deepEqual(readFileSync(item.outputs[name]), readFileSync(item.pending[name]))
  }
  assert.throws(publish, redacted)
})

test('控制器失败或路径冲突不发布，已有的正式文件和私有暂存件均保留', (t) => {
  const failed = sample(t)
  failed.stage()
  failed.capture()
  failed.unpublished()
  const blocked = sample(t)
  writeFileSync(blocked.pending.proof, 'PRIVATE')
  assert.throws(blocked.stage, redacted)
  assert.equal(readFileSync(blocked.pending.proof, 'utf8'), 'PRIVATE')
  assert.equal(existsSync(blocked.pending.runtime), false)
  const item = sample(t)
  item.stage()
  const publish = item.capture()
  writeFileSync(item.outputs.tests, 'PRIVATE')
  assert.throws(publish, redacted)
  assert.equal(readFileSync(item.outputs.tests, 'utf8'), 'PRIVATE')
  assert.equal(existsSync(item.outputs.proof), false)
  assert.equal(existsSync(item.outputs.runtime), false)
  assert.ok(existsSync(item.pending.proof))
})

test('受管收据或三件变动、同内容替换与硬链接均拒绝，失败闭包不可复用', (t) => {
  for (const name of ['runtime', 'proof', 'tests'] as const) {
    const item = sample(t)
    item.stage()
    const publish = item.capture()
    const file = item.pending[name]
    const previous = file + '.original'
    renameSync(file, previous)
    copyFileSync(previous, file)
    assert.throws(publish, redacted)
    assert.throws(publish, redacted)
    item.unpublished()
    const linked = sample(t)
    linked.stage()
    linkSync(linked.pending[name], linked.pending[name] + '.linked')
    assert.throws(linked.capture, redacted)
    linked.unpublished()
  }
  for (const name of ['bindings', 'runtimeReceipt', 'targetPlan'] as const) {
    const item = sample(t)
    item.stage()
    const publish = item.capture()
    writeFileSync(item.restore[name], 'PRIVATE')
    assert.throws(publish, redacted)
    item.unpublished()
  }
})

test('伪造正式路径并同步更新摘要、修改精确来源或演练 ID 都不能通过原配置重建', (t) => {
  const item = sample(t)
  item.stage()
  const tests = JSON.parse(readFileSync(item.pending.tests, 'utf8')) as {
    runtime: { path: string }
  }
  tests.runtime.path = item.pending.runtime
  const bytes = Buffer.from(JSON.stringify(tests, null, 2) + '\n')
  const proof = JSON.parse(readFileSync(item.pending.proof, 'utf8')) as {
    tests_receipt_sha256: string
  }
  proof.tests_receipt_sha256 = sha256(bytes)
  writeFileSync(item.pending.tests, bytes)
  writeFileSync(item.pending.proof, JSON.stringify(proof, null, 2) + '\n')
  assert.throws(item.capture, redacted)
  item.unpublished()
  const other = sample(t)
  other.stage()
  assert.throws(() => captureRestoreProof(other.directory, item.id, other.restore), redacted)
  other.unpublished()
  const wrong = sample(t)
  wrong.stage()
  wrong.restore.runnerSha = '0'.repeat(40)
  assert.throws(wrong.capture, redacted)
  wrong.unpublished()
})

// 只替换进程、窗口和外部配置端口，保留控制器的私有运行、接收与发布路径。
export { runPrivateBrowser } from '../restore-private-run.ts'
let current: ReturnType<typeof sample>
let failure = ''
let checks = 0
const events: string[] = []

function checkpoint(name: string) {
  events.push(name)
  current.unpublished()
  if (failure === name) throw new Error(name)
}

export function createBrowserControl() {
  return () => checkpoint('control')
}
export const readBrowserControl = () => ({ attempt: path.basename(current.directory).slice(8) })
export const loadRealBrowserEnvironment = () => ({
  restore: current.restore,
  runtimeDir: current.directory,
  serverMode: 'preview',
})
export const loadRealBrowserInput = () => assert.fail('不使用生成页面验收')
export const validateRealBrowserEnvironment = loadRealBrowserInput
export const requireUnusedRealBrowserArtifacts = () => current.unpublished()
export const bindWorkerTool = () => ({ executable: 'xtask', root: 'mock' })
export const boundSourceToken = () => 'a'.repeat(64)
export const windowTool = bindWorkerTool
export const restoreLocations = () => ({
  directory: current.directory,
  verify: () => checkpoint(++checks === 1 ? 'start' : 'permission'),
})

export async function withWindowFile(
  _root: string,
  _directory: string,
  _session: unknown,
  run: () => Promise<void>,
) {
  try {
    await run()
  } finally {
    checkpoint('handoff')
  }
}

export async function withRestoreWindow<T>(
  _tool: unknown,
  _attempt: string,
  _token: string,
  run: (session: object) => Promise<T>,
  _secret: string,
  restore: unknown,
) {
  assert.deepEqual(restore, {
    backend: current.restore.coordinatorDir,
    runtime: current.restore.runtimeReceipt,
    target: current.restore.targetPlan,
    directory: current.directory,
  })
  try {
    return await run({})
  } finally {
    checkpoint('window')
  }
}

test('父控制器要求子进程和每个收口步骤均成功，异常时保留暂存件且零发布', async (t) => {
  const entry = new URL('../run-browser.ts?controlled-publication', import.meta.url).href
  const ports = new Set([
    './worker-tool.ts',
    './restore-window.ts',
    './restore-window-owner.ts',
    './restore-private-run.ts',
    './browser-control.ts',
    './real-browser-artifacts.ts',
    './real-browser-environment.ts',
  ])
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === entry && ports.has(specifier))
        return { url: import.meta.url, shortCircuit: true }
      return nextResolve(specifier, context)
    },
  })
  t.after(() => hooks.deregister())
  const { runBrowser } = (await import(entry)) as typeof import('../run-browser.ts')
  const windows = process.platform === 'win32'
  const stages = windows ? ['handoff', 'permission', 'window'] : ['permission']
  for (const point of ['child', 'missing', ...stages, 'control', '']) {
    current = sample(t)
    failure = point
    checks = 0
    events.length = 0
    const result = runBrowser({ real: true }, process.cwd(), (_command, _argv, options) => {
      assert.equal(options.env?.TEMP, current.directory)
      events.push('child')
      if (point !== 'missing') current.stage()
      return fakeBrowserChild(point === 'child' ? 9 : 0)
    })
    if (point) {
      await assert.rejects(result)
      current.unpublished()
    } else {
      await result
      for (const name of ['runtime', 'tests', 'proof'] as const)
        assert.deepEqual(readFileSync(current.outputs[name]), readFileSync(current.pending[name]))
    }
    assert.deepEqual(events, ['start', 'child', ...stages, 'control'])
    assert.equal(existsSync(current.pending.proof), point !== 'missing')
  }
})
