import fs, { type BigIntStats } from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { checkApplicationPath } from './application-config-paths.ts'
import { fileHash, optionalManagedFile, readManagedJson } from './application-config-files.ts'
import { createHash } from 'node:crypto'
import { Buffer } from 'node:buffer'

const configurationPaths = ['config/tools.toml', '.local-tests/tools.toml'] as const
const argumentKeys = [
  '--mode',
  '--openapi',
  '--backend-commit',
  '--backend-repository',
  '--require-pin',
] as const
const contextKeys = [
  'format_version',
  'arguments',
  'backend_root',
  'frontend_root',
  'origin_tool_binding',
  'tool_configuration',
]

type ArgumentKey = (typeof argumentKeys)[number]
type ConfigurationPath = (typeof configurationPaths)[number]
type Source = { path: string; sha256: string }
type ConsumerContext = {
  format_version: 1
  arguments: string[]
  backend_root: string
  frontend_root: string
  origin_tool_binding: Source & { bytes: number }
  tool_configuration: (Source & { path: ConfigurationPath })[]
}
type OriginDescription = {
  format_version: 1
  kind: 'frontend-origin-tool'
  executable: Source
  sources: Source[]
}
type OriginInput = Omit<OriginDescription, 'executable'> & {
  executable: { path: unknown; sha256: string }
}

function fail(field: string, reason: string): never {
  throw new Error(`消费上下文 ${field} 无效：${reason}；请重新生成并稳定受管输入后重试`)
}

function exactKeys(
  value: unknown,
  keys: readonly string[],
  field: string,
): asserts value is Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !isDeepStrictEqual(Object.keys(value).sort(), [...keys].sort())
  )
    fail(field, '字段集合不匹配')
}

function absolutePath(value: unknown, field: string, { directory = false } = {}): string {
  if (
    typeof value !== 'string' ||
    !path.isAbsolute(value) ||
    path.normalize(path.parse(value).root) !== path.parse(path.resolve(value)).root ||
    [...value].some(
      (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    ) ||
    value.split(/[\\/]/u).includes('..')
  )
    fail(field, '必须为不含 ParentDir 的绝对路径')
  return checkApplicationPath(value, { directory, label: `消费上下文 ${field}` }) as string
}

function samePath(left: string, right: string): boolean {
  const normalize = (value: string) =>
    process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value)
  return normalize(left) === normalize(right)
}

function digest(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/u.test(value)) {
    fail(field, 'sha256 必须为 64 位小写十六进制')
  }
}

function fileFact(file: string, field: string) {
  absolutePath(file, field)
  let bytes: Buffer
  try {
    bytes = fs.readFileSync(file)
  } catch {
    fail(field, '无法读取必需的普通文件')
  }
  absolutePath(file, field)
  return { bytes: bytes.length, sha256: fileHash(bytes) }
}

function consumerArguments(values: unknown): Map<ArgumentKey, string> {
  if (!Array.isArray(values) || values.length !== argumentKeys.length * 2) {
    fail('arguments', '必须恰好包含五对参数')
  }
  const items: readonly unknown[] = values
  const result = new Map<ArgumentKey, string>()
  for (let index = 0; index < items.length; index += 2) {
    const key = items[index] as ArgumentKey
    const value = items[index + 1]
    if (
      !argumentKeys.includes(key) ||
      result.has(key) ||
      typeof value !== 'string' ||
      !value ||
      /[\0\r\n]/u.test(value)
    )
      fail('arguments', '参数键、值或唯一性不匹配')
    result.set(key, value)
  }
  if (!['formal', 'candidate'].includes(result.get('--mode') as string))
    fail('arguments.mode', '模式无效')
  if (!/^[0-9a-f]{40}$/iu.test(result.get('--backend-commit') as string)) {
    fail('arguments.backend-commit', '必须为完整 Git SHA')
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(result.get('--backend-repository') as string)) {
    fail('arguments.backend-repository', '必须为 owner/repository')
  }
  if (!['true', 'false'].includes(result.get('--require-pin') as string)) {
    fail('arguments.require-pin', '必须为 true 或 false 字符串')
  }
  absolutePath(result.get('--openapi'), 'arguments.openapi')
  return result
}

function executableSnapshot(value: unknown, expected: string): string[] {
  absolutePath(value, 'origin.executable.path')
  const file = value as string
  const identity = (stat: BigIntStats) =>
    (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const).map((field) => String(stat[field]))
  let descriptor: number | undefined
  try {
    const before = identity(fs.statSync(file, { bigint: true }))
    descriptor = fs.openSync(file, 'r')
    const hash = createHash('sha256')
    const buffer = Buffer.alloc(64 * 1024)
    let count: number
    while ((count = fs.readSync(descriptor, buffer)) !== 0) hash.update(buffer.subarray(0, count))
    if (!isDeepStrictEqual(before, identity(fs.fstatSync(descriptor, { bigint: true })))) {
      fail('origin.executable', '读取期间身份漂移')
    }
    absolutePath(file, 'origin.executable.path')
    if (
      hash.digest('hex') !== expected ||
      !isDeepStrictEqual(before, identity(fs.statSync(file, { bigint: true })))
    ) {
      fail('origin.executable', '身份或摘要漂移')
    }
    return before
  } catch {
    return fail('origin.executable', '无法确认普通程序文件的身份与摘要')
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor)
  }
}

function originDescription(value: unknown): OriginInput {
  exactKeys(value, ['format_version', 'kind', 'executable', 'sources'], 'origin')
  if (value.format_version !== 1 || value.kind !== 'frontend-origin-tool') {
    fail('origin', '工具种类或版本不匹配')
  }
  exactKeys(value.executable, ['path', 'sha256'], 'origin.executable')
  digest(value.executable.sha256, 'origin.executable.sha256')
  if (!Array.isArray(value.sources) || !value.sources.length)
    fail('origin.sources', '必须为非空数组')
  const sources: readonly unknown[] = value.sources
  for (const [index, item] of sources.entries()) {
    exactKeys(item, ['path', 'sha256'], 'origin.sources')
    digest(item.sha256, 'origin.sources.sha256')
    if (
      typeof item.path !== 'string' ||
      !item.path ||
      /[\\:\0\r\n]/u.test(item.path) ||
      item.path.split('/').some((part) => ['', '.', '..'].includes(part)) ||
      (index > 0 &&
        Buffer.compare(Buffer.from((sources[index - 1] as Source).path), Buffer.from(item.path)) >=
          0)
    ) {
      fail('origin.sources', '必须为安全相对路径且按 UTF-8 字节有序、唯一')
    }
  }
  if (!(sources as Source[]).some((item) => item.path === 'xtask/source-inventory.json')) {
    fail('origin.sources', '缺少完整来源规则项')
  }
  return value as OriginInput
}

function verifyBinding(backendRoot: string, binding: unknown) {
  exactKeys(binding, ['path', 'bytes', 'sha256'], 'origin_tool_binding')
  const file = absolutePath(binding.path, 'origin_tool_binding.path')
  if (!samePath(file, path.join(backendRoot, '.local-tests/frontend-origin-tool.json'))) {
    fail('origin_tool_binding.path', '必须绑定后端固定的工具来源文件')
  }
  if (
    typeof binding.bytes !== 'number' ||
    !Number.isSafeInteger(binding.bytes) ||
    binding.bytes <= 0 ||
    binding.bytes > 4 * 1024 * 1024
  ) {
    fail('origin_tool_binding.bytes', '必须为不超过 4 MiB 的正安全整数')
  }
  digest(binding.sha256, 'origin_tool_binding.sha256')
  const input = readManagedJson(path.dirname(file), path.basename(file), '消费上下文 origin')
  if (!input || input.bytes.length !== binding.bytes || fileHash(input.bytes) !== binding.sha256) {
    fail('origin_tool_binding', '字节数或摘要漂移')
  }
  absolutePath(file, 'origin_tool_binding.path')
  const description = originDescription(input.value)
  const identity = executableSnapshot(description.executable.path, description.executable.sha256)
  // 完整来源数组保留在固定绑定中；内容、集合与编译根由父 Rust 和原生入口核验。
  return { description: description as OriginDescription, identity }
}

function verifyConfiguration(backendRoot: string, configuration: unknown) {
  if (!Array.isArray(configuration)) fail('tool_configuration', '必须为数组')
  const entries: readonly unknown[] = configuration
  for (const item of entries) {
    exactKeys(item, ['path', 'sha256'], 'tool_configuration')
    if (!configurationPaths.includes(item.path as ConfigurationPath))
      fail('tool_configuration.path', '路径不在允许集合')
    digest(item.sha256, 'tool_configuration.sha256')
  }
  const current = []
  for (const relative of configurationPaths) {
    const file = optionalManagedFile(backendRoot, relative, '消费上下文 tool_configuration')
    if (file) current.push({ path: relative, sha256: fileFact(file, 'tool_configuration').sha256 })
  }
  if (!isDeepStrictEqual(current, configuration)) {
    fail('tool_configuration', '公共、本机配置的存在性、有序集合或摘要漂移')
  }
}

function readSnapshot(file: string, frontendRoot: string) {
  absolutePath(file, 'file')
  const input = readManagedJson(path.dirname(file), path.basename(file), '消费上下文')
  if (!input) fail('file', '缺少必需文件')
  const context = input.value
  exactKeys(context, contextKeys, 'schema')
  if (context.format_version !== 1) fail('format_version', '只接受版本 1')
  absolutePath(context.backend_root, 'backend_root', { directory: true })
  const frontend = absolutePath(context.frontend_root, 'frontend_root', { directory: true })
  if (!samePath(frontend, frontendRoot)) fail('frontend_root', '必须等于当前工作目录')
  const argumentsMap = consumerArguments(context.arguments)
  const backendRoot = context.backend_root as string
  const origin = verifyBinding(backendRoot, context.origin_tool_binding)
  verifyConfiguration(backendRoot, context.tool_configuration)
  return {
    context: context as ConsumerContext,
    arguments: argumentsMap,
    sha256: fileHash(input.bytes),
    origin,
  }
}

/** 固定原始上下文摘要，并在每次任务前后重验文件、来源绑定和配置存在性集合。 */
export function readConsumerContext(
  raw: unknown,
  { frontendRoot = process.cwd() }: { frontendRoot?: string } = {},
) {
  if (typeof raw !== 'string' || !raw || raw.split(/[\\/]/u).includes('..')) {
    fail('file', '路径不得为空或包含 ParentDir')
  }
  const file = path.isAbsolute(raw) ? raw : `${process.cwd()}${path.sep}${raw}`
  const before = readSnapshot(file, frontendRoot)
  const verifyUnchanged = () => {
    const after = readSnapshot(file, frontendRoot)
    if (before.sha256 !== after.sha256) fail('file', '上下文字节摘要漂移')
    if (!isDeepStrictEqual(before.origin, after.origin)) fail('origin', '程序身份或固定描述漂移')
  }
  verifyUnchanged()
  return {
    context: before.context,
    arguments: before.arguments,
    originTool: { executable: before.origin.description.executable.path },
    verifyUnchanged,
  }
}
