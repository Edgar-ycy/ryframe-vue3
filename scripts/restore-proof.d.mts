import type { Buffer } from 'node:buffer'
import type { RestoreFileDescriptor } from './restore-dataset-record.ts'

export function restoreProofBindings(bytes: Uint8Array): {
  bindings: Record<string, unknown>
  record: Record<string, unknown> & { plan: { id: string; scope_id: string } }
  manifest: Record<string, unknown>
}

export function buildRestoreEvidence(input: {
  bindingsBytes: Uint8Array
  runtimeBytes: Uint8Array
  targetPlanBytes: Uint8Array
  verifiedRuntimeDigest: string
  frontendEndpoint: string
  runtimeEvidencePath: string
  targetPlanPath: string
  sourceGeneration: Readonly<RestoreFileDescriptor>
  datasetLineage: Readonly<RestoreFileDescriptor>
  runnerRoot: string
  runnerSha: string
  coordinatorRoot: string
  coordinatorSha: string
  verifierRoot: string
  verifierSha: string
  started: number
  completed: number
  runs: readonly {
    title: readonly string[]
    status: string
    retry: number
    scenarios: readonly (string | undefined)[]
  }[]
  status: string
}): Readonly<{
  proof: Readonly<Record<string, unknown>>
  testsBytes: Buffer
  testsReceipt: Record<string, unknown>
}>
