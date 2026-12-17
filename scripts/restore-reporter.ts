import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type {
  FullConfig,
  FullResult,
  Reporter,
  TestCase,
  TestResult,
} from '@playwright/test/reporter'
import { restoreProofBindings } from './restore-proof-bindings.ts'
import { buildRestoreEvidence } from './restore-proof.ts'
import { sha256 } from './build-source-inventory.ts'
import type { RestoreDatasetAuthorityRecord } from './restore-dataset-record.ts'
import { verifyRestoreDatasetAuthority } from './restore-dataset.ts'
import { restoreRuntimeBinding } from './restore-runtime-receipt.ts'
import {
  evidenceDirectory,
  evidenceFile,
  restoreDiagnostic,
  verifiedCheckout,
  verifyRuntime,
} from './restore-verification.ts'
import { bindRestoreWorkerTool as bindWorkerTool } from './restore-window.ts'
import type { RealBrowserEnvironment } from './real-browser-environment.ts'
import type { realTestSelection, RestoreEvidenceDescriptor } from './restore-scenarios.ts'
import { proofPaths, requireUnusedProofPaths } from './restore-reporter-publication.ts'
import { stageRestoreProof } from './restore-staged-proof.ts'
import { readBrowserControl } from './browser-control.ts'

function privateDirectory() {
  const control = readBrowserControl(process.cwd())
  if (!control?.real || control.owner === process.pid || typeof control.attempt !== 'string')
    throw new Error('恢复证明未绑定原浏览器控制器')
  const directory = path.resolve('.local-tests/playwright-real', 'private-' + control.attempt)
  if ([process.env.TEMP, process.env.TMP, process.env.TMPDIR].some((item) => item !== directory))
    throw new Error('恢复证明未绑定本轮私有目录')
  return directory
}

type RestoreReporterOptions = {
  verify?: typeof verifyRuntime
  checkout?: typeof verifiedCheckout
  datasetAuthority?: typeof verifyRestoreDatasetAuthority
  bindTool?: typeof bindWorkerTool
  stageDirectory?: typeof privateDirectory
  expectedRestore?: ReturnType<typeof realTestSelection>['reporter']
  browserBinding?: Pick<RealBrowserEnvironment, 'scopeId' | 'workerTool' | 'restore'>
}

function samePath(left: string, right: string) {
  const normalize = (value: string) => {
    const resolved = path.normalize(path.resolve(value))
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  return normalize(left) === normalize(right)
}

function boundEvidence(
  configured: string,
  expected: RestoreEvidenceDescriptor | undefined,
  label: string,
) {
  if (
    !expected ||
    typeof expected !== 'object' ||
    Object.keys(expected).sort().join('\0') !== 'path\0sha256'
  )
    throw new Error(`恢复证明 reporter 缺少${label}预检结果`)
  const evidence = evidenceFile(configured, label)
  if (!samePath(evidence.path, expected.path) || sha256(evidence.bytes) !== expected.sha256)
    throw new Error(`${label}与配置预检结果不一致`)
  return evidence
}

// Playwright 会复制 reporter 的外层选项，嵌套对象保留本次配置的身份。
const pending = new WeakMap<object, RestoreReporter | null>()

export function takeRestoreReporter(options: unknown) {
  if (!options || typeof options !== 'object' || !('expectedRestore' in options)) return
  const expected = options.expectedRestore
  if (!expected || typeof expected !== 'object') throw new Error('恢复证明 reporter 预检绑定无效')
  const reporter = pending.get(expected)
  pending.set(expected, null)
  if (
    !reporter ||
    reporter.expectedRestore !== expected ||
    !reporter.browserBinding ||
    !('browserBinding' in options) ||
    reporter.browserBinding !== options.browserBinding
  )
    throw new Error('恢复证明 reporter 重复、已失效或配置身份不一致')
  return reporter
}

export default class RestoreReporter implements Pick<Reporter, 'onTestEnd'> {
  private prepared = false
  private directory = ''
  private readonly stageDirectory: typeof privateDirectory
  runs: Parameters<typeof buildRestoreEvidence>[0]['runs'][number][] = []
  declare verify: typeof verifyRuntime
  declare checkout: typeof verifiedCheckout
  declare datasetAuthority: typeof verifyRestoreDatasetAuthority
  declare bindTool: typeof bindWorkerTool
  declare expectedRestore: RestoreReporterOptions['expectedRestore']
  declare browserBinding: RestoreReporterOptions['browserBinding']
  declare started: number
  declare bindings?: ReturnType<typeof restoreProofBindings>['bindings']
  declare bindingsBytes: Buffer
  declare bindingDigest: string
  declare targetPlanBytes: Buffer
  declare targetPlanDigest: string
  declare sourceGeneration: RestoreDatasetAuthorityRecord['source_generation']
  declare datasetLineage: RestoreDatasetAuthorityRecord['dataset_lineage']
  declare datasetAuthorityRecord: Readonly<RestoreDatasetAuthorityRecord>
  declare datasetInputs: Omit<Parameters<typeof verifyRestoreDatasetAuthority>[0], 'tool'>
  declare verification: Omit<Parameters<typeof verifyRuntime>[0], 'tool'>
  declare runnerRoot: string
  declare runnerSha: string
  declare coordinatorRoot: string
  declare coordinatorSha: string
  declare verifierRoot: string
  declare verifierSha: string
  declare restoreId: string
  declare runtimeDigest?: string

  constructor({
    verify = verifyRuntime,
    checkout = verifiedCheckout,
    datasetAuthority = verifyRestoreDatasetAuthority,
    bindTool = bindWorkerTool,
    stageDirectory = privateDirectory,
    expectedRestore,
    browserBinding,
  }: RestoreReporterOptions = {}) {
    this.verify = verify
    this.checkout = checkout
    this.datasetAuthority = datasetAuthority
    this.bindTool = bindTool
    this.stageDirectory = stageDirectory
    this.expectedRestore = expectedRestore
    this.browserBinding = browserBinding
    if (expectedRestore) pending.set(expectedRestore, pending.has(expectedRestore) ? null : this)
  }

  prepare(config: Pick<FullConfig, 'projects'>) {
    this.prepared = false
    this.started = Date.now()
    const expected = this.expectedRestore
    const browser = this.browserBinding
    if (!browser?.restore) throw new Error('恢复证明 reporter 缺少浏览器文件配置绑定')
    if (!expected) throw new Error('恢复证明 reporter 未绑定配置预检结果')
    const binding = boundEvidence(browser.restore.bindings, expected.binding, '恢复绑定收据')
    const target = boundEvidence(browser.restore.targetPlan, expected.target, '恢复目标计划')
    const runtime = boundEvidence(browser.restore.runtimeReceipt, expected.runtime, '恢复运行收据')
    const { bindings, record, manifest } = restoreProofBindings(binding.bytes)
    requireUnusedProofPaths(proofPaths(record.plan.id))
    this.directory = this.stageDirectory()
    const scope = browser.scopeId
    if (!scope || scope !== record.plan.scope_id)
      throw new Error('恢复验收 scope 或后端源码目录未显式绑定')
    const configuredCoordinatorSha = browser.restore.coordinatorSha
    const coordinatorRoot = this.checkout(
      browser.restore.coordinatorDir,
      configuredCoordinatorSha,
      '恢复证明协调后端',
    )
    if (
      configuredCoordinatorSha !== expected.coordinatorSha ||
      coordinatorRoot !== expected.coordinatorRoot
    )
      throw new Error('恢复证明协调后端与配置预检结果不一致')
    const configuredVerifierSha = browser.restore.verifierSha
    const verifierRoot = this.checkout(
      browser.restore.verifierDir,
      configuredVerifierSha,
      '恢复证明核验源码',
    )
    if (configuredVerifierSha !== expected.verifierSha || verifierRoot !== expected.verifierRoot)
      throw new Error('恢复证明核验源码与配置预检结果不一致')
    const urls = new Set(config.projects.map((project) => project.use.baseURL))
    const [baseURL] = urls
    if (urls.size !== 1 || typeof baseURL !== 'string' || !baseURL)
      throw new Error('恢复验收必须绑定运行产物收据与唯一浏览器地址')
    const runtimeBinding = restoreRuntimeBinding({
      record,
      manifest,
      targetPlanBytes: target.bytes,
      frontendEndpoint: baseURL,
    })
    const frontendRoot = this.checkout(
      runtimeBinding.roots.frontend,
      runtimeBinding.authority.frontend_sha,
      '恢复产品前端源码',
    )
    const configuredRunnerSha = browser.restore.runnerSha
    const runnerRoot = this.checkout(process.cwd(), configuredRunnerSha, '恢复测试 runner 源码')
    if (configuredRunnerSha !== expected.runnerSha || runnerRoot !== expected.runnerRoot)
      throw new Error('恢复测试 runner 与配置预检结果不一致')
    const tool = this.bindTool(browser.workerTool)
    if (evidenceDirectory(tool.root, '恢复核验工具来源') !== verifierRoot)
      throw new Error('恢复核验源码目录与 Worker 工具来源根不同')
    const datasetInputs = {
      bindingsBytes: binding.bytes,
      runtimeReceipt: runtime.path,
      targetPlan: target.path,
      backendRoot: coordinatorRoot,
      frontendEndpoint: baseURL,
    }
    const dataset = this.datasetAuthority(
      { ...datasetInputs, tool },
      { expected: expected.datasetAuthority },
    )
    if (
      !isDeepStrictEqual(dataset.authority.source_generation, expected.sourceGeneration) ||
      !isDeepStrictEqual(dataset.authority.dataset_lineage, expected.datasetLineage)
    )
      throw new Error('恢复数据血缘与配置预检结果不一致')
    this.bindings = bindings
    this.bindingsBytes = binding.bytes
    this.bindingDigest = sha256(binding.bytes)
    this.targetPlanBytes = target.bytes
    this.targetPlanDigest = sha256(target.bytes)
    this.sourceGeneration = dataset.authority.source_generation
    this.datasetLineage = dataset.authority.dataset_lineage
    this.datasetAuthorityRecord = dataset.authority
    this.datasetInputs = datasetInputs
    this.verification = {
      receipt: runtime.path,
      bindings: binding.path,
      targetPlan: target.path,
      backend: coordinatorRoot,
      frontend: frontendRoot,
      baseURL,
    }
    this.runnerRoot = runnerRoot
    this.runnerSha = configuredRunnerSha
    this.coordinatorRoot = coordinatorRoot
    this.coordinatorSha = configuredCoordinatorSha
    this.verifierRoot = verifierRoot
    this.verifierSha = configuredVerifierSha
    this.restoreId = record.plan.id
    this.runtimeDigest = this.verify({ ...this.verification, tool })
    if (this.runtimeDigest !== sha256(runtime.bytes))
      throw new Error('运行产物核验摘要与实际收据不一致')
    this.prepared = true
  }

  onTestEnd(
    test: Pick<TestCase, 'titlePath' | 'annotations' | 'location'>,
    result: Pick<TestResult, 'status' | 'retry'>,
  ) {
    if (!this.prepared) return
    // Playwright 的前两项是根套件与项目，默认配置下两者均为空。保留业务标题原文。
    const [suite, project, ...title] = test.titlePath()
    const root = path.join(this.runnerRoot, 'tests', 'browser-real')
    const file = test.location.file
    const matches =
      suite === '' &&
      project === '' &&
      path.isAbsolute(file) &&
      path.relative(root, file) === title[0]
    // 回调异常可能被 Playwright 捕获。将不匹配记为无效结果，在终检时一并拒绝。
    this.runs.push({
      title: matches ? title : [],
      status: result.status,
      retry: result.retry,
      scenarios: test.annotations
        .filter((item) => item.type === 'restore-scenario')
        .map((item) => item.description),
    })
  }

  onEnd(result: Pick<FullResult, 'status'>): { status: 'failed' } | undefined {
    if (!this.prepared) return { status: 'failed' }
    this.prepared = false
    let stage = '源码和工具来源终检'
    try {
      this.checkout(this.runnerRoot, this.runnerSha, '恢复测试 runner 源码')
      this.checkout(this.coordinatorRoot, this.coordinatorSha, '恢复证明协调后端')
      this.checkout(this.verifierRoot, this.verifierSha, '恢复证明核验源码')
      const tool = this.bindTool(this.browserBinding!.workerTool)
      if (evidenceDirectory(tool.root, '恢复核验工具来源') !== this.verifierRoot)
        throw new Error('恢复核验源码目录与 Worker 工具来源根不同')
      stage = '运行产物终检'
      const digest = this.verify({ ...this.verification, tool })
      stage = '收据和数据权威终检'
      const runtime = evidenceFile(this.verification.receipt, '运行产物收据')
      const binding = evidenceFile(this.verification.bindings, '恢复绑定收据')
      const target = evidenceFile(this.verification.targetPlan, '恢复目标计划')
      const dataset = this.datasetAuthority(
        { ...this.datasetInputs, tool },
        {
          expected: this.datasetAuthorityRecord,
        },
      )
      if (
        digest !== this.runtimeDigest ||
        sha256(runtime.bytes) !== digest ||
        sha256(binding.bytes) !== this.bindingDigest ||
        !binding.bytes.equals(this.bindingsBytes) ||
        sha256(target.bytes) !== this.targetPlanDigest ||
        !target.bytes.equals(this.targetPlanBytes) ||
        !isDeepStrictEqual(dataset.authority.source_generation, this.sourceGeneration) ||
        !isDeepStrictEqual(dataset.authority.dataset_lineage, this.datasetLineage)
      )
        throw new Error('恢复测试期间源码、运行进程、构建或演练收据发生变化')
      stage = '证明生成'
      const outputs = proofPaths(this.restoreId)
      const evidence = buildRestoreEvidence({
        bindingsBytes: binding.bytes,
        runtimeBytes: runtime.bytes,
        targetPlanBytes: target.bytes,
        verifiedRuntimeDigest: digest,
        frontendEndpoint: this.verification.baseURL,
        runtimeEvidencePath: outputs.runtime,
        targetPlanPath: target.path,
        sourceGeneration: dataset.authority.source_generation,
        datasetLineage: dataset.authority.dataset_lineage,
        runnerRoot: this.runnerRoot,
        runnerSha: this.runnerSha,
        coordinatorRoot: this.coordinatorRoot,
        coordinatorSha: this.coordinatorSha,
        verifierRoot: this.verifierRoot,
        verifierSha: this.verifierSha,
        started: this.started,
        completed: Date.now(),
        runs: this.runs,
        status: result.status,
      })
      stage = '证明暂存'
      if (this.stageDirectory() !== this.directory) throw new Error('恢复证明私有目录发生变化')
      stageRestoreProof(
        this.directory,
        this.restoreId,
        evidence.proof,
        runtime.bytes,
        evidence.testsBytes,
      )
    } catch (error) {
      console.error(restoreDiagnostic(error) ?? `恢复${stage}失败`)
      return { status: 'failed' }
    }
  }
}
