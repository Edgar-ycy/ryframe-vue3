import { isAbsolute } from 'node:path'
import { exactObject, hex as validHex, sha256 } from './build-source-inventory.ts'
import { verifyBackendBuild, verifyFrontendBuild } from './restore-runtime-build-receipt.ts'
import {
  endpointPort,
  restoreRuntimeBinding as bindRestoreRuntime,
} from './restore-runtime-binding.ts'
import { isResourceScopeId } from './resource-scope.ts'

export interface RestoreRuntimeExpectation {
  authority: RestoreRuntimeAuthority
  comparisonArm: 'b0' | 'b1'
  builds: {
    backend: RestoreDocumentDescriptor
    frontend: RestoreDocumentDescriptor
  }
  roots: {
    execution_backend: string
    frontend: string
    source_backend: string
  }
}

export interface RestoreDocumentDescriptor {
  bytes: number
  path: string
  sha256: string
}

export interface RestoreRuntimeAuthority {
  api_endpoint: string
  backend_adapter_contract: string | null
  backend_execution_sha: string
  backend_product_sha: string
  backup_id: string
  backup_source_sha: string
  data_verified_at: string
  format_version: 2
  frontend_endpoint: string
  frontend_sha: string
  kind: 'restore-runtime-authority'
  plan_hash: string
  restore_id: string
  scope_id: string
  worker_endpoint: string
}

export const restoreRuntimeBinding = bindRestoreRuntime as (input: {
  frontendEndpoint: string
  manifest: Record<string, unknown>
  record: Record<string, unknown>
  targetPlanBytes: Uint8Array
}) => Readonly<RestoreRuntimeExpectation>

type ReceiptInput = {
  bindingsBytes: Uint8Array
  bytes: Uint8Array
  expected: RestoreRuntimeExpectation
}
type ReceiptResult = Readonly<{ digest: string; receipt: Record<string, unknown> }>

const runtimeFields = [
  'format_version',
  'kind',
  'restore',
  'paths',
  'digests',
  'source',
  'endpoints',
  'backend',
  'frontend',
  'processes',
] as const
const restoreFields = ['id', 'backup_id', 'plan_hash', 'scope_id', 'data_verified_at']
const pathFields = [
  'backend_product_root',
  'backend_execution_root',
  'frontend_root',
  'runtime_dir',
  'bindings',
  'backend_build',
  'frontend_build',
  'launch',
] as const
const digestFields = ['bindings', 'backend_build', 'frontend_build', 'launch']
const sourceFields = [
  'backup_source_sha',
  'backend_product_sha',
  'backend_execution_sha',
  'backend_adapter_contract',
  'frontend_sha',
] as const
const endpointFields = ['api', 'worker', 'frontend']
const processFields = ['receipt_path', 'receipt_sha256', 'identity']
const identityFields = ['pid', 'started', 'executable']
const processRoles = ['api', 'worker', 'frontend'] as const

function parseEvidence(bytes: unknown) {
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength === 0 ||
    bytes.byteLength > 16 * 1024 * 1024
  )
    throw new Error('运行产物收据缺失或超过 16 MiB')
  try {
    const receipt: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    exactObject(receipt, runtimeFields, '运行产物收据字段缺失或包含未登记内容')
    return receipt
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('运行产物收据字段')) throw error
    throw new Error('运行产物收据不是有效 UTF-8 JSON', { cause: error })
  }
}

export function isRestoreIdentifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 64 &&
    /^[a-z0-9][a-z0-9_-]*$/u.test(value)
  )
}

export { isResourceScopeId }

function validInstant(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    /(?:Z|[+-][0-9]{2}:[0-9]{2})$/u.test(value) &&
    Number.isFinite(Date.parse(value))
  )
}

function verifyProcess(process: unknown, role: (typeof processRoles)[number]): void {
  exactObject(process, processFields, `运行产物收据的 ${role} 进程字段无效`)
  exactObject(process.identity, identityFields, `运行产物收据的 ${role} 进程身份无效`)
  if (
    typeof process.receipt_path !== 'string' ||
    !isAbsolute(process.receipt_path) ||
    !validHex(process.receipt_sha256, 64) ||
    !Number.isInteger(process.identity.pid) ||
    (process.identity.pid as number) <= 1 ||
    typeof process.identity.started !== 'string' ||
    !process.identity.started ||
    typeof process.identity.executable !== 'string' ||
    !isAbsolute(process.identity.executable)
  )
    throw new Error(`运行产物收据的 ${role} 进程绑定无效`)
}

export function inspectRestoreRuntimeReceipt({
  bytes,
  bindingsBytes,
  expected,
}: ReceiptInput): ReceiptResult {
  const receipt = parseEvidence(bytes)
  const digest = sha256(bytes)
  const { authority, builds, roots } = expected
  exactObject(receipt.restore, restoreFields, '运行产物收据的恢复绑定字段无效')
  exactObject(receipt.paths, pathFields, '运行产物收据的路径绑定字段无效')
  exactObject(receipt.digests, digestFields, '运行产物收据的摘要绑定字段无效')
  exactObject(receipt.source, sourceFields, '运行产物收据的源码绑定字段无效')
  exactObject(receipt.endpoints, endpointFields, '运行产物收据的端点绑定字段无效')
  exactObject(receipt.processes, processRoles, '运行产物收据的进程集合字段无效')
  const endpointPorts = [
    endpointPort(receipt.endpoints.api, '/readyz'),
    endpointPort(receipt.endpoints.worker, '/readyz'),
    endpointPort(receipt.endpoints.frontend, ''),
  ]
  if (
    receipt.format_version !== 3 ||
    receipt.kind !== 'restore-runtime' ||
    !isRestoreIdentifier(receipt.restore.id) ||
    !isRestoreIdentifier(receipt.restore.backup_id) ||
    !isResourceScopeId(receipt.restore.scope_id) ||
    !validHex(receipt.restore.plan_hash, 64) ||
    !validInstant(receipt.restore.data_verified_at) ||
    receipt.restore.id !== authority.restore_id ||
    receipt.restore.backup_id !== authority.backup_id ||
    receipt.restore.plan_hash !== authority.plan_hash ||
    receipt.restore.scope_id !== authority.scope_id ||
    receipt.restore.data_verified_at !== authority.data_verified_at ||
    receipt.digests.bindings !== sha256(bindingsBytes) ||
    !Object.values(receipt.digests).every((value) => validHex(value, 64)) ||
    receipt.source.backup_source_sha !== authority.backup_source_sha ||
    receipt.source.backend_product_sha !== authority.backend_product_sha ||
    receipt.source.backend_execution_sha !== authority.backend_execution_sha ||
    receipt.source.backend_adapter_contract !== authority.backend_adapter_contract ||
    receipt.source.frontend_sha !== authority.frontend_sha ||
    !validHex(receipt.source.backup_source_sha, 40) ||
    !validHex(receipt.source.backend_product_sha, 40) ||
    !validHex(receipt.source.backend_execution_sha, 40) ||
    !validHex(receipt.source.frontend_sha, 40) ||
    !Object.values(receipt.paths).every(
      (value) => typeof value === 'string' && isAbsolute(value),
    ) ||
    receipt.paths.backend_product_root !== roots.source_backend ||
    receipt.paths.backend_execution_root !== roots.execution_backend ||
    receipt.paths.frontend_root !== roots.frontend ||
    receipt.paths.backend_build !== builds.backend.path ||
    receipt.paths.frontend_build !== builds.frontend.path ||
    receipt.digests.backend_build !== builds.backend.sha256 ||
    receipt.digests.frontend_build !== builds.frontend.sha256 ||
    receipt.endpoints.api !== authority.api_endpoint ||
    receipt.endpoints.worker !== authority.worker_endpoint ||
    receipt.endpoints.frontend !== authority.frontend_endpoint ||
    new Set(endpointPorts).size !== endpointPorts.length
  )
    throw new Error('运行产物收据与演练、源码、构建或进程集合不一致')
  verifyBackendBuild(receipt.backend, authority.backend_execution_sha)
  verifyFrontendBuild(receipt.frontend, expected)
  verifyProcess(receipt.processes.api, 'api')
  verifyProcess(receipt.processes.worker, 'worker')
  verifyProcess(receipt.processes.frontend, 'frontend')
  return Object.freeze({ digest, receipt })
}

export function verifyRestoreRuntimeReceipt(
  input: ReceiptInput & { verifiedDigest: string },
): ReceiptResult {
  const result = inspectRestoreRuntimeReceipt(input)
  if (input.verifiedDigest !== result.digest)
    throw new Error('运行产物摘要不是外部核验器本次确认的实际摘要')
  return result
}
