import { toolProcessEnvironment } from '../../scripts/tool-inputs.ts'
import { loadRealBrowserEnvironment } from '../../scripts/real-browser-environment.ts'
import type { RealBrowserEnvironment } from '../../scripts/real-browser-environment.ts'
import { bindRestoreWorkerTool, requestWindowArtifact } from '../../scripts/restore-window.ts'
import { bindWorkerTool } from '../../scripts/worker-tool.ts'
import {
  datasetDigest,
  sameDescriptor,
  samePath,
  type RestoreDatasetAuthorityRecord,
} from '../../scripts/restore-dataset-record.ts'
import {
  combinedRestoreFailure,
  evidenceDirectory,
  evidenceFile,
  restoreCommandFailure,
  restoreDiagnostic,
} from '../../scripts/restore-verification.ts'
import { parseJson } from '../../scripts/resource-render/json.ts'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { setTimeout as yieldToBrowser } from 'node:timers/promises'
import { promisify } from 'node:util'
import { parseXtaskJsonReceipt } from '../../scripts/xtask-receipt.ts'

const execute = promisify(execFile)

export type ArtifactInspectionOperation = 'snapshot' | 'verify-deleted'
export type ArtifactInspectionState = 'present' | 'pending' | 'deleted'

interface ExportArtifactReceipt {
  bytes: number
  sha256: string
}

interface ArtifactInspectionDependencies {
  binding?: Pick<RealBrowserEnvironment, 'backendDir' | 'runtimeDir' | 'workerTool'> &
    Partial<Pick<RealBrowserEnvironment, 'restore'>>
  authority?: RestoreDatasetAuthorityRecord
  pollDeadline?: number
  active?: () => boolean
  environment?: NodeJS.ProcessEnv
  execute?: (invocation: ReturnType<typeof artifactInspectionInvocation>) => Promise<string>
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasExactKeys(value: Record<string, unknown>, expected: string[]): boolean {
  const actual = Object.keys(value).sort()
  return actual.length === expected.length && actual.every((key, index) => key === expected[index])
}

function snowflakeId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[1-9][0-9]{0,18}$/u.test(value) &&
    BigInt(value) <= 9_223_372_036_854_775_807n
  )
}

export function parseArtifactInspection(
  stdout: string,
  operation: ArtifactInspectionOperation,
  expectedJobId: string,
): ArtifactInspectionState {
  const result = parseXtaskJsonReceipt(stdout)
  if (
    !hasExactKeys(result, ['job_id', 'state']) ||
    result.job_id !== expectedJobId ||
    typeof result.state !== 'string'
  ) {
    throw restoreCommandFailure('artifactResult')
  }
  const allowed = operation === 'snapshot' ? ['present'] : ['deleted', 'pending']
  if (!allowed.includes(result.state)) {
    throw restoreCommandFailure('artifactState')
  }
  return result.state as ArtifactInspectionState
}

export function verifyDownloadedExportContent(
  receiptJson: string,
  expectedJobId: string,
  content: Uint8Array,
  authority?: RestoreDatasetAuthorityRecord,
): void {
  let receipt: unknown
  try {
    receipt = parseJson(receiptJson)
  } catch {
    throw new Error('导出对象收据不是有效 JSON')
  }
  if (
    !record(receipt) ||
    !hasExactKeys(receipt, [
      'bucket',
      'bytes',
      'database',
      'file_id',
      'job_id',
      'key',
      ...(authority ? ['runtime_sha256'] : []),
      'scope_id',
      'server_uuid',
      'sha256',
      ...(authority ? ['target_plan_sha256'] : []),
    ]) ||
    (authority &&
      (receipt.runtime_sha256 !== authority.runtime.sha256 ||
        receipt.target_plan_sha256 !== authority.target_plan.sha256 ||
        receipt.scope_id !== authority.target.scope_id)) ||
    receipt.job_id !== expectedJobId ||
    !snowflakeId(receipt.job_id) ||
    !snowflakeId(receipt.file_id) ||
    receipt.bucket !== 'exports' ||
    typeof receipt.bytes !== 'number' ||
    !Number.isSafeInteger(receipt.bytes) ||
    receipt.bytes <= 0 ||
    receipt.bytes > 64 * 1024 * 1024 ||
    typeof receipt.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(receipt.sha256) ||
    typeof receipt.database !== 'string' ||
    !/^[a-zA-Z0-9_]{1,64}$/u.test(receipt.database) ||
    typeof receipt.scope_id !== 'string' ||
    !/^[a-z0-9][a-z0-9_-]{0,46}[a-z0-9]$/u.test(receipt.scope_id) ||
    typeof receipt.server_uuid !== 'string' ||
    !/^[a-f0-9-]{36}$/u.test(receipt.server_uuid) ||
    typeof receipt.key !== 'string' ||
    !receipt.key ||
    receipt.key.split('/').some((part) => ['', '.', '..'].includes(part)) ||
    /[\\:\0]/u.test(receipt.key)
  ) {
    throw new Error('导出对象收据与本次下载不一致')
  }
  const expected: ExportArtifactReceipt = { bytes: receipt.bytes, sha256: receipt.sha256 }
  const actualSha256 = createHash('sha256').update(content).digest('hex')
  if (content.byteLength !== expected.bytes || actualSha256 !== expected.sha256) {
    throw new Error('下载内容与已核验的物理对象不一致')
  }
}

type ArtifactBinding = NonNullable<ArtifactInspectionDependencies['binding']>

/** 登录前核对恢复目录和原件，取得导出任务 ID 后每次命令前后再核对实际收据路径。 */
export function verifyArtifactInputs(
  binding: ArtifactBinding,
  authority: RestoreDatasetAuthorityRecord | undefined,
  receipt?: string,
): void {
  const restore = binding.restore
  if (!restore && !authority) return
  if (!restore || !authority) throw new Error('恢复对象验收缺少运行绑定或预检权威')
  const coordinator = evidenceDirectory(restore.coordinatorDir, '恢复协调目录')
  const output = evidenceDirectory(binding.runtimeDir, '恢复对象收据目录')
  const relative = path.relative(path.join(coordinator, '.local-tests'), output)
  if (
    !relative ||
    path.isAbsolute(relative) ||
    relative.split(path.sep).includes('..') ||
    (receipt !== undefined && !samePath(path.dirname(receipt), output))
  )
    throw new Error('恢复对象收据必须位于协调根 .local-tests 下的独立目录')
  for (const [file, expected, label] of [
    [restore.runtimeReceipt, authority.runtime, '恢复运行收据'],
    [restore.targetPlan, authority.target_plan, '恢复目标计划'],
  ] as const) {
    const original = evidenceFile(file, label)
    if (receipt !== undefined && samePath(original.path, receipt))
      throw new Error('恢复对象收据不得覆盖登记原件')
    sameDescriptor(
      { path: original.path, bytes: original.bytes.length, sha256: datasetDigest(original.bytes) },
      expected,
      label,
    )
  }
}

function artifactInspectionArguments(
  runtime: string,
  operation: ArtifactInspectionOperation,
  jobId: string,
  receipt: string,
  restore: ArtifactBinding['restore'],
): string[] {
  return [
    'check',
    'recovery',
    'fixture',
    'artifact',
    operation,
    '--runtime-dir',
    runtime,
    '--job-id',
    jobId,
    '--receipt',
    receipt,
    ...(restore
      ? ['--restore-runtime', restore.runtimeReceipt, '--target-plan', restore.targetPlan]
      : []),
  ]
}

function artifactInspectionInvocation(
  executable: string,
  binding: ArtifactBinding,
  operation: ArtifactInspectionOperation,
  jobId: string,
  receipt: string,
  environment: NodeJS.ProcessEnv = process.env,
) {
  return {
    executable,
    arguments: artifactInspectionArguments(
      binding.runtimeDir,
      operation,
      jobId,
      receipt,
      binding.restore,
    ),
    options: {
      cwd: binding.restore?.coordinatorDir ?? binding.backendDir,
      encoding: 'utf8' as const,
      env: { ...toolProcessEnvironment(environment), APP_ENV: 'test' },
      maxBuffer: 64 * 1024,
      timeout: 45_000,
      windowsHide: true,
    },
  }
}

async function executeInvocation(
  value: ReturnType<typeof artifactInspectionInvocation>,
): Promise<string> {
  const { stdout } = await execute(value.executable, value.arguments, value.options)
  return stdout
}

export async function inspectExportArtifact(
  operation: ArtifactInspectionOperation,
  jobId: string,
  receipt: string,
  dependencies: ArtifactInspectionDependencies = {},
): Promise<ArtifactInspectionState> {
  const started = performance.now()
  if (!snowflakeId(jobId) || !path.isAbsolute(receipt)) {
    throw new Error('对象清理验收的任务或收据路径无效')
  }
  const binding = dependencies.binding ?? loadRealBrowserEnvironment()
  const managed = binding.restore && process.platform === 'win32'
  const deadline = Math.min(started + 45_000, dependencies.pollDeadline ?? Infinity)
  const checkTime = () => {
    if (
      !Number.isFinite(deadline) ||
      performance.now() >= deadline ||
      dependencies.active?.() === false
    )
      throw restoreCommandFailure(operation, { code: 'ETIMEDOUT' })
  }
  if (managed) checkTime()
  verifyArtifactInputs(binding, dependencies.authority, receipt)
  if (managed && receipt !== path.join(binding.runtimeDir, 'export-artifact-' + jobId + '.json'))
    throw new Error('恢复对象收据文件名与当前导出任务不一致')
  let tool: ReturnType<typeof bindWorkerTool>
  try {
    tool = (binding.restore ? bindRestoreWorkerTool : bindWorkerTool)(binding.workerTool)
  } catch {
    throw restoreCommandFailure('binding')
  }
  const invocation = artifactInspectionInvocation(
    tool.executable,
    binding,
    operation,
    jobId,
    path.resolve(receipt),
    dependencies.environment ?? process.env,
  )
  let outcome: { ok: true; value: ArtifactInspectionState } | { ok: false; error: Error }
  let received = false
  try {
    if (managed) {
      await yieldToBrowser(1)
      checkTime()
    }
    const stdout =
      managed && !dependencies.execute
        ? await requestWindowArtifact(
            tool,
            {
              action: operation,
              job: jobId,
              directory: binding.runtimeDir,
              receipt,
            },
            deadline,
          )
        : await (dependencies.execute ?? executeInvocation)(invocation)
    received = true
    outcome = { ok: true, value: parseArtifactInspection(stdout, operation, jobId) }
  } catch (error) {
    if (restoreDiagnostic(error) && error instanceof Error) outcome = { ok: false, error }
    else if (!received) outcome = { ok: false, error: restoreCommandFailure(operation, error) }
    else outcome = { ok: false, error: restoreCommandFailure('artifactResult') }
  }
  try {
    tool.verifyUnchanged()
  } catch {
    const drift = restoreCommandFailure('artifactAfter')
    if (!outcome.ok) throw combinedRestoreFailure(outcome.error, drift)
    throw drift
  }
  if (!outcome.ok) throw outcome.error
  verifyArtifactInputs(binding, dependencies.authority, receipt)
  if (managed) {
    await yieldToBrowser(1)
    checkTime()
  }
  return outcome.value
}
