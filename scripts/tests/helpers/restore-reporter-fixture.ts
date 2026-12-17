import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { TestContext } from 'node:test'
import { sha256 } from '../../build-source-inventory.ts'
import type { RestoreDatasetAuthorityRecord } from '../../restore-dataset-record.ts'
import { restoreRuns } from '../restore-proof-fixture.ts'
import RestoreReporter from '../../restore-reporter.ts'
import setup from '../../restore-global-setup.ts'
import { restoreLineageFixture } from '../restore-lineage-fixture.ts'

type RuntimeFixture = {
  paths: Record<'backendProductRoot' | 'backendExecutionRoot' | 'frontendRoot' | 'bindings', string>
  bindings: { record: { plan: { scope_id: string } } }
  bindingsBytes: Buffer
  runtime: { endpoints: { api: string; frontend: string } }
  runtimeBytes: Buffer
  targetPlan: Record<string, unknown>
}

type LineageFixture = ReturnType<typeof restoreLineageFixture>

const {
  restoreRuntimeFixture,
}: {
  restoreRuntimeFixture(input: {
    directory: string
    id: string
    backupId: string
    scopeId: string
    backupSourceSha: string
    dataVerifiedAt: string
  }): RuntimeFixture
} = await import(new URL('../build-receipt-fixture.ts', import.meta.url).href)

type DatasetAuthority = RestoreReporter['datasetAuthority']
type FixtureDatasetAuthority = (...args: Parameters<DatasetAuthority>) => {
  authority: RestoreDatasetAuthorityRecord
  lineage: Partial<ReturnType<DatasetAuthority>['lineage']>
}

export function reporterConfig(baseURL: string): Parameters<RestoreReporter['prepare']>[0] {
  // 准备阶段只访问每个项目的 use.baseURL。
  const projects = [{ use: { baseURL } }] as Parameters<RestoreReporter['prepare']>[0]['projects']
  return { projects }
}

export function fixture(
  t: TestContext,
  verify: (digest: string, input: Parameters<RestoreReporter['verify']>[0]) => string,
  expectedDigest?: string,
  checkout: RestoreReporter['checkout'] = (root) => root,
  authorityFactory?: (
    authority: RestoreDatasetAuthorityRecord,
    lineage: LineageFixture,
  ) => FixtureDatasetAuthority,
  beforeSetup?: (output: string, privateDirectory: string) => void,
) {
  const local = path.resolve('.local-tests/node-unit')
  mkdirSync(local, { recursive: true })
  mkdirSync(path.resolve('.local-tests/playwright-real'), { recursive: true })
  const directory = mkdtempSync(path.join(local, 'restore-reporter-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const verifierRoot = path.join(directory, 'verifier')
  mkdirSync(verifierRoot)
  const id = `proof-${randomUUID()}`
  const value = restoreRuntimeFixture({
    directory,
    id,
    backupId: 'backup',
    scopeId: 'restore-unit',
    backupSourceSha: 'c'.repeat(40),
    dataVerifiedAt: new Date(Date.now() - 1000).toISOString(),
  })
  for (const root of [
    value.paths.backendProductRoot,
    value.paths.backendExecutionRoot,
    value.paths.frontendRoot,
  ])
    mkdirSync(root, { recursive: true })
  const runtime = path.join(directory, 'runtime.json')
  const targetPlan = path.join(directory, 'target-plan.json')
  const lineage = restoreLineageFixture(directory, value.targetPlan)
  writeFileSync(value.paths.bindings, value.bindingsBytes)
  writeFileSync(runtime, value.runtimeBytes)
  writeFileSync(targetPlan, lineage.bytes)
  const environment = {
    bindings: value.paths.bindings,
    runtimeReceipt: runtime,
    targetPlan: targetPlan,
    coordinatorDir: directory,
    coordinatorSha: 'd'.repeat(40),
    verifierDir: verifierRoot,
    verifierSha: 'e'.repeat(40),
    runnerSha: 'f'.repeat(40),
    scopeId: 'restore-unit',
  }
  const privateDirectory = path.resolve('.local-tests/playwright-real', 'private-' + randomUUID())
  mkdirSync(privateDirectory, { mode: 0o700 })
  t.after(() => rmSync(privateDirectory, { recursive: true, force: true }))
  const output = path.resolve(`.local-tests/playwright-real/restore-${id}.json`)
  for (const suffix of ['', '-runtime', '-tests'])
    t.after(() =>
      rmSync(path.resolve(`.local-tests/playwright-real/restore-${id}${suffix}.json`), {
        force: true,
      }),
    )
  const digest = sha256(readFileSync(runtime))
  const authority: RestoreDatasetAuthorityRecord = {
    format_version: 1,
    kind: 'restore-dataset-authority',
    runtime: { path: runtime, bytes: value.runtimeBytes.byteLength, sha256: digest },
    target_plan: {
      path: targetPlan,
      bytes: lineage.bytes.byteLength,
      sha256: sha256(lineage.bytes),
    },
    source_generation: lineage.sourceGeneration,
    dataset_lineage: lineage.datasetLineage,
    target: {
      scope_id: value.bindings.record.plan.scope_id,
      api_url: new URL(value.runtime.endpoints.api).origin,
      frontend_url: value.runtime.endpoints.frontend,
    },
    execution_backend: value.paths.backendExecutionRoot,
  }
  const datasetAuthority =
    authorityFactory?.(authority, lineage) ??
    (() => {
      for (const item of [authority.source_generation, authority.dataset_lineage]) {
        const bytes = readFileSync(item.path)
        if (bytes.byteLength !== item.bytes || sha256(bytes) !== item.sha256)
          throw new Error('dataset authority changed')
      }
      return { authority, lineage: lineage.lineage }
    })
  const workerTool = { root: verifierRoot, binding: { path: path.join(verifierRoot, 'tool.json') } }
  const boundTools: ReturnType<RestoreReporter['bindTool']>[] = []
  const browserBinding = {
    scopeId: environment.scopeId,
    restore: environment,
    // 模拟 bindTool 仅核对对象身份和根，保留夹具中原有的最小 binding。
    workerTool: workerTool as Parameters<RestoreReporter['bindTool']>[0],
  }
  const reporter = new RestoreReporter({
    browserBinding,
    stageDirectory: () => privateDirectory,
    checkout,
    bindTool: (selected) => {
      assert.equal(selected, workerTool)
      const tool = {
        root: selected.root,
        executable: path.join(verifierRoot, 'registered-xtask'),
        verifyUnchanged() {},
      }
      boundTools.push(tool)
      return tool
    },
    verify: (input) => {
      assert.equal(Object.hasOwn(input, 'python'), false)
      assert.equal(input.tool, boundTools.at(-1))
      assert.equal(input.backend, directory)
      return verify(digest, input)
    },
    datasetAuthority: (input, options) => {
      assert.equal(input.tool, boundTools.at(-1))
      assert.equal(input.backendRoot, directory)
      // reporter 只使用 authority，测试继续使用原来的最小血缘文档。
      return datasetAuthority(input, options) as ReturnType<DatasetAuthority>
    },
    expectedRestore: {
      binding: {
        path: value.paths.bindings,
        sha256: expectedDigest ?? sha256(value.bindingsBytes),
      },
      target: { path: targetPlan, sha256: sha256(lineage.bytes) },
      runtime: { path: runtime, sha256: digest },
      sourceGeneration: lineage.sourceGeneration,
      datasetLineage: lineage.datasetLineage,
      coordinatorRoot: directory,
      coordinatorSha: 'd'.repeat(40),
      verifierRoot,
      verifierSha: 'e'.repeat(40),
      runnerRoot: process.cwd(),
      runnerSha: 'f'.repeat(40),
      datasetAuthority: authority,
    },
  })
  beforeSetup?.(output, privateDirectory)
  const config: Parameters<typeof setup>[0] = {
    ...reporterConfig(value.runtime.endpoints.frontend),
    reporter: [
      [
        './scripts/restore-reporter.ts',
        { expectedRestore: reporter.expectedRestore, browserBinding },
      ],
    ],
  }
  setup(config)
  for (const { title, scenarios } of restoreRuns()) {
    reporter.onTestEnd(
      {
        titlePath: () => ['', '', ...title],
        location: { file: path.resolve('tests/browser-real', title[0]), line: 1, column: 1 },
        annotations: scenarios.map((description) => ({ type: 'restore-scenario', description })),
      },
      { status: 'passed', retry: 0 },
    )
  }
  return {
    reporter,
    config,
    runtime,
    bindings: value.paths.bindings,
    targetPlan,
    output,
    privateDirectory,
    digest,
    boundTools,
    browserBinding,
    workerTool,
    lineage,
    authority,
  }
}
