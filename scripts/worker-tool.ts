import fs, { type BigIntStats } from 'node:fs'
import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { isDeepStrictEqual } from 'node:util'
import { checkApplicationPath } from './application-config-paths.ts'
import { readManagedJson, unchangedManagedJson } from './application-config-files.ts'
import { parseJson } from './resource-render/json.ts'
import { validateWorkerTool, type WorkerTool } from './real-browser-environment.ts'
import { toolProcessEnvironment } from './tool-inputs.ts'

export { parseJson as parseWorkerJson }

export interface BoundWorkerTool {
  readonly root: string
  executable: string
  verifyUnchanged: () => void
}

interface SourceDigest {
  path: string
  sha256: string
}

type ExecuteWorkerTool = (
  program: string,
  args: string[],
  options: ExecFileSyncOptionsWithStringEncoding,
) => string

const tokens = new WeakMap<BoundWorkerTool, string>()
export function boundSourceToken(tool: BoundWorkerTool): string {
  const token = tokens.get(tool)
  if (!token) throw new Error('恢复窗口缺少原生来源核验结果')
  return token
}

const bindingFile = '.local-tests/frontend-origin-tool.json'
const policyFile = 'xtask/source-inventory.json'
const bindingLimit = 4 * 1024 * 1024

function exact<Key extends string>(
  value: unknown,
  keys: readonly Key[],
): value is Record<Key, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    isDeepStrictEqual(Object.keys(value).sort(), [...keys].sort())
  )
}

function relativePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !/[\\:\0\r\n]/u.test(value) &&
    value.split('/').every((part) => !['', '.', '..'].includes(part))
  )
}

function relativePaths(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(relativePath)
}

function sourcePaths(root: string): string[] {
  const policy = readManagedJson(root, policyFile, 'Worker 来源清单规则')?.value
  if (
    !exact(policy, ['format_version', 'files', 'trees', 'excluded_directories']) ||
    policy.format_version !== 1 ||
    !relativePaths(policy.files) ||
    !relativePaths(policy.trees) ||
    !relativePaths(policy.excluded_directories) ||
    policy.excluded_directories.length !== 0
  ) {
    throw new Error('来源清单规则无效')
  }
  const found = new Set<string>()
  const walk = (relative: string) => {
    const file = path.join(root, relative)
    const info = fs.lstatSync(file)
    checkApplicationPath(file, { directory: info.isDirectory(), label: 'Worker 来源清单' })
    if (info.isDirectory()) {
      for (const name of fs.readdirSync(file)) {
        walk(`${relative}/${name}`)
      }
    } else if (info.isFile()) found.add(relative)
    else throw new Error('来源不是普通文件')
  }
  for (const relative of [...policy.files, ...policy.trees]) walk(relative)
  return [...found].sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)))
}

function snapshot(file: string, expected: string): string[] {
  if (!path.isAbsolute(file) || file.split(/[\\/]/u).includes('..')) throw new Error('绑定路径无效')
  checkApplicationPath(file, { label: 'Worker 正式工具来源' })
  const identity = (stat: BigIntStats) =>
    (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const).map((field) => String(stat[field]))
  const before = identity(fs.statSync(file, { bigint: true }))
  const descriptor = fs.openSync(file, 'r')
  const hash = createHash('sha256')
  const buffer = Buffer.alloc(64 * 1024)
  try {
    let count
    while ((count = fs.readSync(descriptor, buffer)) !== 0) hash.update(buffer.subarray(0, count))
    if (!isDeepStrictEqual(before, identity(fs.fstatSync(descriptor, { bigint: true })))) {
      throw new Error('工具读取期间身份漂移')
    }
  } finally {
    fs.closeSync(descriptor)
  }
  checkApplicationPath(file, { label: 'Worker 正式工具来源' })
  if (
    hash.digest('hex') !== expected ||
    !isDeepStrictEqual(before, identity(fs.statSync(file, { bigint: true })))
  ) {
    throw new Error('工具身份或摘要漂移')
  }
  return before
}

function sourceToken(executable: string, root: string, sources: readonly SourceDigest[]) {
  const input = JSON.stringify({ format_version: 1, root, sources })
  if (Buffer.byteLength(input) > bindingLimit) throw new Error('来源核验请求超限')
  const token = parseJson(
    execFileSync(executable, ['__frontend-origin', 'verify-sources'], {
      cwd: root,
      input,
      encoding: 'utf8',
      timeout: 60_000,
      maxBuffer: 4096,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...toolProcessEnvironment(), APP_ENV: 'test' },
    }),
  )
  if (
    !exact(token, ['format_version', 'kind', 'source_count', 'sha256']) ||
    token.format_version !== 1 ||
    token.kind !== 'frontend-origin-source-snapshot' ||
    !Number.isSafeInteger(token.source_count) ||
    token.source_count !== sources.length ||
    typeof token.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(token.sha256)
  )
    throw new Error('原生来源核验未返回完整 token')
  return token
}

function digest(item: unknown): item is SourceDigest {
  return (
    exact(item, ['path', 'sha256']) &&
    typeof item.path === 'string' &&
    typeof item.sha256 === 'string' &&
    /^[a-f0-9]{64}$/u.test(item.sha256)
  )
}

function sourceDigests(value: unknown): value is SourceDigest[] {
  if (!Array.isArray(value) || value.length === 0) return false
  const items: unknown[] = value
  if (
    !items.some(
      (item) =>
        item !== null && typeof item === 'object' && 'path' in item && item.path === policyFile,
    )
  )
    return false
  let previous: string | undefined
  for (const item of items) {
    if (
      !digest(item) ||
      !relativePath(item.path) ||
      (previous !== undefined && Buffer.compare(Buffer.from(previous), Buffer.from(item.path)) >= 0)
    )
      return false
    previous = item.path
  }
  return true
}

/** 同时核对完整来源和原生编译根；禁止 PATH 猜测、编译或旧目录回退。 */
export function bindWorkerTool(workerTool: WorkerTool): BoundWorkerTool {
  const failure = () =>
    new Error(
      'Worker 正式工具绑定无效或漂移；请由主控核对当前源码、重新构建并登记 .local-tests/frontend-origin-tool.json；保留收据，不自动重放',
    )
  try {
    const selected = validateWorkerTool(workerTool)
    const root = selected.root
    checkApplicationPath(selected.binding.path, { label: 'Worker 正式工具绑定' })
    if (fs.statSync(selected.binding.path).size > bindingLimit) throw failure()
    const binding = readManagedJson(root, bindingFile, 'Worker 正式工具绑定')
    if (
      !binding ||
      binding.bytes.length !== selected.binding.bytes ||
      createHash('sha256').update(binding.bytes).digest('hex') !== selected.binding.sha256
    )
      throw failure()
    const value = binding.value
    if (
      !exact(value, ['format_version', 'kind', 'executable', 'sources']) ||
      value.format_version !== 1 ||
      value.kind !== 'frontend-origin-tool' ||
      !digest(value.executable) ||
      !sourceDigests(value.sources)
    ) {
      throw failure()
    }
    const { executable, sources } = value
    const inputs = sources.map((item) => ({ ...item, path: path.join(root, item.path) }))
    inputs.push(executable, selected.binding)
    const expectedPaths = sources.map((item) => item.path)
    const before = inputs.map((item) => snapshot(item.path, item.sha256))
    const verifyFiles = () => {
      try {
        unchangedManagedJson(root, bindingFile, binding, 'Worker 正式工具绑定')
        if (!isDeepStrictEqual(sourcePaths(root), expectedPaths)) throw failure()
        inputs.forEach((item, index) => {
          if (!isDeepStrictEqual(before[index], snapshot(item.path, item.sha256))) throw failure()
        })
      } catch {
        throw failure()
      }
    }
    verifyFiles()
    const token = sourceToken(executable.path, root, sources)
    const verifyUnchanged = () => {
      try {
        verifyFiles()
        const after = sourceToken(executable.path, root, sources)
        if (!isDeepStrictEqual(token, after)) throw failure()
        verifyFiles()
      } catch {
        throw failure()
      }
    }
    verifyFiles()
    const tool = Object.freeze({ root, executable: executable.path, verifyUnchanged })
    tokens.set(tool, token.sha256 as string)
    return tool
  } catch {
    throw failure()
  }
}

export function invokeWorkerTool(
  tool: BoundWorkerTool,
  args: string[],
  options: ExecFileSyncOptionsWithStringEncoding,
  execute: ExecuteWorkerTool = execFileSync,
): string {
  tool.verifyUnchanged()
  try {
    return execute(tool.executable, args, options)
  } finally {
    tool.verifyUnchanged()
  }
}
