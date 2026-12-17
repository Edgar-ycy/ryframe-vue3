import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  type DatasetEvidenceFile,
  type ReadDatasetEvidence,
  type RestoreDatasetAuthorityRecord,
  type VerifiedRestoreDatasetAuthority,
  datasetDigest,
  deepFreeze,
  exactObject,
  restoreDatasetAuthority,
  restoreDatasetEvidence,
  sameDescriptor,
  samePath,
  stableFile,
} from './restore-dataset-record.ts'
import { restoreProofBindings } from './restore-proof-bindings.ts'
import { inspectRestoreRuntimeReceipt, restoreRuntimeBinding } from './restore-runtime-receipt.ts'
import {
  evidenceDirectory,
  evidenceFile,
  invokeRestoreCheck,
  restoreCommandFailure,
  verifiedCheckout,
} from './restore-verification.ts'
import { toolProcessEnvironment } from './tool-inputs.ts'
import { invokeWorkerTool, type BoundWorkerTool } from './worker-tool.ts'
import { requestWindowTarget } from './restore-window.ts'
import { parseXtaskJsonReceipt } from './xtask-receipt.ts'

export interface RestoreDatasetVerification {
  format_version: 1
  kind: 'restore-target-existing-verification'
  status: 'target_existing_data_verified'
  scope_id: string
  source_scope_id: string
  actions: { business: 'read_only'; objects: 'read_only'; session: 'login_logout' }
  restore_success: false
  tenants: number
  posts: number
  files: number
}

interface RestoreDatasetAuthorityInput {
  backendRoot: string
  bindingsBytes: Uint8Array
  frontendEndpoint: string
  runtimeReceipt: string
  targetPlan: string
  tool: BoundWorkerTool
}

interface RestoreExistingDatasetInput {
  authority: VerifiedRestoreDatasetAuthority
  coordinatorRoot: string
  coordinatorSha: string
  verifierRoot: string
  verifierSha: string
  tool: BoundWorkerTool
}

type ExecuteDatasetTool = (
  program: string,
  args: string[],
  options: ExecFileSyncOptionsWithStringEncoding,
) => string

interface DatasetAuthorityOptions {
  expected?: RestoreDatasetAuthorityRecord
  execute?: ExecuteDatasetTool
  read?: ReadDatasetEvidence
}

interface VerifyExistingDatasetOptions {
  execute?: ExecuteDatasetTool
  checkout?: (directory: string, sha: string, label: string) => string
}

function authorityCommand(
  input: RestoreDatasetAuthorityInput,
  runtime: DatasetEvidenceFile,
  targetPlan: DatasetEvidenceFile,
  execute?: ExecuteDatasetTool,
): unknown {
  const output = invokeRestoreCheck(
    'authority',
    input.tool,
    ['__source-evidence'],
    {
      cwd: input.backendRoot,
      input: JSON.stringify({
        operation: 'restore-dataset-authority',
        arguments: {
          backend_dir: input.backendRoot,
          runtime_receipt: runtime.path,
          target_plan: targetPlan.path,
        },
        write: false,
      }),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 300_000,
      maxBuffer: 1024 * 1024,
      env: toolProcessEnvironment(),
    },
    execute ??
      (process.platform === 'win32'
        ? () =>
            requestWindowTarget(input.tool, {
              action: 'authority',
              job: '',
              backend: input.backendRoot,
              runtime: runtime.path,
              target: targetPlan.path,
            })
        : execFileSync),
  )
  try {
    const response = exactObject(
      parseXtaskJsonReceipt(output),
      ['ok', 'result'],
      '恢复数据原生响应',
    )
    if (response.ok !== true) throw new Error('恢复数据原生响应未确认成功')
    const result = exactObject(response.result, ['value'], '恢复数据原生结果')
    return result.value
  } catch {
    throw restoreCommandFailure('response')
  }
}

/** 在任何业务会话前调用后端唯一只读 validator，并冻结当前目标与 C52 数据来源。 */
export function verifyRestoreDatasetAuthority(
  input: RestoreDatasetAuthorityInput,
  { expected, execute, read = evidenceFile }: DatasetAuthorityOptions = {},
): Readonly<VerifiedRestoreDatasetAuthority> {
  const root = evidenceDirectory(input.backendRoot, '恢复证明协调后端')
  const runtime = stableFile(input.runtimeReceipt, '恢复运行收据', read)
  const targetPlan = stableFile(input.targetPlan, '恢复目标计划', read)
  const { record, manifest } = restoreProofBindings(input.bindingsBytes)
  const binding = restoreRuntimeBinding({
    record,
    manifest,
    targetPlanBytes: targetPlan.bytes,
    frontendEndpoint: input.frontendEndpoint,
  })
  inspectRestoreRuntimeReceipt({
    bytes: runtime.bytes,
    bindingsBytes: input.bindingsBytes,
    expected: binding,
  })
  const output = authorityCommand({ ...input, backendRoot: root }, runtime, targetPlan, execute)
  const projected = restoreDatasetAuthority(output)
  const currentRuntime = {
    path: runtime.path,
    bytes: runtime.bytes.byteLength,
    sha256: datasetDigest(runtime.bytes),
  }
  const currentTarget = {
    path: targetPlan.path,
    bytes: targetPlan.bytes.byteLength,
    sha256: datasetDigest(targetPlan.bytes),
  }
  sameDescriptor(projected.runtime, currentRuntime, '恢复数据运行收据')
  sameDescriptor(projected.target_plan, currentTarget, '恢复数据目标计划')
  const expectedTarget = {
    scope_id: binding.authority.scope_id,
    api_url: new URL(binding.authority.api_endpoint).origin,
    frontend_url: binding.authority.frontend_endpoint,
  }
  if (
    !isDeepStrictEqual(projected.target, expectedTarget) ||
    !samePath(projected.execution_backend, binding.roots.execution_backend)
  )
    throw new Error('恢复数据权威与运行绑定的目标不一致')
  if (expected && !isDeepStrictEqual(projected, restoreDatasetAuthority(expected)))
    throw new Error('恢复数据权威与配置阶段冻结结果不一致')
  const verified = restoreDatasetEvidence(projected, { read })
  const runtimeAfter = stableFile(runtime.path, '恢复运行收据', read)
  const targetAfter = stableFile(targetPlan.path, '恢复目标计划', read)
  if (!runtime.bytes.equals(runtimeAfter.bytes) || !targetPlan.bytes.equals(targetAfter.bytes))
    throw new Error('恢复数据预检期间运行收据或目标计划发生变化')
  const authority = restoreDatasetAuthority({
    ...projected,
    runtime: currentRuntime,
    target_plan: currentTarget,
    source_generation: verified.authority.source_generation,
    dataset_lineage: verified.authority.dataset_lineage,
    execution_backend: path.resolve(projected.execution_backend),
  })
  return deepFreeze({ authority, lineage: verified.lineage })
}

const verificationStages = new Map([
  ['input', '输入校验'],
  ['lock', '控制锁'],
  ['authority', '数据权威核验'],
  ['lineage', '数据血缘核验'],
  ['live', '现场核验'],
  ['receipt', '收据核验'],
  ['output', '结果输出'],
])
const finalChecks = new Map([
  ['none', ''],
  ['live', '现场终检失败。'],
  ['lock', '控制锁终检失败。'],
  ['live+lock', '现场终检和控制锁终检均失败。'],
])

// 浏览器报告会序列化错误链，子进程异常及其 stdout、stderr 不能进入 cause。
function verificationFailure(error: unknown): Error {
  return new Error(verificationMessage(error))
}

const verificationWarning =
  '恢复已有数据核验失败。登录或注销可能已发生，请保留失败现场，禁止自动重放。'

function verificationMessage(error: unknown): string {
  const generic = verificationWarning
  try {
    if (!error || typeof error !== 'object' || Array.isArray(error)) return generic
    // 只读取子进程错误本身的数据属性，不调用异常对象上的访问器或字符串转换。
    const stderr: unknown = Object.getOwnPropertyDescriptor(error, 'stderr')?.value
    if (typeof stderr !== 'string') return generic
    const match = /^RYFRAME_RESTORE_DATASET_V1 ([a-z]+) ([a-z+]+)\r?\n$/u.exec(stderr)
    if (!match) return generic
    const stage = verificationStages.get(match[1])
    const post = finalChecks.get(match[2])
    if (!stage || post === undefined) return generic
    return `${generic}失败阶段为${stage}。${post}`
  } catch {
    return generic
  }
}

/** 使用已冻结权威核验登记目标的全部已有数据，登录和注销由 Rust 控制。 */
export function verifyRestoredDataset(
  {
    authority: verified,
    coordinatorRoot,
    coordinatorSha,
    verifierRoot,
    verifierSha,
    tool,
  }: RestoreExistingDatasetInput,
  { execute = execFileSync, checkout = verifiedCheckout }: VerifyExistingDatasetOptions = {},
): Readonly<RestoreDatasetVerification> {
  const value = exactObject(verified, ['authority', 'lineage'], '恢复数据核验输入')
  const { authority, lineage } = restoreDatasetEvidence(value.authority)
  if (!isDeepStrictEqual(lineage, value.lineage))
    throw new Error('恢复数据血缘与配置阶段冻结内容不一致')
  const root = checkout(coordinatorRoot, coordinatorSha, '恢复证明协调后端')
  const verifier = checkout(verifierRoot, verifierSha, '恢复证明核验源码')
  if (evidenceDirectory(tool.root, '恢复核验工具来源') !== verifier)
    throw new Error('恢复核验源码目录与 Worker 工具来源根不同')
  const posts = lineage.scale?.post_samples
  const sourceScope = lineage.scopes?.origin_tenant_scope_id
  if (
    !Array.isArray(lineage.tenants) ||
    lineage.tenants.length !== 11 ||
    lineage.scale?.tenants !== 11 ||
    !Number.isSafeInteger(posts) ||
    posts < 33 ||
    lineage.scale.business_objects !== 256 ||
    typeof sourceScope !== 'string' ||
    !sourceScope
  )
    throw new Error('恢复数据血缘没有登记完整租户、岗位及对象样本')
  const expected: RestoreDatasetVerification = {
    format_version: 1,
    kind: 'restore-target-existing-verification',
    status: 'target_existing_data_verified',
    scope_id: authority.target.scope_id,
    source_scope_id: sourceScope,
    actions: { business: 'read_only', objects: 'read_only', session: 'login_logout' },
    restore_success: false,
    tenants: 11,
    posts,
    files: 256,
  }

  let output: string
  try {
    output = invokeWorkerTool(
      tool,
      ['__restore-dataset-verify-existing'],
      {
        cwd: root,
        input: JSON.stringify({
          format_version: 1,
          kind: 'ryframe-restore-dataset-verification',
          write: true,
          authority,
        }),
        encoding: 'utf8',
        windowsHide: true,
        stdio: 'pipe',
        timeout: 20 * 60_000,
        maxBuffer: 1024 * 1024,
        env: toolProcessEnvironment(),
      },
      execute,
    )
  } catch (error) {
    throw verificationFailure(error)
  }

  try {
    checkout(coordinatorRoot, coordinatorSha, '恢复证明协调后端')
    checkout(verifierRoot, verifierSha, '恢复证明核验源码')
  } catch {
    throw new Error(verificationWarning + '执行后源码漂移或无法核验。')
  }
  let result: unknown
  try {
    result = parseXtaskJsonReceipt(output)
  } catch {
    throw new Error(verificationWarning + '未取得可解析的核验收据。')
  }
  if (!isDeepStrictEqual(result, expected))
    throw new Error(
      verificationWarning + '恢复目标已有数据核验收据与冻结身份、操作或 C52 血缘规模不一致',
    )
  return deepFreeze(result as RestoreDatasetVerification)
}
