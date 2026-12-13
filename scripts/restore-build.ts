import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { isDeepStrictEqual } from 'node:util'
import { checkApplicationPath } from './application-config-paths.ts'
import { parseJson } from './resource-render/json.ts'
import { pathToFileURL } from 'node:url'
import { readBuildIdentity, prepareBuildIdentity } from './build-identity.ts'
import { loadFrontendConfiguration, requireSameOrigin } from './frontend-tool-config.ts'
import { validateBuildContext } from './build-context-schema.ts'
import {
  buildSourceSnapshot,
  observedExternalToolchain,
  observedToolchain,
  type BuildSourceSnapshot,
  type ToolchainObserver,
} from './build-source.ts'
import {
  captureSourceInventory,
  compareSourcePaths,
  exactObject,
  sha256,
} from './build-source-inventory.ts'
import { sourceDomains, validateSourceDomains } from './build-source-domains.ts'

export const receiptPath = '.vite/restore-build.json'

type ProductionFile = { path: string; bytes: number; sha256: string }
type BuildReceipt = BuildSourceSnapshot & {
  format_version: 3
  kind: 'restore-frontend-build'
  files: ProductionFile[]
}
type ExternalBuildOptions = {
  environment?: NodeJS.ProcessEnv
  executeBuild?: typeof executeViteBuild
  observeToolchain?: ToolchainObserver
}

class ExternalBuildUsageError extends Error {}

function viteExecutable(root: string): string {
  const packageRoot = path.join(root, 'node_modules', 'vite')
  const manifest: unknown = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8'))
  const bin =
    manifest && typeof manifest === 'object' && 'bin' in manifest ? manifest.bin : undefined
  const relative = bin && typeof bin === 'object' && 'vite' in bin ? bin.vite : bin
  if (typeof relative !== 'string' || !relative) throw new Error('目标前端缺少 Vite 构建入口')
  const executable = path.resolve(packageRoot, relative)
  const packagePath = path.relative(path.resolve(packageRoot), executable)
  if (
    packagePath === '' ||
    packagePath.startsWith('..' + path.sep) ||
    path.isAbsolute(packagePath) ||
    !lstatSync(executable).isFile()
  )
    throw new Error('目标前端的 Vite 构建入口无效')
  return executable
}

function executeViteBuild(root: string, environment: NodeJS.ProcessEnv): void {
  execFileSync(process.execPath, [viteExecutable(root), 'build'], {
    cwd: root,
    env: environment,
    stdio: 'inherit',
    windowsHide: true,
  })
}

export function productionFiles(dist: string): ProductionFile[] {
  checkApplicationPath(dist, { directory: true, label: '生产构建目录' })
  const files: ProductionFile[] = []
  function visit(directory: string): void {
    for (const name of readdirSync(directory).sort()) {
      const file = path.join(directory, name)
      const relative = path.relative(dist, file).replaceAll('\\', '/')
      const stat = lstatSync(file)
      checkApplicationPath(file, { directory: stat.isDirectory(), label: '生产构建产物' })
      if (stat.isSymbolicLink()) throw new Error('生产构建不能通过链接引用外部文件')
      if (stat.isDirectory()) visit(file)
      else if (stat.isFile() && relative !== receiptPath) {
        const bytes = readFileSync(file)
        files.push({ path: relative, bytes: bytes.length, sha256: sha256(bytes) })
      }
    }
  }
  visit(dist)
  files.sort((left, right) => compareSourcePaths(left.path, right.path))
  if (!files.some((file) => file.path === 'index.html')) throw new Error('缺少生产首页')
  if (!files.some((file) => file.path === '.vite/manifest.json'))
    throw new Error('缺少 Vite 生产 manifest')
  return files
}

function readBuildJson(raw: string, label: string): unknown {
  const file = checkApplicationPath(raw, { label })
  if (file === undefined) throw new Error('生产构建文件不存在')
  return parseJson(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file)))
}

export function verifyDistIdentity(root: string, commit: string): void {
  let value: unknown
  try {
    value = readBuildJson(`${root}/dist/build-identity.json`, '生产构建身份')
  } catch {
    throw new Error('生产构建缺少有效 build-identity.json；请重新构建')
  }
  if (
    !value ||
    typeof value !== 'object' ||
    Object.keys(value).join(',') !== 'frontend_commit' ||
    !('frontend_commit' in value) ||
    value.frontend_commit !== commit
  ) {
    throw new Error('生产构建身份与受管来源提交不一致')
  }
}

export function writeBuildReceipt(
  root: string,
  before: BuildSourceSnapshot,
  environment = process.env,
  observeToolchain?: ToolchainObserver,
): BuildReceipt {
  const after = buildSourceSnapshot(root, environment, observeToolchain)
  if (!isDeepStrictEqual(before, after)) throw new Error('构建期间源码或有效构建配置或身份发生变化')
  verifyDistIdentity(root, after.build.identity.frontend_commit)
  const receipt: BuildReceipt = {
    format_version: 3,
    kind: 'restore-frontend-build',
    sources: after.sources,
    build: after.build,
    files: productionFiles(path.join(root, 'dist')),
  }
  writeFileSync(path.join(root, 'dist', receiptPath), JSON.stringify(receipt, null, 2) + '\n', {
    flag: 'wx',
  })
  return receipt
}

/** 真实 preview 只接受当前源码、配置文件、身份和工具链对应的完整生产产物。 */
export function verifyBuildReceipt(
  root: string,
  environment = process.env,
  observeToolchain?: ToolchainObserver,
): BuildReceipt {
  let receipt: unknown
  try {
    receipt = readBuildJson(`${root}/dist/${receiptPath}`, '生产构建收据')
  } catch {
    throw new Error('真实 preview 需要有效普通文件收据；请先执行 corepack pnpm build --real')
  }
  let build: BuildSourceSnapshot['build']
  try {
    exactObject(receipt, ['format_version', 'kind', 'sources', 'build', 'files'], '字段无效')
    if (receipt.format_version !== 3 || receipt.kind !== 'restore-frontend-build')
      throw new Error('字段无效')
    validateSourceDomains(receipt.sources)
    build = validateBuildContext(receipt.build)
  } catch (error) {
    throw new Error('真实 preview 的生产构建收据无效', { cause: error })
  }
  const currentSources = sourceDomains(captureSourceInventory(root))
  const { configuration } = loadFrontendConfiguration(root, build.configuration.environment)
  if (
    !isDeepStrictEqual(receipt.sources, currentSources) ||
    !isDeepStrictEqual(build.configuration, configuration) ||
    !isDeepStrictEqual(build.identity, readBuildIdentity(root)) ||
    !isDeepStrictEqual(build.toolchain, (observeToolchain ?? observedToolchain)(root, environment))
  )
    throw new Error('真实 preview 的生产构建与当前源码、配置文件、身份或工具链不一致')
  verifyDistIdentity(root, build.identity.frontend_commit)
  if (!isDeepStrictEqual(receipt.files, productionFiles(path.join(root, 'dist')))) {
    throw new Error('真实 preview 的生产构建内容已发生变化')
  }
  // 来源与上下文已通过结构校验，产物与实际文件逐项相同。返回原收据保留字段顺序。
  return receipt as BuildReceipt
}

/** 由当前受信任工具为精确的历史或候选工作树签发同格式生产构建收据。 */
export function buildExternalReceipt(
  root: string,
  expectedHead: string,
  {
    environment = process.env,
    executeBuild = executeViteBuild,
    observeToolchain = observedExternalToolchain,
  }: ExternalBuildOptions = {},
): BuildReceipt {
  root = path.resolve(root)
  if (!/^[a-f0-9]{40}$/u.test(expectedHead)) throw new Error('目标前端提交必须是完整小写 SHA')
  const layout = '外部前端必须具备已接入的文件配置布局'
  checkApplicationPath(`${root}/vite.config.ts`, { label: layout })
  const selectScripts = () =>
    [
      ['application-config', '公开配置'],
      ['frontend-tool-config', '工具配置'],
      ['build-identity', '构建身份'],
    ].map(([name, role]) => {
      const files = [`scripts/${name}.mjs`, `scripts/${name}.ts`].filter((file) =>
        checkApplicationPath(`${root}/${file}`, { optional: true, label: layout }),
      )
      if (files.length !== 1)
        throw new Error(`外部前端必须具备唯一的${role}入口 ${name}.mjs 或 ${name}.ts`)
      return files[0]
    })
  const scripts = selectScripts()
  const output = path.join(root, 'dist', receiptPath)
  try {
    lstatSync(output)
    throw new Error('目标前端已经存在恢复构建收据，拒绝覆盖或冒充新构建')
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null | undefined)?.code !== 'ENOENT') throw error
  }
  const configuration = loadFrontendConfiguration(root, environment.APP_ENV ?? 'dev')
  requireSameOrigin(configuration)
  let tracked: string[]
  try {
    tracked = execFileSync('git', ['-C', root, 'ls-files', '--cached', '-z', '--', ...scripts], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
      .split('\0')
      .filter(Boolean)
  } catch {
    throw new Error('正式构建来源核对失败；请检查目标 Git 仓库，未写构建身份')
  }
  if (tracked.length !== scripts.length || scripts.some((file) => !tracked.includes(file)))
    throw new Error('外部前端的构建入口必须属于目标 Git 来源清单；未写构建身份')
  if (!isDeepStrictEqual(scripts, selectScripts())) throw new Error('外部前端构建入口发生漂移')
  prepareBuildIdentity(root, expectedHead)
  const before = buildSourceSnapshot(root, environment, observeToolchain)
  const snapshot = before.sources.full.source.snapshot
  if (snapshot.head !== expectedHead || !snapshot.clean) {
    throw new Error('外部恢复构建必须使用声明的精确干净前端源码')
  }
  if (
    scripts.some((entry) => !before.sources.full.files.some((file) => file.path === entry)) ||
    !isDeepStrictEqual(scripts, selectScripts())
  )
    throw new Error('外部前端的构建入口必须属于目标 Git 来源清单且未发生漂移')
  if (!isDeepStrictEqual(configuration.configuration, before.build.configuration)) {
    throw new Error('外部恢复构建执行前公开配置或工具来源发生漂移；请稳定文件后重试')
  }
  executeBuild(root, environment)
  if (!isDeepStrictEqual(scripts, selectScripts())) throw new Error('外部前端构建入口发生漂移')
  const receipt = writeBuildReceipt(root, before, environment, observeToolchain)
  verifyBuildReceipt(root, environment, observeToolchain)
  return receipt
}

function parseExternalBuild(argv: string[]): { root: string; expectedHead: string } {
  if (argv.length !== 6 || argv[0] !== 'external-build' || argv[5] !== '--write') {
    throw new ExternalBuildUsageError(
      '用法：node scripts/restore-build.ts external-build --source-root <目录> --expected-head <SHA> --write',
    )
  }
  const values = new Map([
    [argv[1], argv[2]],
    [argv[3], argv[4]],
  ])
  const root = values.get('--source-root')
  const expectedHead = values.get('--expected-head')
  if (values.size !== 2 || root === undefined || expectedHead === undefined) {
    throw new ExternalBuildUsageError('外部恢复构建参数缺失、重复或顺序无效')
  }
  return { root, expectedHead }
}

function parseVerify(argv: string[]): string {
  if (argv.length !== 3 || argv[0] !== 'verify' || argv[1] !== '--source-root') {
    throw new ExternalBuildUsageError(
      '用法：node scripts/restore-build.ts verify --source-root <目录>',
    )
  }
  return path.resolve(argv[2])
}

const isMain =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  try {
    const argv = process.argv.slice(2)
    if (argv[0] === 'verify') {
      const root = parseVerify(argv)
      verifyBuildReceipt(root)
      console.log(JSON.stringify({ receipt: path.resolve(root, 'dist', receiptPath) }))
    } else {
      const arguments_ = parseExternalBuild(argv)
      buildExternalReceipt(arguments_.root, arguments_.expectedHead)
      console.log(JSON.stringify({ receipt: path.resolve(arguments_.root, 'dist', receiptPath) }))
    }
  } catch (error) {
    const diagnostic = error as { stack?: unknown; message?: unknown } | null | undefined
    console.error(diagnostic?.stack ?? diagnostic?.message)
    process.exitCode = error instanceof ExternalBuildUsageError ? 2 : 1
  }
}
