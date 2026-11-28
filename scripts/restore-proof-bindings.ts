import { Buffer } from 'node:buffer'
import { isAbsolute } from 'node:path'
import { exactObject, sha256 } from './build-source-inventory.ts'
import type { RestoreFileDescriptor } from './restore-dataset-record.ts'
import {
  isResourceScopeId,
  isRestoreIdentifier,
  restoreRuntimeBinding,
  verifyRestoreRuntimeReceipt,
} from './restore-runtime-receipt.ts'

type RestoreBoundRecord = Record<string, unknown> & { plan: { id: string; scope_id: string } }

interface RestoreProofBinding {
  bindings: Record<string, unknown>
  record: RestoreBoundRecord
  manifest: Record<string, unknown>
}

const restorePlanFields = [
  'id',
  'backup_id',
  'scope_id',
  'fault_at',
  'databases',
  'object_endpoint',
  'object_prefix',
  'api_ready_url',
  'worker_ready_url',
  'frontend_sha',
] as const
const databaseFields = ['source_key', 'target_key', 'server_uuid', 'database'] as const

function parseEvidence(bytes: unknown, name: string): Record<string, unknown> {
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength === 0 ||
    bytes.byteLength > 16 * 1024 * 1024
  )
    throw new Error(`${name}缺失或超过 16 MiB`)
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw new Error(`${name}不是有效 JSON`)
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${name}必须是 JSON 对象`)
  return value as Record<string, unknown>
}

export function instant(value: unknown, message: string): number {
  if (
    typeof value !== 'string' ||
    !/(?:Z|[+-][0-9]{2}:[0-9]{2})$/u.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    throw new Error(message)
  return Date.parse(value)
}

function restorePlanDigest(plan: unknown): string {
  exactObject(plan, restorePlanFields, '恢复计划字段缺失或包含未登记内容')
  if (!Array.isArray(plan.databases) || plan.databases.length === 0)
    throw new Error('恢复计划没有登记数据库目标')
  const logicalTargets = new Set<string>()
  const physicalTargets = new Set<string>()
  const databases = plan.databases.map((database: unknown) => {
    exactObject(database, databaseFields, '恢复数据库目标字段缺失或包含未登记内容')
    if (databaseFields.some((field) => typeof database[field] !== 'string' || !database[field]))
      throw new Error('恢复数据库目标身份不完整')
    const physical = `${database.server_uuid}\0${(database.database as string).toLowerCase()}`
    const target = database.target_key as string
    if (logicalTargets.has(target) || physicalTargets.has(physical))
      throw new Error('恢复计划包含重复逻辑或物理数据库目标')
    logicalTargets.add(target)
    physicalTargets.add(physical)
    return Object.fromEntries(databaseFields.map((field) => [field, database[field]]))
  })
  const normalized = Object.fromEntries(
    restorePlanFields.map((field) => [field, field === 'databases' ? databases : plan[field]]),
  )
  return sha256(Buffer.from(JSON.stringify(normalized)))
}

export function restoreProofBindings(bytes: Uint8Array): RestoreProofBinding {
  const bindings = parseEvidence(bytes, '恢复绑定收据')
  const record = bindings.record as Record<string, unknown> | null | undefined
  const manifest = bindings.manifest as Record<string, unknown> | null | undefined
  const plan = record?.plan as Record<string, unknown> | null | undefined
  if (
    record?.status !== 'data_verified' ||
    !isRestoreIdentifier(plan?.id) ||
    !isRestoreIdentifier(plan?.backup_id) ||
    !isResourceScopeId(plan?.scope_id) ||
    !isResourceScopeId(manifest?.scope_id) ||
    !/^[a-f0-9]{40}$/u.test(plan?.frontend_sha as string) ||
    !/^[a-f0-9]{40}$/u.test(manifest?.source_sha as string) ||
    plan.backup_id !== manifest?.id ||
    plan.scope_id === manifest.scope_id ||
    plan.object_prefix !== `${plan.scope_id}/` ||
    record.plan_hash !== restorePlanDigest(plan)
  )
    throw new Error('恢复业务验收必须绑定同一数据校验、备份、隔离目标与精确源码')
  return { bindings, record: record as RestoreBoundRecord, manifest }
}

export function verifiedRuntime(
  bytes: Uint8Array,
  verifiedDigest: string,
  bindingsBytes: Uint8Array,
  targetPlanBytes: Uint8Array,
  frontendEndpoint: string,
  record: RestoreBoundRecord,
  manifest: Record<string, unknown>,
) {
  const expected = restoreRuntimeBinding({
    record,
    manifest,
    targetPlanBytes,
    frontendEndpoint,
  })
  return verifyRestoreRuntimeReceipt({
    bytes,
    verifiedDigest,
    bindingsBytes,
    expected,
  })
}

export function sourceDescriptor(root: string, sha: string, label: string) {
  if (typeof root !== 'string' || !isAbsolute(root) || !/^[a-f0-9]{40}$/u.test(sha))
    throw new Error(`恢复业务验收缺少精确${label}源码`)
  return { root, sha }
}

export function documentDescriptor(
  path: string,
  bytes: Uint8Array,
  digest: string,
  label: string,
): RestoreFileDescriptor {
  if (
    typeof path !== 'string' ||
    !isAbsolute(path) ||
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength === 0 ||
    !/^[a-f0-9]{64}$/u.test(digest)
  )
    throw new Error(`恢复业务验收缺少精确${label}`)
  return { path, bytes: bytes.byteLength, sha256: digest }
}

export function registeredDocumentDescriptor(
  value: unknown,
  label: string,
): Readonly<RestoreFileDescriptor> {
  exactObject(value, ['path', 'bytes', 'sha256'], `${label}字段缺失或包含未登记内容`)
  if (
    typeof value.path !== 'string' ||
    !isAbsolute(value.path) ||
    !Number.isSafeInteger(value.bytes) ||
    (value.bytes as number) <= 0 ||
    !/^[a-f0-9]{64}$/u.test(value.sha256 as string)
  )
    throw new Error(`恢复业务验收缺少精确${label}`)
  return Object.freeze({
    path: value.path,
    bytes: value.bytes as number,
    sha256: value.sha256 as string,
  })
}
