import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  compareSourcePaths,
  exactObject,
  hex as validHex,
  type SourceInventory,
} from './build-source-inventory.ts'
import { validateSourceDomains } from './build-source-domains.ts'
import {
  validateBackendBuildSources,
  validateFrontendBuildSources,
} from './build-receipt-schema.ts'
import { isB0Authority } from './restore-b0-adapter.ts'

type FrontendExpectation = {
  authority: Parameters<typeof isB0Authority>[0]
  comparisonArm: 'b0' | 'b1'
}

const backendRoles = ['api', 'worker'] as const
const artifactFields = ['executable', 'command', 'bytes', 'sha256'] as const
const frontendFileFields = ['path', 'bytes', 'sha256'] as const
const legacyB0Frontend = {
  kind: 'restore-legacy-b0-frontend-build',
  contract: 'legacy-stable-readiness-b0-frontend-v1',
  frontendTree: '52fed4e1321ab4b4c04839a3a165c6bd1645e4b6',
}

export function verifyBackendBuild(receipt: unknown, expectedSha: string): void {
  exactObject(
    receipt,
    ['format_version', 'kind', 'sources', 'build', 'artifacts'],
    '运行产物收据内嵌后端构建字段无效',
  )
  validateBackendBuildSources(
    receipt as Parameters<typeof validateBackendBuildSources>[0],
    expectedSha,
  )
  if (
    receipt.format_version !== 2 ||
    receipt.kind !== 'restore-backend-build' ||
    !(receipt.sources as { full: SourceInventory }).full.source.snapshot.clean
  )
    throw new Error('运行产物收据内嵌后端构建字段无效')
  exactObject(receipt.artifacts, backendRoles, '运行产物收据后端产物集合无效')
  for (const role of backendRoles) {
    const artifact: unknown = receipt.artifacts[role]
    exactObject(artifact, artifactFields, `运行产物收据的 ${role} 构建产物字段无效`)
    if (
      typeof artifact.executable !== 'string' ||
      !isAbsolute(artifact.executable) ||
      !Array.isArray(artifact.command) ||
      !Number.isInteger(artifact.bytes) ||
      (artifact.bytes as number) < 0 ||
      !validHex(artifact.sha256, 64)
    )
      throw new Error(`运行产物收据的 ${role} 构建产物无效`)
  }
}

function validFrontendPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    Boolean(value) &&
    !value.startsWith('/') &&
    !value.includes('\\') &&
    value.split('/').every((part) => part && part !== '.' && part !== '..')
  )
}

function verifyLegacyB0FrontendBuild(
  receipt: unknown,
  { authority, comparisonArm }: FrontendExpectation,
): asserts receipt is { files: unknown } {
  // 工具链和旧构建配置的实际文件由原生核验器核对。
  const message = '运行产物收据内嵌 B0 前端构建没有绑定原基线'
  exactObject(receipt, ['format_version', 'kind', 'adapter', 'sources', 'build', 'files'], message)
  const { adapter, build } = receipt
  exactObject(adapter, ['contract', 'sources', 'program'], message)
  exactObject(build, ['command', 'mode', 'toolchain', 'configuration', 'identity'], message)
  const { toolchain, configuration, identity } = build
  exactObject(toolchain, ['node', 'corepack', 'pnpm', 'vite'], message)
  exactObject(configuration, ['api_origin', 'frontend_tree', 'inputs', 'dependency_state'], message)
  exactObject(identity, ['frontend_commit', 'source_file'], message)
  if (
    comparisonArm !== 'b0' ||
    !isB0Authority(authority) ||
    receipt.format_version !== 1 ||
    adapter.contract !== legacyB0Frontend.contract ||
    !isDeepStrictEqual(build.command, ['corepack', 'pnpm', 'build']) ||
    build.mode !== 'production' ||
    (toolchain.node as { version?: unknown } | null)?.version !== 'v24.15.0' ||
    (toolchain.pnpm as { version?: unknown } | null)?.version !== '11.20.0' ||
    configuration.api_origin !== 'same-origin' ||
    configuration.frontend_tree !== legacyB0Frontend.frontendTree ||
    identity.frontend_commit !== authority.frontend_sha ||
    identity.source_file !== null
  )
    throw new Error(message)
  const { full } = validateSourceDomains(receipt.sources)
  if (
    full.source.snapshot.head !== authority.frontend_sha ||
    !full.source.snapshot.clean ||
    full.source.snapshot.files.length !== 0
  )
    throw new Error(message)
}

export function verifyFrontendBuild(receipt: unknown, expected: FrontendExpectation): void {
  const legacy = (receipt as { kind?: unknown } | null)?.kind === legacyB0Frontend.kind
  const message = '运行产物收据内嵌前端构建字段无效'
  if (legacy) {
    verifyLegacyB0FrontendBuild(receipt, expected)
  } else {
    exactObject(receipt, ['format_version', 'kind', 'sources', 'build', 'files'], message)
    validateFrontendBuildSources(receipt, expected.authority.frontend_sha)
    if (receipt.format_version !== 3 || receipt.kind !== 'restore-frontend-build')
      throw new Error(message)
  }
  if (!Array.isArray(receipt.files)) throw new Error(message)
  let previous = ''
  for (const file of receipt.files as unknown[]) {
    exactObject(file, frontendFileFields, '运行产物收据前端文件字段无效')
    if (
      !validFrontendPath(file.path) ||
      (legacy && (file.path.includes('\0') || /[\r\n:]/u.test(file.path))) ||
      (previous && compareSourcePaths(file.path, previous) <= 0) ||
      !Number.isInteger(file.bytes) ||
      (file.bytes as number) < 0 ||
      !validHex(file.sha256, 64)
    )
      throw new Error('运行产物收据前端文件必须有序且包含有效摘要')
    previous = file.path
  }
}
