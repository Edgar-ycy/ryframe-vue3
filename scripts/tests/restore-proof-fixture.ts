import path from 'node:path'
import { sha256 } from '../build-source-inventory.ts'
import { buildRestoreEvidence, restoreSpecScenarios } from '../restore-proof.ts'
import { restoreRuntimeFixture } from './build-receipt-fixture.ts'

export function restoreRuns() {
  return Object.entries(restoreSpecScenarios).map(([file, scenarios]) => ({
    title: [file, ' 正式恢复 '],
    status: 'passed',
    retry: 0,
    scenarios: [...scenarios],
  }))
}

export function fixture(options: Parameters<typeof restoreRuntimeFixture>[0] = {}) {
  const value = restoreRuntimeFixture({
    id: 'drill-v3',
    backupId: 'set-v3',
    scopeId: 'isolated-v3',
    backupSourceSha: 'c'.repeat(40),
    dataVerifiedAt: new Date(1000).toISOString(),
    ...options,
  })
  return {
    ...value,
    frontendEndpoint: value.runtime.endpoints.frontend,
    verifiedRuntimeDigest: sha256(value.runtimeBytes),
    runtimeEvidencePath: path.resolve(value.paths.runtimeDir, 'published-runtime.json'),
    targetPlanPath: path.resolve(value.paths.runtimeDir, 'target-plan.json'),
    sourceGeneration: {
      path: path.resolve(value.paths.runtimeDir, 'source-stop.json'),
      bytes: 11,
      sha256: '7'.repeat(64),
    },
    datasetLineage: {
      path: path.resolve(value.paths.runtimeDir, 'dataset-lineage.json'),
      bytes: 13,
      sha256: '8'.repeat(64),
    },
    runnerRoot: path.resolve(value.paths.runtimeDir, 'runner'),
    runnerSha: 'f'.repeat(40),
    coordinatorRoot: path.resolve(value.paths.runtimeDir, 'coordinator'),
    coordinatorSha: 'd'.repeat(40),
    verifierRoot: path.resolve(value.paths.runtimeDir, 'verifier'),
    verifierSha: 'e'.repeat(40),
    started: 2000,
    completed: 3000,
    runs: restoreRuns(),
    status: 'passed',
  }
}

export function buildRestoreProof(value: ProofFixture) {
  return buildRestoreEvidence(value).proof
}

export type ProofFixture = ReturnType<typeof fixture>
