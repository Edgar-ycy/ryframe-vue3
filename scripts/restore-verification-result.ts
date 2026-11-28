import path from 'node:path'
import { exactObject as requireFields, hex as validHex, sha256 } from './build-source-inventory.ts'
import {
  type RestoreDocumentDescriptor,
  type RestoreRuntimeAuthority,
  type RestoreRuntimeExpectation,
  verifyRestoreRuntimeReceipt,
} from './restore-runtime-receipt.ts'
import { parseXtaskJsonReceipt } from './xtask-receipt.ts'

type EvidenceInput = { path: string; bytes: Uint8Array }
type BuildRole = 'backend_build' | 'frontend_build' | 'launch'
type ProcessRole = 'api' | 'worker' | 'frontend'

interface RuntimeProcess {
  identity: { pid: number; started: string; executable: string }
  receipt_path: string
  receipt_sha256: string
}

type RuntimeArtifact = Omit<RestoreDocumentDescriptor, 'path'> & { executable: string }
type RuntimeReceipt = Record<string, unknown> & {
  paths: Record<
    BuildRole | 'bindings' | 'backend_product_root' | 'backend_execution_root' | 'frontend_root',
    string
  >
  digests: Record<BuildRole, string>
  processes: Record<ProcessRole, RuntimeProcess>
  backend: { artifacts: Record<'api' | 'worker', RuntimeArtifact> }
  frontend: { files: RestoreDocumentDescriptor[] }
}

interface VerificationInput {
  runtime: EvidenceInput
  binding: EvidenceInput
  expected: RestoreRuntimeExpectation
  roots: { product: string; execution: string; frontend: string }
}

const verificationFields = [
  'format_version',
  'kind',
  'status',
  'runtime_receipt_sha256',
  'bindings',
  'build_receipts',
  'restore',
  'source',
  'endpoints',
  'processes',
  'api_readiness',
  'frontend',
] as const

export function samePath(left: string, right: string): boolean {
  const normalize = (value: string) =>
    process.platform === 'win32' ? path.normalize(value).toLowerCase() : path.normalize(value)
  return normalize(left) === normalize(right)
}

function exactObject<Key extends string>(value: unknown, fields: readonly Key[], label: string) {
  requireFields(value, fields, `${label}字段必须精确匹配当前格式`)
  return value
}

function pathDigest(value: unknown, label: string) {
  const { path: filename, sha256 } = exactObject(value, ['path', 'sha256'], label)
  if (typeof filename !== 'string' || !path.isAbsolute(filename) || !validHex(sha256, 64))
    throw new Error(`${label}路径或摘要无效`)
  return { path: filename, sha256 }
}

function exactValues(value: unknown, expected: Record<string, unknown>, label: string): void {
  const result = exactObject(value, Object.keys(expected), label)
  if (Object.entries(expected).some(([field, expectedValue]) => result[field] !== expectedValue))
    throw new Error(`${label}与权威恢复上下文不一致`)
}

function artifactDescriptor(value: unknown, label: string): RestoreDocumentDescriptor {
  const result = exactObject(value, ['path', 'bytes', 'sha256'], label)
  if (
    typeof result.path !== 'string' ||
    !path.isAbsolute(result.path) ||
    !Number.isInteger(result.bytes) ||
    (result.bytes as number) < 0 ||
    !validHex(result.sha256, 64)
  )
    throw new Error(`${label}无效`)
  return result as RestoreDocumentDescriptor
}

function processObservation(
  value: unknown,
  expectedProcess: RuntimeProcess,
  expectedArtifact: RuntimeArtifact | undefined,
  label: string,
) {
  const result = exactObject(value, ['identity', 'process_receipt', 'executable'], label)
  const identity = exactObject(result.identity, ['pid', 'started', 'executable'], `${label}身份`)
  if (
    !Number.isInteger(identity.pid) ||
    (identity.pid as number) <= 1 ||
    typeof identity.started !== 'string' ||
    !identity.started ||
    typeof identity.executable !== 'string' ||
    !path.isAbsolute(identity.executable)
  )
    throw new Error(`${label}身份无效`)
  const processReceipt = pathDigest(result.process_receipt, `${label}进程收据`)
  const executable = artifactDescriptor(result.executable, `${label}可执行文件`)
  if (
    identity.pid !== expectedProcess.identity.pid ||
    identity.started !== expectedProcess.identity.started ||
    !samePath(identity.executable, expectedProcess.identity.executable) ||
    !samePath(processReceipt.path, expectedProcess.receipt_path) ||
    processReceipt.sha256 !== expectedProcess.receipt_sha256 ||
    (expectedArtifact !== undefined &&
      (!samePath(executable.path, expectedArtifact.executable) ||
        executable.bytes !== expectedArtifact.bytes ||
        executable.sha256 !== expectedArtifact.sha256)) ||
    !samePath(identity.executable, executable.path)
  )
    throw new Error(`${label}与运行收据绑定的进程或可执行文件不一致`)
  return processReceipt
}

function validFrontendFile(
  value: unknown,
  expected: RestoreDocumentDescriptor,
  previous: string,
): string {
  const file = exactObject(value, ['path', 'bytes', 'sha256'], '运行核验前端文件')
  const relative = file.path as string
  const parts = typeof relative === 'string' ? relative.split('/') : []
  if (
    parts.length === 0 ||
    parts.some((part) => !part || part === '.' || part === '..') ||
    relative.includes('\\') ||
    relative.startsWith('/') ||
    relative <= previous ||
    !Number.isInteger(file.bytes) ||
    (file.bytes as number) < 0 ||
    !validHex(file.sha256, 64) ||
    file.path !== expected.path ||
    file.bytes !== expected.bytes ||
    file.sha256 !== expected.sha256
  )
    throw new Error('运行核验前端文件必须与运行收据中的有序生产文件一致')
  return relative
}

function verificationBindings(authority: RestoreRuntimeAuthority) {
  return {
    restore: {
      id: authority.restore_id,
      backup_id: authority.backup_id,
      plan_hash: authority.plan_hash,
      scope_id: authority.scope_id,
      data_verified_at: authority.data_verified_at,
    },
    source: {
      backup_source_sha: authority.backup_source_sha,
      backend_product_sha: authority.backend_product_sha,
      backend_execution_sha: authority.backend_execution_sha,
      backend_adapter_contract: authority.backend_adapter_contract,
      frontend_sha: authority.frontend_sha,
    },
    endpoints: {
      api: authority.api_endpoint,
      worker: authority.worker_endpoint,
      frontend: authority.frontend_endpoint,
    },
  }
}

export function verificationResult(
  output: string,
  { runtime, binding, expected, roots }: VerificationInput,
): string {
  let parsed: unknown
  try {
    parsed = parseXtaskJsonReceipt(output)
  } catch {
    throw new Error('运行产物核验未返回单一 JSON 结果')
  }
  const value = exactObject(parsed, verificationFields, '运行产物核验结果')
  if (
    value.format_version !== 1 ||
    value.kind !== 'restore-runtime-verification' ||
    value.status !== 'verified' ||
    !validHex(value.runtime_receipt_sha256, 64)
  )
    throw new Error('运行产物核验未返回完整有效的 verified 结果')
  const { digest, receipt } = verifyRestoreRuntimeReceipt({
    bytes: runtime.bytes,
    verifiedDigest: value.runtime_receipt_sha256,
    bindingsBytes: binding.bytes,
    expected,
  })
  const runtimeReceipt = receipt as RuntimeReceipt
  if (
    !samePath(runtimeReceipt.paths.bindings, binding.path) ||
    !samePath(runtimeReceipt.paths.backend_product_root, roots.product) ||
    !samePath(runtimeReceipt.paths.backend_execution_root, roots.execution) ||
    !samePath(runtimeReceipt.paths.frontend_root, roots.frontend)
  )
    throw new Error('运行收据没有绑定本次核验的 bindings 或源码目录')
  const bindings = pathDigest(value.bindings, '运行产物核验 bindings')
  if (!samePath(bindings.path, binding.path) || bindings.sha256 !== sha256(binding.bytes))
    throw new Error('运行产物核验 bindings 与本次输入不一致')
  const bindingsExpected = verificationBindings(expected.authority)
  for (const field of Object.keys(bindingsExpected) as (keyof typeof bindingsExpected)[]) {
    exactValues(runtimeReceipt[field], bindingsExpected[field], `运行收据 ${field}`)
    exactValues(value[field], bindingsExpected[field], `运行核验 ${field}`)
  }

  const builds = exactObject(
    value.build_receipts,
    ['backend', 'frontend', 'launch'],
    '运行产物核验构建收据',
  )
  const backendBuild = pathDigest(builds.backend, '运行产物核验后端构建收据')
  const frontendBuild = pathDigest(builds.frontend, '运行产物核验前端构建收据')
  const launch = pathDigest(builds.launch, '运行产物核验启动收据')
  if (
    !samePath(backendBuild.path, runtimeReceipt.paths.backend_build) ||
    backendBuild.sha256 !== runtimeReceipt.digests.backend_build ||
    !samePath(frontendBuild.path, runtimeReceipt.paths.frontend_build) ||
    frontendBuild.sha256 !== runtimeReceipt.digests.frontend_build ||
    !samePath(launch.path, runtimeReceipt.paths.launch) ||
    launch.sha256 !== runtimeReceipt.digests.launch
  )
    throw new Error('运行产物核验构建收据与运行收据不一致')

  const processes = exactObject(value.processes, ['api', 'worker', 'frontend'], '运行产物核验进程')
  const processReceipts = [
    processObservation(
      processes.api,
      runtimeReceipt.processes.api,
      runtimeReceipt.backend.artifacts.api,
      'API 运行核验',
    ),
    processObservation(
      processes.worker,
      runtimeReceipt.processes.worker,
      runtimeReceipt.backend.artifacts.worker,
      'Worker 运行核验',
    ),
    processObservation(
      processes.frontend,
      runtimeReceipt.processes.frontend,
      undefined,
      '前端运行核验',
    ),
  ]
  if (
    processReceipts.some((item, index) =>
      processReceipts.slice(index + 1).some((other) => samePath(item.path, other.path)),
    )
  )
    throw new Error('运行产物核验进程收据路径重复')

  const readiness = exactObject(
    value.api_readiness,
    ['status', 'mysql', 'redis', 'object_storage'],
    '运行产物核验 API readiness',
  )
  if (
    readiness.status !== 'ready' ||
    readiness.mysql !== 'up' ||
    !['up', 'optional_degraded'].includes(readiness.redis as string) ||
    !['up', 'not_required'].includes(readiness.object_storage as string)
  )
    throw new Error('运行产物核验 API readiness 无效')

  const frontend = exactObject(
    value.frontend,
    ['build_receipt_sha256', 'files'],
    '运行产物核验前端结果',
  )
  if (
    frontend.build_receipt_sha256 !== frontendBuild.sha256 ||
    !Array.isArray(frontend.files) ||
    frontend.files.length !== runtimeReceipt.frontend.files.length
  )
    throw new Error('运行产物核验前端结果无效')
  let previous = ''
  const frontendFiles = new Set()
  for (const [index, file] of frontend.files.entries()) {
    previous = validFrontendFile(file, runtimeReceipt.frontend.files[index], previous)
    frontendFiles.add(previous)
  }
  if (!frontendFiles.has('index.html') || !frontendFiles.has('.vite/manifest.json'))
    throw new Error('运行产物核验前端结果缺少生产首页或 Vite manifest')
  return digest
}
