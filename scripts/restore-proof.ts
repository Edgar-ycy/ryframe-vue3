import { Buffer } from 'node:buffer'
import { exactObject, sha256 } from './build-source-inventory.ts'
import type { RestoreFileDescriptor } from './restore-dataset-record.ts'
import {
  documentDescriptor,
  instant,
  registeredDocumentDescriptor,
  restoreProofBindings,
  sourceDescriptor,
  verifiedRuntime,
} from './restore-proof-bindings.ts'
import type { RestoreRuntimeAuthority } from './restore-runtime-receipt.ts'

interface RestoreProofRun {
  title: readonly string[]
  status: string
  retry: number
  scenarios: readonly (string | undefined)[]
}

interface RestoreProofInput {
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
  runs: readonly RestoreProofRun[]
  status: string
}

interface RestoreProofEvidence {
  proof: Readonly<Record<string, unknown>>
  testsBytes: Buffer
  testsReceipt: Record<string, unknown>
}

type ProofRuntimeSource = Pick<
  RestoreRuntimeAuthority,
  | 'backup_source_sha'
  | 'backend_product_sha'
  | 'backend_execution_sha'
  | 'backend_adapter_contract'
  | 'frontend_sha'
>

// 选择测试与签发证明共用逐文件登记，最终证明的九项顺序单独保持原契约。
export const restoreSpecScenarios: Readonly<Record<string, readonly string[]>> = {
  'full-stack.spec.ts': ['login'],
  'product-tenant.spec.ts': ['tenant'],
  'post-export.spec.ts': ['post', 'export'],
  'session.spec.ts': ['session'],
  'notice.spec.ts': ['notice', 'message'],
  'schedule.spec.ts': ['schedule'],
  'restore-existing.spec.ts': ['restored-data'],
}

export const requiredScenarios = [
  'login',
  'session',
  'post',
  'notice',
  'tenant',
  'export',
  'message',
  'schedule',
  'restored-data',
]

const testRunFields = ['title', 'status', 'retry', 'scenarios'] as const

function verifiedRuns(runs: readonly RestoreProofRun[], status: string) {
  if (status !== 'passed' || !Array.isArray(runs) || runs.length === 0)
    throw new Error('真实浏览器验收有失败、跳过或重试，不能生成成功恢复证明')
  const normalized = []
  const inputs: readonly RestoreProofRun[] = runs
  for (const run of inputs) {
    exactObject(run, testRunFields, '恢复测试明细字段缺失或包含未登记内容')
    if (
      !Array.isArray(run.title) ||
      run.title.length === 0 ||
      run.title.some((part: unknown) => typeof part !== 'string' || !part.trim()) ||
      run.status !== 'passed' ||
      run.retry !== 0 ||
      !Array.isArray(run.scenarios) ||
      run.scenarios.some((scenario: unknown) => typeof scenario !== 'string' || !scenario)
    )
      throw new Error('真实浏览器验收有失败、跳过或重试，不能生成成功恢复证明')
    normalized.push({
      title: [...run.title],
      status: run.status,
      retry: run.retry,
      scenarios: [...run.scenarios] as string[],
    })
  }
  const scenarioNames = normalized.flatMap((run) => run.scenarios)
  const names = new Set(scenarioNames)
  if (
    scenarioNames.length !== requiredScenarios.length ||
    names.size !== requiredScenarios.length ||
    !requiredScenarios.every((name) => names.has(name))
  )
    throw new Error(
      `恢复业务验收场景缺失、重复或未知：${requiredScenarios
        .filter((name) => !names.has(name))
        .join(', ')}`,
    )
  const remaining = new Set(Object.keys(restoreSpecScenarios))
  for (const { title, scenarios } of normalized) {
    const file = title[0]
    if (title.length < 2 || !remaining.delete(file))
      throw new Error('恢复业务验收测试文件未知、重复或缺少业务标题')
    const expected = restoreSpecScenarios[file]
    if (scenarios.length !== expected.length || !expected.every((name) => scenarios.includes(name)))
      throw new Error('恢复业务验收场景与测试文件不符')
  }
  if (remaining.size) throw new Error('恢复业务验收缺少必需测试文件')
  return normalized
}

export function buildRestoreEvidence({
  bindingsBytes,
  runtimeBytes,
  targetPlanBytes,
  verifiedRuntimeDigest,
  frontendEndpoint,
  runtimeEvidencePath,
  targetPlanPath,
  sourceGeneration,
  datasetLineage,
  runnerRoot,
  runnerSha,
  coordinatorRoot,
  coordinatorSha,
  verifierRoot,
  verifierSha,
  started,
  completed,
  runs,
  status,
}: RestoreProofInput): Readonly<RestoreProofEvidence> {
  const { record, manifest } = restoreProofBindings(bindingsBytes)
  const runtime = verifiedRuntime(
    runtimeBytes,
    verifiedRuntimeDigest,
    bindingsBytes,
    targetPlanBytes,
    frontendEndpoint,
    record,
    manifest,
  )
  const runner = sourceDescriptor(runnerRoot, runnerSha, 'runner')
  const coordinator = sourceDescriptor(coordinatorRoot, coordinatorSha, 'coordinator')
  const verifier = sourceDescriptor(verifierRoot, verifierSha, 'verifier')
  const verifiedAt = instant(record.data_verified_at, '恢复业务验收必须绑定包含时区的数据验证时刻')
  if (
    !Number.isFinite(started) ||
    !Number.isFinite(completed) ||
    started < verifiedAt ||
    completed < started
  )
    throw new Error('业务测试必须在数据验证之后执行，且计时必须单调')
  const startedAt = new Date(started).toISOString()
  const completedAt = new Date(completed).toISOString()
  const verifiedTestRuns = verifiedRuns(runs, status)
  const runtimeDescriptor = documentDescriptor(
    runtimeEvidencePath,
    runtimeBytes,
    runtime.digest,
    '运行收据副本',
  )
  const targetPlanDescriptor = documentDescriptor(
    targetPlanPath,
    targetPlanBytes,
    sha256(targetPlanBytes),
    '目标计划',
  )
  const sourceGenerationDescriptor = registeredDocumentDescriptor(
    sourceGeneration,
    '来源 STOP 代次',
  )
  const datasetLineageDescriptor = registeredDocumentDescriptor(datasetLineage, 'C52 派生数据血缘')
  if (sourceGenerationDescriptor.path === datasetLineageDescriptor.path)
    throw new Error('来源 STOP 代次与 C52 派生数据血缘必须是不同文件')
  const source = runtime.receipt.source as ProofRuntimeSource
  const sources = {
    backup_source_sha: source.backup_source_sha,
    backend_product_sha: source.backend_product_sha,
    backend_execution_sha: source.backend_execution_sha,
    backend_adapter_contract: source.backend_adapter_contract,
    frontend_sha: source.frontend_sha,
    runner,
    coordinator,
    verifier,
  }
  const testsReceipt = {
    format_version: 1,
    kind: 'restore-browser-tests',
    restore: {
      id: record.plan.id,
      plan_hash: record.plan_hash,
      scope_id: record.plan.scope_id,
    },
    runtime: runtimeDescriptor,
    target_plan: targetPlanDescriptor,
    source_generation: sourceGenerationDescriptor,
    dataset_lineage: datasetLineageDescriptor,
    sources,
    frontend_url: frontendEndpoint,
    started_at: startedAt,
    completed_at: completedAt,
    runs: verifiedTestRuns,
  }
  const testsBytes = Buffer.from(JSON.stringify(testsReceipt, null, 2) + '\n')
  const proof = {
    restore_id: record.plan.id,
    plan_hash: record.plan_hash,
    backup_source_sha: source.backup_source_sha,
    backend_product_sha: source.backend_product_sha,
    backend_execution_sha: source.backend_execution_sha,
    backend_adapter_contract: source.backend_adapter_contract,
    frontend_sha: source.frontend_sha,
    runner_sha: runnerSha,
    verifier_sha: verifierSha,
    scope_id: record.plan.scope_id,
    frontend_url: frontendEndpoint,
    runtime_receipt_sha256: runtime.digest,
    tests_receipt_sha256: sha256(testsBytes),
    target_plan_sha256: targetPlanDescriptor.sha256,
    source_generation_sha256: sourceGenerationDescriptor.sha256,
    dataset_lineage_sha256: datasetLineageDescriptor.sha256,
    started_at: startedAt,
    completed_at: completedAt,
    scenarios: requiredScenarios.map((name) => ({ name, succeeded: true })),
    // 场景注解只在对应业务、控制台/网络与 axe 断言全部通过后写入。
    unexpected_console_messages: 0,
    unexpected_network_failures: 0,
    axe_serious_or_critical: 0,
  }
  return Object.freeze({ proof: Object.freeze(proof), testsBytes, testsReceipt })
}
