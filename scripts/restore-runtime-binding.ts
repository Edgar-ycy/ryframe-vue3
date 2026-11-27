import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  canonicalDigest,
  exactObject,
  hex as validHex,
  type InventoryFile,
} from './build-source-inventory.ts'
import { b0Adapter, b0AdapterEvidence } from './restore-b0-adapter.mjs'

type DocumentDescriptor = InventoryFile & { bytes: number }
type ExecutionRoots = { source_backend: string; execution_backend: string; frontend: string }
type ProductExecution = {
  roots: ExecutionRoots
  backend_product_sha: string
  backend_execution_sha: string
  frontend_sha: string
  adapter: unknown
}
type ProductPlan = {
  id?: unknown
  backup_id?: unknown
  scope_id?: unknown
  frontend_sha?: unknown
  api_ready_url?: unknown
  worker_ready_url?: unknown
}
type RestoreRecord = { plan?: unknown; plan_hash?: unknown; data_verified_at?: unknown }
type RestoreRuntimeInput = {
  record: unknown
  manifest: unknown
  targetPlanBytes: unknown
  frontendEndpoint: unknown
}
type RuntimeEndpoints = { api_endpoint: string; worker_endpoint: string; frontend_endpoint: string }

const targetPlanFields = [
  'format_version',
  'kind',
  'target_side',
  'reference_plan_sha256',
  'backup_receipt',
  'comparison_sources',
  'comparison_arm',
  'comparison_arm_sha256',
  'arm_input',
  'fresh_target',
  'maintenance_execution',
  'product_execution',
  'product_plan_file',
  'product_plan',
  'product_plan_sha256',
] as const
const executionFields = [
  'roots',
  'backend_product_sha',
  'backend_execution_sha',
  'frontend_sha',
  'builds',
  'adapter',
] as const
const adapterFields = [
  'contract',
  'base_backend_sha',
  'base_frontend_sha',
  'reference_adapter_sha',
  'adapter_tree',
  'reconstructed_tree',
  'adapter_paths',
  'patch',
] as const

function parseTargetPlan(bytes: unknown) {
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength === 0 ||
    bytes.byteLength > 16 * 1024 * 1024
  )
    throw new Error('恢复目标计划缺失或超过 16 MiB')
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    exactObject(value, targetPlanFields, '恢复目标计划字段缺失或包含未登记内容')
    return value
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('恢复目标计划字段')) throw error
    throw new Error('恢复目标计划不是有效 UTF-8 JSON', { cause: error })
  }
}

function isInteger(value: unknown): value is number {
  return Number.isInteger(value)
}

function documentDescriptor(value: unknown, label: string): DocumentDescriptor {
  exactObject(value, ['path', 'bytes', 'sha256'], `${label}字段无效`)
  if (
    typeof value.path !== 'string' ||
    !isAbsolute(value.path) ||
    !isInteger(value.bytes) ||
    value.bytes <= 0 ||
    !validHex(value.sha256, 64)
  )
    throw new Error(`${label}无效`)
  return value as DocumentDescriptor
}

function targetAdapter(execution: ProductExecution): typeof b0Adapter.contract | null {
  const sameBackend = execution.backend_product_sha === execution.backend_execution_sha
  if (sameBackend) {
    if (
      execution.adapter !== null ||
      execution.roots.source_backend !== execution.roots.execution_backend
    )
      throw new Error('候选恢复目标的产品与执行来源不一致')
    return null
  }
  exactObject(execution.adapter, adapterFields, 'B0 恢复适配字段无效')
  const patch = execution.adapter.patch as { bytes?: unknown } | null | undefined
  if (
    !isInteger(patch?.bytes) ||
    patch.bytes <= 0 ||
    !isDeepStrictEqual(execution.adapter, b0AdapterEvidence()) ||
    execution.adapter.base_backend_sha !== execution.backend_product_sha ||
    execution.adapter.reference_adapter_sha !== execution.backend_execution_sha ||
    execution.adapter.base_frontend_sha !== execution.frontend_sha
  )
    throw new Error('B0 恢复适配没有绑定产品、执行与前端来源')
  return b0Adapter.contract
}

/** 从显式登记的目标计划派生运行权威上下文，不信任待核验的运行收据自证来源。 */
export function restoreRuntimeBinding({
  record: recordInput,
  manifest: manifestInput,
  targetPlanBytes,
  frontendEndpoint,
}: RestoreRuntimeInput) {
  const target = parseTargetPlan(targetPlanBytes)
  const execution = target.product_execution
  exactObject(execution, executionFields, '恢复目标计划的产品执行字段无效')
  exactObject(
    execution.roots,
    ['source_backend', 'execution_backend', 'frontend'],
    '恢复目标计划的产品执行路径无效',
  )
  exactObject(execution.builds, ['backend', 'frontend'], '恢复目标计划的构建绑定无效')
  const builds = {
    backend: documentDescriptor(execution.builds.backend, '恢复目标计划后端构建'),
    frontend: documentDescriptor(execution.builds.frontend, '恢复目标计划前端构建'),
  }
  const roots = execution.roots
  const productPlan = target.product_plan as ProductPlan | null | undefined
  const record = recordInput as RestoreRecord | null | undefined
  const manifest = manifestInput as { source_sha?: unknown } | null | undefined
  const expectedArm =
    target.target_side === 'base' ? 'b0' : target.target_side === 'candidate' ? 'b1' : null
  if (
    target.format_version !== 1 ||
    target.kind !== 'restore-reference-target-plan' ||
    expectedArm === null ||
    target.comparison_arm !== expectedArm ||
    !validHex(target.product_plan_sha256, 64) ||
    target.product_plan_sha256 !== canonicalDigest(productPlan) ||
    !isDeepStrictEqual(productPlan, record?.plan) ||
    !validHex(manifest?.source_sha, 40) ||
    ![execution.backend_product_sha, execution.backend_execution_sha, execution.frontend_sha].every(
      (value) => validHex(value, 40),
    ) ||
    Object.values(roots).some((value) => typeof value !== 'string' || !isAbsolute(value)) ||
    productPlan?.frontend_sha !== execution.frontend_sha
  )
    throw new Error('恢复目标计划没有绑定本次数据、产品、执行或前端来源')
  const product = productPlan as ProductPlan
  const acknowledged = record as RestoreRecord
  const selected = execution as ProductExecution
  const adapter = targetAdapter(selected)
  const authority = {
    format_version: 2,
    kind: 'restore-runtime-authority',
    restore_id: product.id,
    backup_id: product.backup_id,
    plan_hash: acknowledged.plan_hash,
    scope_id: product.scope_id,
    data_verified_at: acknowledged.data_verified_at,
    backup_source_sha: manifest.source_sha,
    backend_product_sha: selected.backend_product_sha,
    backend_execution_sha: selected.backend_execution_sha,
    backend_adapter_contract: adapter,
    frontend_sha: selected.frontend_sha,
    api_endpoint: product.api_ready_url,
    worker_endpoint: product.worker_ready_url,
    frontend_endpoint: frontendEndpoint,
  } as const
  const ports = [
    endpointPort(authority.api_endpoint, '/readyz'),
    endpointPort(authority.worker_endpoint, '/readyz'),
    endpointPort(authority.frontend_endpoint, ''),
  ]
  if (new Set(ports).size !== ports.length)
    throw new Error('恢复运行的 API、Worker 与前端端点必须互异')
  return Object.freeze({
    authority: Object.freeze(authority as typeof authority & RuntimeEndpoints),
    builds,
    roots: selected.roots,
    comparisonArm: expectedArm,
  })
}

export function endpointPort(value: unknown, expectedPath: string): number {
  const match =
    typeof value === 'string'
      ? /^(https?):\/\/(127\.0\.0\.1|\[::1\]):([0-9]+)(\/readyz)?$/u.exec(value)
      : null
  const port = Number(match?.[3])
  if (
    !match ||
    (match[4] || '') !== expectedPath ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535 ||
    value !== `${match[1]}://${match[2]}:${port}${expectedPath}`
  )
    throw new Error('运行产物收据端点必须是规范化的本机 loopback 地址和显式端口')
  return port
}
