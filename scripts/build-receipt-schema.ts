import { validateSourceDomains as validateFrontendSourceDomains } from './build-source-domains.ts'
import {
  canonicalDigest,
  exactObject,
  hex,
  validateSourceInventory,
  type InventoryFile,
  type SourceInventory,
} from './build-source-inventory.ts'
import { validateBuildContext as validateFrontendBuildContext } from './build-context-schema.mjs'

const backendRoles = ['api', 'worker'] as const
type BackendRole = (typeof backendRoles)[number]

type BuildSources = { sources: unknown; build: unknown }
type BackendBuildReceipt = BuildSources & {
  artifacts?: Partial<Record<BackendRole, { command?: unknown } | null>> | null
}
type FrontendBuildReceipt = BuildSources & { format_version: unknown }

function verifyBuildSource(sources: { full: SourceInventory }, expectedSha: string): void {
  const source = sources.full.source.snapshot
  if (
    source.head !== expectedSha ||
    !hex(source.head, 40) ||
    !hex(source.patch_sha256, 64) ||
    !Array.isArray(source.files) ||
    source.clean !== true
  )
    throw new Error('运行产物收据内嵌构建未绑定精确干净源码')
}

function backendProductRoles(relative: string): BackendRole[] {
  const parts = relative.split('/')
  const first = parts[0]
  if (['tools', 'xtask', 'tests', '.github', 'architecture', 'docs', 'deploy'].includes(first))
    return []
  if (first === 'crates' && parts.length >= 3 && parts[2] === 'tests') return []
  if (parts[0] === 'crates' && parts[1] === 'ryframe-api') return ['api']
  if (parts[0] === 'crates' && parts[1] === 'ryframe-generator') return []
  if (parts[0] === 'crates' && parts[1] === 'ryframe' && parts[2] === 'src') {
    const nested = parts.slice(3)
    if (nested.length === 0) return ['api', 'worker']
    if (nested[0] === 'main.rs') return ['api']
    if (nested[0] === 'reset') return []
    if (nested[0] === 'bin') {
      return nested[1] === 'ryframe_worker.rs' || nested[1] === 'ryframe_worker' ? ['worker'] : []
    }
    return ['api', 'worker']
  }
  if (parts[0] === 'crates' && parts[1] === 'ryframe') return ['api', 'worker']
  if (first === 'crates') return ['api', 'worker']
  if (['.cargo', 'vendor', 'catalog', 'config', 'locales', 'sql'].includes(first))
    return ['api', 'worker']
  if (first === 'openapi') return ['api']
  if (['Cargo.lock', 'Cargo.toml', 'rust-toolchain.toml'].includes(relative))
    return ['api', 'worker']
  if (
    [
      'CHANGELOG.md',
      'CHANGELOG.en.md',
      'LICENSE',
      'README.md',
      'README.en.md',
      '.dockerignore',
      '.editorconfig',
      '.gitattributes',
      '.gitignore',
      'deny.toml',
      'rustfmt.toml',
    ].includes(relative)
  )
    return []
  return ['api', 'worker']
}

function backendTool(relative: string): boolean {
  const parts = relative.split('/')
  return (
    ['tools', 'xtask', 'tests', '.github', 'architecture'].includes(parts[0]) ||
    relative === 'scripts/requirements-ci.txt' ||
    (parts[0] === 'crates' && parts.length >= 3 && parts[2] === 'tests') ||
    ['deny.toml', 'rustfmt.toml'].includes(relative)
  )
}

function sourceGroup(files: readonly InventoryFile[], selected: string[]) {
  const byPath = new Map(files.map((item) => [item.path, item] as const))
  return {
    sha256: canonicalDigest(selected.map((relative) => byPath.get(relative))),
    files: selected,
  }
}

export function backendSourceDomains(value: unknown) {
  const inventory = validateSourceInventory(value)
  const roles: Record<BackendRole, string[]> = { api: [], worker: [] }
  const tools: string[] = []
  for (const file of inventory.files) {
    for (const role of backendProductRoles(file.path)) roles[role].push(file.path)
    if (backendTool(file.path)) tools.push(file.path)
  }
  return {
    product: {
      api: sourceGroup(inventory.files, roles.api),
      worker: sourceGroup(inventory.files, roles.worker),
    },
    tools: sourceGroup(inventory.files, tools),
    full: structuredClone(inventory),
  }
}

function validateBackendSourceDomains(value: unknown): ReturnType<typeof backendSourceDomains> {
  exactObject(value, ['product', 'tools', 'full'], '后端构建来源分域字段无效')
  exactObject(value.product, backendRoles, '后端产品来源角色无效')
  const expected = backendSourceDomains(validateSourceInventory(value.full))
  if (canonicalDigest(value) !== canonicalDigest(expected)) {
    throw new Error('后端构建来源分域与完整清单不一致')
  }
  return value as ReturnType<typeof backendSourceDomains>
}

function backendCommand(role: BackendRole, jobs: string): string[] {
  const [feature, name] = role === 'api' ? ['bin-api', 'ryframe'] : ['bin-worker', 'ryframe-worker']
  return [
    'cargo',
    'build',
    '--locked',
    '-p',
    'ryframe',
    '--no-default-features',
    '--features',
    feature,
    '--bin',
    name,
    '--jobs',
    jobs,
    '--message-format=json',
  ]
}

function validateBuildEnvironment(value: unknown): void {
  exactObject(value, ['variables', 'sha256'], '后端构建环境摘要无效')
  if (
    !Array.isArray(value.variables) ||
    JSON.stringify(value.variables) !==
      JSON.stringify([...new Set<unknown>(value.variables)].sort()) ||
    !value.variables.every((name: unknown) => typeof name === 'string' && name) ||
    !hex(value.sha256, 64)
  )
    throw new Error('后端构建环境摘要无效')
}

function validateBackendBuildContext(value: unknown): Record<BackendRole, unknown> {
  exactObject(
    value,
    ['commands', 'profile', 'target', 'jobs', 'toolchain', 'environment'],
    '后端构建上下文字段无效',
  )
  exactObject(value.commands, backendRoles, '后端构建命令字段无效')
  exactObject(value.toolchain, ['cargo', 'rustc'], '后端构建工具链字段无效')
  const { jobs } = value
  const jobCount = Number(jobs)
  if (
    typeof jobs !== 'string' ||
    jobCount < 1 ||
    jobCount > 64 ||
    String(jobCount) !== jobs ||
    !Number.isInteger(jobCount)
  )
    throw new Error('后端构建 jobs 必须是 1 到 64 的规范整数文本')
  if (
    JSON.stringify(value.commands.api) !== JSON.stringify(backendCommand('api', jobs)) ||
    JSON.stringify(value.commands.worker) !== JSON.stringify(backendCommand('worker', jobs)) ||
    value.profile !== 'dev' ||
    typeof value.target !== 'string' ||
    !value.target ||
    !Object.values(value.toolchain).every((item) => typeof item === 'string' && item)
  )
    throw new Error('后端构建命令或工具链上下文无效')
  validateBuildEnvironment(value.environment)
  return value.commands
}

export function validateBackendBuildSources(
  receipt: BackendBuildReceipt,
  expectedSha: string,
): void {
  const sources = validateBackendSourceDomains(receipt.sources)
  verifyBuildSource(sources, expectedSha)
  const commands = validateBackendBuildContext(receipt.build)
  for (const role of backendRoles) {
    if (JSON.stringify(receipt.artifacts?.[role]?.command) !== JSON.stringify(commands[role]))
      throw new Error('后端构建产物命令必须与构建上下文一致')
  }
}

export function validateFrontendBuildSources(
  receipt: FrontendBuildReceipt,
  expectedSha: string,
): void {
  const sources = validateFrontendSourceDomains(receipt.sources)
  verifyBuildSource(sources, expectedSha)
  const build = validateFrontendBuildContext(receipt.build)
  if (receipt.format_version !== 3 || build.identity.frontend_commit !== expectedSha) {
    throw new Error('前端构建格式或身份与声明来源不一致')
  }
}
