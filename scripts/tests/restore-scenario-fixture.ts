import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { TestContext } from 'node:test'
import { sha256 } from '../build-source-inventory.ts'
import type { RestoreDatasetAuthorityRecord } from '../restore-dataset-record.ts'
import { restoreRuntimeFixture } from './build-receipt-fixture.ts'
import { restoreLineageFixture } from './restore-lineage-fixture.ts'

type RestoreFixtureOptions = NonNullable<Parameters<typeof restoreRuntimeFixture>[0]>

export function restoreScenarioFixture(t: TestContext, options: RestoreFixtureOptions = {}) {
  const local = path.resolve('.local-tests/node-unit')
  mkdirSync(local, { recursive: true })
  const directory = mkdtempSync(path.join(local, 'restore-selection-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const value = restoreRuntimeFixture({ directory, ...options })
  const coordinator = path.join(directory, 'coordinator')
  const verifier = path.join(directory, 'verifier')
  for (const item of [
    coordinator,
    verifier,
    value.paths.backendProductRoot,
    value.paths.backendExecutionRoot,
    value.paths.frontendRoot,
  ])
    mkdirSync(item, { recursive: true })
  const targetPlan = path.join(directory, 'target-plan.json')
  const runtimeReceipt = path.join(directory, 'runtime.json')
  const lineage = restoreLineageFixture(directory, value.targetPlan)
  writeFileSync(value.paths.bindings, value.bindingsBytes)
  writeFileSync(targetPlan, lineage.bytes)
  writeFileSync(runtimeReceipt, value.runtimeBytes)
  const authority: RestoreDatasetAuthorityRecord = {
    format_version: 1,
    kind: 'restore-dataset-authority',
    runtime: {
      path: runtimeReceipt,
      bytes: value.runtimeBytes.byteLength,
      sha256: sha256(value.runtimeBytes),
    },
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
  const tool = {
    root: verifier,
    executable: path.join(verifier, 'registered-xtask'),
    verifyUnchanged() {},
  }
  return {
    ...value,
    authority,
    lineage,
    tool,
    restore: {
      bindings: value.paths.bindings,
      targetPlan,
      runtimeReceipt,
      coordinatorDir: coordinator,
      coordinatorSha: 'd'.repeat(40),
      verifierDir: verifier,
      verifierSha: 'e'.repeat(40),
      runnerSha: 'f'.repeat(40),
    },
  }
}
