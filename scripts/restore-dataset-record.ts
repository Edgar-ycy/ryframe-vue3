import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { evidenceFile } from './restore-verification.mjs'

export interface RestoreLineageTenant {
  tenant_id: string
  username: string
  posts: { id: string; code: string; name: string }[]
  files: { file_path: string; bytes: number; sha256: string }[]
}

export interface RestoreDatasetLineageDocument {
  tenants: RestoreLineageTenant[]
  scale: { tenants: number; post_samples: number; business_objects: number }
  scopes: { origin_tenant_scope_id: string }
  verification: { request_interval_ms: number }
  [key: string]: unknown
}

export interface RestoreFileDescriptor {
  path: string
  bytes: number
  sha256: string
}

export interface RestoreDatasetAuthorityRecord {
  format_version: 1
  kind: 'restore-dataset-authority'
  runtime: Readonly<RestoreFileDescriptor>
  target_plan: Readonly<RestoreFileDescriptor>
  source_generation: Readonly<RestoreFileDescriptor>
  dataset_lineage: Readonly<RestoreFileDescriptor>
  target: Readonly<{ scope_id: string; api_url: string; frontend_url: string }>
  execution_backend: string
}

export interface VerifiedRestoreDatasetAuthority {
  authority: Readonly<RestoreDatasetAuthorityRecord>
  lineage: Readonly<RestoreDatasetLineageDocument>
}

export type ReadDatasetEvidence = (
  filename: string,
  label: string,
) => { path: string; bytes: Uint8Array }

export interface DatasetEvidenceFile {
  path: string
  bytes: Buffer
}

const authorityFields = [
  'format_version',
  'kind',
  'runtime',
  'target_plan',
  'source_generation',
  'dataset_lineage',
  'target',
  'execution_backend',
] as const

export function datasetDigest(bytes: string | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export function exactObject<Field extends string>(
  value: unknown,
  fields: readonly Field[],
  label: string,
): Record<Field, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).sort().join('\0') !== [...fields].sort().join('\0')
  )
    throw new Error(`${label}字段必须精确匹配当前格式`)
  return value as Record<Field, unknown>
}

export function samePath(left: string, right: string): boolean {
  const normalize = (value: string) => {
    const resolved = path.normalize(path.resolve(value))
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  return normalize(left) === normalize(right)
}

export function deepFreeze<T>(value: T): Readonly<T> {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested)
  return Object.freeze(value)
}

function descriptor(value: unknown, label: string): RestoreFileDescriptor {
  const item = exactObject(value, ['path', 'bytes', 'sha256'], label)
  if (
    typeof item.path !== 'string' ||
    !path.isAbsolute(item.path) ||
    !Number.isSafeInteger(item.bytes) ||
    (item.bytes as number) <= 0 ||
    typeof item.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(item.sha256)
  )
    throw new Error(`${label}不是有效文件描述`)
  return item as RestoreFileDescriptor
}

function evidence(bytes: unknown, label: string): Record<string, unknown> {
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength === 0 ||
    bytes.byteLength > 16 * 1024 * 1024
  )
    throw new Error(`${label}缺失或超过 16 MiB`)
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error()
    return value as Record<string, unknown>
  } catch {
    throw new Error(`${label}不是有效 UTF-8 JSON 对象`)
  }
}

export function stableFile(
  filename: string,
  label: string,
  read: ReadDatasetEvidence,
): DatasetEvidenceFile {
  const first = read(filename, label)
  const second = read(filename, label)
  if (
    !samePath(first.path, filename) ||
    !samePath(second.path, filename) ||
    !samePath(first.path, second.path) ||
    !Buffer.from(first.bytes).equals(Buffer.from(second.bytes))
  )
    throw new Error(`${label}路径不一致或读取期间发生变化`)
  return { path: first.path, bytes: Buffer.from(first.bytes) }
}

function stableDocument(value: unknown, label: string, read: ReadDatasetEvidence) {
  const expected = descriptor(value, label)
  const file = stableFile(expected.path, label, read)
  if (file.bytes.byteLength !== expected.bytes || datasetDigest(file.bytes) !== expected.sha256)
    throw new Error(`${label}与登记摘要不同`)
  return {
    descriptor: deepFreeze({
      path: file.path,
      bytes: file.bytes.byteLength,
      sha256: datasetDigest(file.bytes),
    }),
    value: deepFreeze(evidence(file.bytes, label)),
  }
}

/** 只按配置阶段冻结的权威读取 STOP 与血缘，不重新解释可变 target plan。 */
export function restoreDatasetEvidence(
  value: unknown,
  { read = evidenceFile }: { read?: ReadDatasetEvidence } = {},
): Readonly<VerifiedRestoreDatasetAuthority> {
  const authority = restoreDatasetAuthority(value)
  const generation = stableDocument(authority.source_generation, '来源 STOP 代次', read)
  const lineage = stableDocument(authority.dataset_lineage, 'C52 派生数据血缘', read)
  if (samePath(generation.descriptor.path, lineage.descriptor.path))
    throw new Error('来源 STOP 代次与 C52 派生数据血缘不能共用文件')
  return deepFreeze({
    authority: restoreDatasetAuthority({
      ...authority,
      source_generation: generation.descriptor,
      dataset_lineage: lineage.descriptor,
    }),
    // 血缘的业务样本字段仍由已有数据核验检查；此处核对原件字节和对象格式。
    lineage: lineage.value as RestoreDatasetLineageDocument,
  })
}

function target(value: unknown): RestoreDatasetAuthorityRecord['target'] {
  const selected = exactObject(value, ['scope_id', 'api_url', 'frontend_url'], '恢复数据目标')
  if (Object.values(selected).some((item) => typeof item !== 'string' || !item))
    throw new Error('恢复数据目标字段无效')
  return selected as RestoreDatasetAuthorityRecord['target']
}

/** 严格解析后端唯一 validator 返回的只读数据权威投影。 */
export function restoreDatasetAuthority(value: unknown): Readonly<RestoreDatasetAuthorityRecord> {
  const item = exactObject(value, authorityFields, '恢复数据权威')
  if (item.format_version !== 1 || item.kind !== 'restore-dataset-authority')
    throw new Error('恢复数据权威版本或类型无效')
  const executionBackend = item.execution_backend
  if (typeof executionBackend !== 'string' || !path.isAbsolute(executionBackend))
    throw new Error('恢复数据权威执行后端无效')
  return deepFreeze<RestoreDatasetAuthorityRecord>({
    format_version: 1,
    kind: 'restore-dataset-authority',
    runtime: deepFreeze(structuredClone(descriptor(item.runtime, '恢复数据运行收据'))),
    target_plan: deepFreeze(structuredClone(descriptor(item.target_plan, '恢复数据目标计划'))),
    source_generation: deepFreeze(
      structuredClone(descriptor(item.source_generation, '来源 STOP 代次')),
    ),
    dataset_lineage: deepFreeze(
      structuredClone(descriptor(item.dataset_lineage, 'C52 派生数据血缘')),
    ),
    target: deepFreeze(structuredClone(target(item.target))),
    execution_backend: executionBackend,
  })
}

export function sameDescriptor(
  actual: Readonly<RestoreFileDescriptor>,
  expected: Readonly<RestoreFileDescriptor>,
  label: string,
): void {
  if (
    !samePath(actual.path, expected.path) ||
    actual.bytes !== expected.bytes ||
    actual.sha256 !== expected.sha256
  )
    throw new Error(`${label}与本次输入或已冻结权威不一致`)
}
