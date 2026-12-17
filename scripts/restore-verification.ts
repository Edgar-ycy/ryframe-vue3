import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { hex as validHex } from './build-source-inventory.ts'
import { restoreProofBindings } from './restore-proof-bindings.ts'
import { inspectRestoreRuntimeReceipt, restoreRuntimeBinding } from './restore-runtime-receipt.ts'
import { samePath, verificationResult } from './restore-verification-result.ts'
import { toolProcessEnvironment } from './tool-inputs.ts'
import { invokeWorkerTool, type BoundWorkerTool } from './worker-tool.ts'

type Command = (
  program: string,
  args: string[],
  options: ExecFileSyncOptionsWithStringEncoding,
) => string

// 错误只携带本模块生成的诊断。Playwright 也会收集 stack、cause 和聚合错误。
const diagnostics = new WeakMap<object, string>()
const stages = {
  git: '恢复源码 Git 核验失败',
  runtime: '后端恢复运行核验失败',
  authority: '后端恢复数据只读预检失败',
  response: '后端恢复数据只读预检失败，未取得有效收据',
  before: '工具来源前置核验失败，未执行命令',
  after: '工具来源终检失败',
  binding: '对象验收工具绑定失败，未执行命令',
  snapshot: '导出对象快照未确认，保留现场并核对收据，禁止自动重放',
  'verify-deleted': '对象删除核验未确认，保留现场并核对收据，禁止自动重放',
  artifactResult: '对象清理验收返回了无效结果',
  artifactState: '对象清理验收返回了与操作不一致的状态',
  artifactAfter: '对象验收工具来源核验失败，保留现场并核对收据，禁止自动重放',
}

export function restoreDiagnostic(error: unknown): string | undefined {
  return error && typeof error === 'object' ? diagnostics.get(error) : undefined
}

function exitDetail(error: unknown): string {
  try {
    if (!error || typeof error !== 'object' || Array.isArray(error)) return ''
    const field = (name: string): unknown => Object.getOwnPropertyDescriptor(error, name)?.value
    const code = field('code')
    if (code === 'ETIMEDOUT') return '（超时）'
    if (code === 'ENOBUFS' || code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return '（输出超限）'
    if (field('killed') === true) return '（超时或被终止）'
    const status = field('status') ?? code
    if (typeof status === 'number' && Number.isInteger(status) && status > 0 && status < 256)
      return `（退出码 ${status}）`
  } catch {
    // 异常可能是带访问器的对象或失效的代理。
  }
  return ''
}

function diagnosticError(error: Error, message: string): Error {
  error.stack = `${error.name}: ${message}`
  diagnostics.set(error, message)
  return error
}

export function restoreCommandFailure(stage: keyof typeof stages, error?: unknown): Error {
  const message = stages[stage] + exitDetail(error)
  return diagnosticError(new Error(message), message)
}

export function combinedRestoreFailure(primary: Error, final: Error): Error {
  const first = restoreDiagnostic(primary)
  const last = restoreDiagnostic(final)
  if (!first || !last) return restoreCommandFailure('after')
  const message = `${first}。${last}`
  return diagnosticError(new AggregateError([primary, final], message, { cause: final }), message)
}

export function invokeRestoreCheck(
  stage: 'runtime' | 'authority',
  tool: BoundWorkerTool,
  args: string[],
  options: ExecFileSyncOptionsWithStringEncoding,
  execute: Command,
): string {
  let attempted = false
  let primary: Error | undefined
  try {
    return invokeWorkerTool(tool, args, { ...options, stdio: 'pipe' }, (...call) => {
      attempted = true
      try {
        return execute(...call)
      } catch (error) {
        primary = restoreCommandFailure(stage, error)
        throw primary
      }
    })
  } catch (error) {
    if (primary && primary === error) throw primary
    const failure = restoreCommandFailure(attempted ? 'after' : 'before')
    throw primary ? combinedRestoreFailure(primary, failure) : failure
  }
}

interface VerifyRuntimeInput {
  receipt: string
  bindings: string
  targetPlan: string
  backend: string
  frontend: string
  baseURL: string
  tool: BoundWorkerTool
}

function absolutePath(value: unknown, label: string): string {
  if (typeof value !== 'string' || !path.isAbsolute(value))
    throw new Error(`${label}必须使用明确绝对路径`)
  return path.resolve(value)
}

export function evidenceFile(value: unknown, label: string) {
  const resolved = absolutePath(value, label)
  const stat = lstatSync(resolved)
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0 || stat.size > 16 * 1024 * 1024)
    throw new Error(`${label}必须是 16 MiB 内的非空普通文件`)
  const canonical = realpathSync.native(resolved)
  if (!samePath(canonical, resolved)) throw new Error(`${label}不能通过链接或别名路径访问`)
  return { path: canonical, bytes: readFileSync(canonical) }
}

export function evidenceDirectory(value: unknown, label: string): string {
  const resolved = absolutePath(value, label)
  const stat = lstatSync(resolved)
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${label}必须是实际目录`)
  const canonical = realpathSync.native(resolved)
  if (!samePath(canonical, resolved)) throw new Error(`${label}不能通过链接或别名路径访问`)
  return canonical
}

/** 核验测试 runner 或产品源码使用预期提交的干净仓库根。 */
export function verifiedCheckout(
  directory: string,
  sha: string,
  label = '源码目录',
  execute: Command = execFileSync,
): string {
  const root = evidenceDirectory(directory, label)
  if (!validHex(sha, 40)) throw new Error(`${label}缺少精确提交 SHA`)
  const git = (...args: string[]) => {
    try {
      return execute('git', ['-C', root, ...args], {
        encoding: 'utf8',
        windowsHide: true,
        stdio: 'pipe',
      }).trim()
    } catch (error) {
      throw restoreCommandFailure('git', error)
    }
  }
  if (
    !samePath(realpathSync.native(git('rev-parse', '--show-toplevel')), root) ||
    git('rev-parse', 'HEAD') !== sha ||
    git('--no-optional-locks', 'status', '--porcelain', '--untracked-files=all')
  )
    throw new Error(`${label}必须是预期 SHA 的干净仓库根目录`)
  return root
}

export function verifyRuntime(
  { receipt, bindings, targetPlan, backend, frontend, baseURL, tool }: VerifyRuntimeInput,
  execute: Command = execFileSync,
  environment = process.env,
): string {
  const runtime = evidenceFile(receipt, '运行产物收据')
  const binding = evidenceFile(bindings, '恢复绑定收据')
  const target = evidenceFile(targetPlan, '恢复目标计划')
  const backendRoot = evidenceDirectory(backend, '后端源码目录')
  const frontendRoot = evidenceDirectory(frontend, '前端源码目录')
  if (typeof baseURL !== 'string' || !baseURL.trim() || baseURL !== baseURL.trim())
    throw new Error('浏览器地址不能为空或包含首尾空白')
  const { record, manifest } = restoreProofBindings(binding.bytes)
  const expected = restoreRuntimeBinding({
    record,
    manifest,
    targetPlanBytes: target.bytes,
    frontendEndpoint: baseURL,
  })
  inspectRestoreRuntimeReceipt({
    bytes: runtime.bytes,
    bindingsBytes: binding.bytes,
    expected,
  })
  const roots = {
    product: evidenceDirectory(expected.roots.source_backend, '后端产品源码目录'),
    execution: evidenceDirectory(expected.roots.execution_backend, '后端执行源码目录'),
    frontend: evidenceDirectory(expected.roots.frontend, '前端运行源码目录'),
  }
  if (!samePath(roots.frontend, frontendRoot))
    throw new Error('恢复目标计划没有绑定当前前端源码目录')
  const authority = expected.authority
  const result = invokeRestoreCheck(
    'runtime',
    tool,
    [
      'check',
      'recovery',
      'runtime',
      'verify',
      '--source-backend',
      roots.execution,
      '--source-frontend',
      roots.frontend,
      '--receipt',
      runtime.path,
      '--bindings',
      binding.path,
      ...(authority.backend_adapter_contract === null
        ? []
        : [
            '--adapter-contract',
            authority.backend_adapter_contract,
            '--product-backend',
            roots.product,
          ]),
    ],
    {
      cwd: backendRoot,
      encoding: 'utf8',
      env: toolProcessEnvironment(environment),
      windowsHide: true,
      timeout: 60_000,
      maxBuffer: 16 * 1024 * 1024,
      input: JSON.stringify(authority),
    },
    execute,
  )
  const digest = verificationResult(result, {
    runtime,
    binding,
    expected,
    roots,
  })
  const runtimeAfter = evidenceFile(runtime.path, '运行产物收据')
  const bindingAfter = evidenceFile(binding.path, '恢复绑定收据')
  const targetAfter = evidenceFile(target.path, '恢复目标计划')
  if (
    !runtime.bytes.equals(runtimeAfter.bytes) ||
    !binding.bytes.equals(bindingAfter.bytes) ||
    !target.bytes.equals(targetAfter.bytes)
  )
    throw new Error('运行产物核验期间输入收据发生变化')
  return digest
}
