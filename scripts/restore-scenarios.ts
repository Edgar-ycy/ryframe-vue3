import path from 'node:path'
import { sha256 } from './build-source-inventory.ts'
import type { RestoreDatasetAuthorityRecord } from './restore-dataset-record.ts'
import { verifyRestoreDatasetAuthority } from './restore-dataset.ts'
import { restoreProofBindings } from './restore-proof-bindings.ts'
import { inspectRestoreRuntimeReceipt, restoreRuntimeBinding } from './restore-runtime-receipt.ts'
import {
  evidenceDirectory,
  evidenceFile,
  restoreDiagnostic,
  verifiedCheckout,
} from './restore-verification.ts'
import type { BoundWorkerTool } from './worker-tool.ts'

export interface RestoreBrowserEnvironment {
  bindings: string
  coordinatorDir: string
  coordinatorSha: string
  verifierDir: string
  runnerSha: string
  runtimeReceipt: string
  targetPlan: string
  verifierSha: string
}

export interface RestoreEvidenceDescriptor {
  path: string
  sha256: string
}

export interface RestoreLineageDescriptor extends RestoreEvidenceDescriptor {
  bytes: number
}

interface RestoreSelection {
  selection: { testIgnore: string[] } | { testMatch: string[] }
  reporter:
    | {
        binding: RestoreEvidenceDescriptor
        datasetLineage: RestoreLineageDescriptor
        runnerRoot: string
        runnerSha: string
        runtime: RestoreEvidenceDescriptor
        sourceGeneration: RestoreLineageDescriptor
        target: RestoreEvidenceDescriptor
        coordinatorRoot: string
        coordinatorSha: string
        verifierRoot: string
        verifierSha: string
        datasetAuthority: RestoreDatasetAuthorityRecord
      }
    | undefined
  worker: RestoreDatasetAuthorityRecord | undefined
}

type VerifyDatasetAuthority = (input: Parameters<typeof verifyRestoreDatasetAuthority>[0]) => {
  authority: RestoreDatasetAuthorityRecord
  lineage: object
}

type EvidenceFile = ReturnType<typeof evidenceFile>

export const restoreSpecs = [
  'full-stack',
  'product-tenant',
  'post-export',
  'session',
  'notice',
  'schedule',
  'restore-existing',
].map((name) => `**/${name}.spec.ts`)

function verifyRestoreSpecs(root: string): void {
  const checkout = evidenceDirectory(root, '前端源码目录')
  for (const pattern of restoreSpecs) {
    const name = pattern.slice(3)
    try {
      evidenceFile(path.join(checkout, 'tests', 'browser-real', name), `恢复业务场景 ${name}`)
    } catch (error) {
      throw new Error(`恢复业务场景不存在或不是普通文件：${name}`, { cause: error })
    }
  }
}

function restoreInputs(value: RestoreBrowserEnvironment): RestoreBrowserEnvironment {
  const fields = [
    'bindings',
    'runtimeReceipt',
    'targetPlan',
    'coordinatorDir',
    'coordinatorSha',
    'verifierDir',
    'verifierSha',
    'runnerSha',
  ]
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).sort().join('\0') !== fields.sort().join('\0')
  )
    throw new Error('恢复浏览器输入字段缺失或包含未登记内容')
  return value
}

export function realTestSelection(
  restore: RestoreBrowserEnvironment | undefined,
  fixture: string,
  baseURL?: string,
  tool?: BoundWorkerTool,
  root = process.cwd(),
  checkout: (directory: string, sha: string, label?: string) => string = verifiedCheckout,
  datasetAuthority: VerifyDatasetAuthority = verifyRestoreDatasetAuthority,
): RestoreSelection {
  if (restore === undefined) {
    return {
      selection: { testIgnore: ['**/restore-existing.spec.ts'] },
      reporter: undefined,
      worker: undefined,
    }
  }
  const inputs = restoreInputs(restore)
  if (fixture !== 'core') throw new Error('恢复业务证明必须使用完整 core 业务套件')
  let binding: EvidenceFile
  let target: EvidenceFile
  let runtime: EvidenceFile
  let coordinatorRoot: string
  let verifierRoot: string
  let runnerRoot: string
  let authority: ReturnType<VerifyDatasetAuthority>
  try {
    binding = evidenceFile(inputs.bindings, '恢复绑定收据')
    target = evidenceFile(inputs.targetPlan, '恢复目标计划')
    runtime = evidenceFile(inputs.runtimeReceipt, '恢复运行收据')
    coordinatorRoot = checkout(inputs.coordinatorDir, inputs.coordinatorSha, '恢复证明协调后端')
    verifierRoot = checkout(inputs.verifierDir, inputs.verifierSha, '恢复证明核验源码')
    if (!tool || evidenceDirectory(tool.root, '恢复核验工具来源') !== verifierRoot)
      throw new Error('恢复核验源码目录与 Worker 工具来源根不同')
    const { record, manifest } = restoreProofBindings(binding.bytes)
    const expected = restoreRuntimeBinding({
      record,
      manifest,
      targetPlanBytes: target.bytes,
      // 由运行收据绑定按原顺序校验前端地址，包括调用方传入的缺失值。
      frontendEndpoint: baseURL!,
    })
    inspectRestoreRuntimeReceipt({ bytes: runtime.bytes, bindingsBytes: binding.bytes, expected })
    checkout(expected.roots.frontend, expected.authority.frontend_sha, '恢复产品前端源码')
    runnerRoot = checkout(root, inputs.runnerSha, '恢复测试 runner 源码')
    authority = datasetAuthority({
      bindingsBytes: binding.bytes,
      runtimeReceipt: runtime.path,
      targetPlan: target.path,
      backendRoot: coordinatorRoot,
      frontendEndpoint: expected.authority.frontend_endpoint,
      tool,
    })
  } catch (error) {
    if (restoreDiagnostic(error)) throw error
    const message = error instanceof Error ? error.message : '未知错误'
    throw new Error(`恢复浏览器输入无效：${message}`, { cause: error })
  }
  const evidence = {
    binding: { path: binding.path, sha256: sha256(binding.bytes) },
    target: { path: target.path, sha256: sha256(target.bytes) },
    runtime: { path: runtime.path, sha256: sha256(runtime.bytes) },
  }
  verifyRestoreSpecs(path.resolve(root))
  for (const [label, item] of Object.entries(evidence)) {
    if (sha256(evidenceFile(item.path, label).bytes) !== item.sha256)
      throw new Error('恢复浏览器输入在配置预检期间发生变化')
  }
  return {
    selection: { testMatch: [...restoreSpecs] },
    reporter: {
      ...evidence,
      sourceGeneration: authority.authority.source_generation,
      datasetLineage: authority.authority.dataset_lineage,
      coordinatorRoot,
      coordinatorSha: inputs.coordinatorSha,
      verifierRoot,
      verifierSha: inputs.verifierSha,
      runnerRoot,
      runnerSha: inputs.runnerSha,
      datasetAuthority: authority.authority,
    },
    worker: authority.authority,
  }
}
