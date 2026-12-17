import childProcess, { type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { readManagedJson } from './application-config-files.ts'
import { checkApplicationPath } from './application-config-paths.ts'
import { parseJson } from './resource-render/json.ts'
import type { BoundWorkerTool } from './worker-tool.ts'

export interface WindowBinding {
  readonly attempt: string
  readonly pid: number
  readonly binding: string
  readonly token: string
  readonly secret: string
}

interface TargetBinding {
  readonly backend: string
  readonly runtime: string
  readonly target: string
  readonly directory: string
}

type Identity = Omit<WindowBinding, 'secret'>
type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown }
const original = new WeakMap<Error, unknown>()
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const hex = /^[a-f0-9]{64}$/u
const reasons = new Map([
  ['binding', '首次持有失败'],
  ['binding_root', '首次持有失败（根目录）'],
  ['binding_link', '首次持有失败（链接）'],
  ['binding_path', '首次持有失败（路径）'],
  ['binding_read', '首次持有失败（读取）'],
  ['binding_size', '首次持有失败（大小）'],
  ['binding_source_set', '首次持有失败（来源集合）'],
  ['binding_identity', '首次持有失败（文件身份）'],
  ['binding_digest', '首次持有失败（摘要）'],
  ['binding_drift', '首次持有失败（原件漂移）'],
  ['binding_executable', '首次持有失败（可执行文件）'],
  ['binding_protection', '首次持有失败（保护）'],
  ['binding_compiled_snapshot', '首次持有失败（编译快照）'],
  ['binding_request', '首次持有失败（请求）'],
  ['binding_input', '首次持有失败（输入）'],
  ['binding_manifest', '首次持有失败（清单）'],
  ['target_binding', '目标绑定失败'],
  ['target_terminal', '目标完整终检失败'],
  ['target_operation_or_terminal', '目标核验或终检失败'],
  ['target_operation_and_checkpoint', '目标操作与检查点均失败'],
  ['target_authority', '恢复数据只读预检失败'],
  ['target_snapshot', '导出对象快照未确认'],
  ['target_deleted', '对象删除核验未确认'],
  ['drift', '来源漂移'],
  ['terminal', '完整终检失败'],
  ['operation_and_terminal', '核验与完整终检均失败'],
  ['identity', '身份、代次或检查计数无效'],
  ['transport_or_input', '传输或输入失败'],
])

function failure(message: string, error?: unknown) {
  const result = new Error(message + '，保留现场，禁止自动重试')
  result.stack = 'Error: ' + result.message
  original.set(result, error)
  return result
}

function targetBinding(restore: TargetBinding) {
  const { backend, runtime, target, directory } = restore
  const paths = [backend, runtime, target, directory]
  if (
    paths.some(
      (file) => typeof file !== 'string' || !path.isAbsolute(file) || /[\r\n\0]/u.test(file),
    ) ||
    new Set(paths.map((file) => path.resolve(file).toLowerCase())).size !== paths.length
  )
    throw failure('恢复窗口目标参数无效')
  return { backend, runtime, target, directory }
}

// 目标投影需调用 Git。只向 Rust 提供系统安装的 Git for Windows 入口，禁止继承搜索路径。
const invalidGit = new Error('恢复窗口 Git 路径核对未通过')
function restoreGitDirectory(tool: BoundWorkerTool) {
  try {
    const koffi: typeof import('koffi') = createRequire(import.meta.url)('koffi')
    const folder = koffi
      .load('shell32.dll')
      .func('int32_t __stdcall SHGetFolderPathW(void *, int32_t, void *, uint32_t, void *)')
    const buffer = Buffer.alloc(260 * 2)
    const programFiles = 0x26 // CSIDL_PROGRAM_FILES
    if (folder(null, programFiles, null, 0, buffer) !== 0) throw invalidGit
    const text = buffer.toString('utf16le')
    const end = text.indexOf('\0')
    const base = text.slice(0, end)
    if (end < 4 || !/^[a-z]:\\[^;\r\n"]+$/iu.test(base)) throw invalidGit
    const home = path.join(base, 'Git')
    const directory = path.join(home, 'cmd')
    const label = '恢复窗口 Git'
    checkApplicationPath(path.join(directory, 'git.exe'), { label })
    checkApplicationPath(path.join(home, 'mingw64', 'bin', 'git.exe'), { label })
    for (const dir of new Set([tool.root, path.dirname(tool.executable)])) {
      if (checkApplicationPath(path.join(dir, 'git.exe'), { label, optional: true }))
        throw invalidGit
    }
    return directory
  } catch {
    throw invalidGit
  }
}

function launch(
  tool: BoundWorkerTool,
  attempt: string,
  token: string,
  secret: string,
  restore?: TargetBinding,
) {
  const root = tool.root
  if (
    os.platform() !== 'win32' ||
    !path.isAbsolute(root) ||
    !path.isAbsolute(tool.executable) ||
    typeof attempt !== 'string' ||
    !uuid.test(attempt) ||
    typeof token !== 'string' ||
    !hex.test(token) ||
    typeof secret !== 'string' ||
    !hex.test(secret) ||
    secret === '0'.repeat(64)
  )
    throw failure('恢复来源窗口参数无效')
  const file = readManagedJson(root, '.local-tests/frontend-origin-tool.json', '工具绑定')
  if (!file || !file.bytes.length || file.bytes.length > 4 * 1024 * 1024)
    throw failure('恢复来源窗口绑定无效')
  const binding = file.source.sha256
  const open = JSON.stringify({
    attempt,
    secret,
    root,
    binding,
    bytes: file.bytes.length,
    token,
    restore: restore === undefined ? undefined : targetBinding(restore),
  })
  if (Buffer.byteLength(open) + 1 > 16_384) throw failure('恢复来源窗口输入超限')
  const env: NodeJS.ProcessEnv = { APP_ENV: 'test' }
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(?:SystemRoot|WINDIR|TEMP|TMP)$/iu.test(key)) env[key] = value
  }
  if (restore && process.platform === 'win32') env.PATH = restoreGitDirectory(tool)
  const child = childProcess.spawn(tool.executable, ['__frontend-origin', 'hold-sources'], {
    cwd: root,
    env,
    windowsHide: true,
    stdio: 'pipe',
  })
  return { child, binding, open }
}

function observe(child: ChildProcessWithoutNullStreams, identity: Identity, open: string) {
  let ready = false
  let finishing = false
  let closed = false
  let exited = false
  let pending = Buffer.alloc(0)
  let startedEarly = false
  let reason: string | undefined
  let wake!: () => void
  const first = new Promise<void>((resolve) => {
    wake = resolve
  })
  function reject(message = '管道中断或输出无效') {
    reason ??= message
    wake()
  }
  const timeout = setTimeout(() => reject('首次持有超时'), 300_000)
  const done = new Promise<void>((resolve) => {
    child.once('exit', (code, signal) => {
      exited = true
      if (!finishing || code !== 0 || signal !== null) reject('进程提前退出或异常终止')
    })
    child.once('close', (code, signal) => {
      if (
        code !== 0 ||
        signal !== null ||
        !exited ||
        !closed ||
        pending.length ||
        !child.stdin.writableFinished ||
        !child.stdout.readableEnded ||
        !child.stderr.readableEnded
      )
        reject('未取得完整终检与正常退出证明')
      wake()
      resolve()
    })
  })

  function receive(chunk: unknown) {
    if (reason) return
    if (!Buffer.isBuffer(chunk) || pending.length + chunk.length > 4096 || closed) return reject()
    if (ready && !finishing) startedEarly = true
    pending = Buffer.concat([pending, chunk])
    if (!pending.includes(10)) return
    try {
      const message = parseJson(pending.toString('utf8'))
      if (
        !message ||
        typeof message !== 'object' ||
        Array.isArray(message) ||
        !pending.equals(Buffer.from(JSON.stringify(message) + '\n'))
      )
        return reject()
      pending = Buffer.alloc(0)
      const { kind, stage, checks } = message
      if (
        kind === 'source-window-failed' &&
        typeof stage === 'string' &&
        isDeepStrictEqual(message, { kind, stage })
      )
        return reject(reasons.get(stage))
      if (startedEarly) return reject()
      if (!finishing && isDeepStrictEqual(message, { kind: 'source-window-ready', ...identity })) {
        ready = true
        wake()
      } else if (
        finishing &&
        ready &&
        typeof checks === 'number' &&
        Number.isSafeInteger(checks) &&
        checks > 0 &&
        checks <= 65_536 &&
        isDeepStrictEqual(message, { kind: 'source-window-closed', ...identity, checks })
      ) {
        closed = true
      } else reject()
    } catch {
      reject()
    }
  }
  child.stdin.on('error', () => reject())
  child.stdout.on('error', () => reject())
  child.stderr.on('error', () => reject())
  child.on('error', () => reject())
  child.stderr.on('data', () => reject())
  child.stdout.on('data', receive)
  child.stdout.once('end', () => {
    if (!closed) reject()
  })
  try {
    if (!Number.isSafeInteger(identity.pid) || identity.pid <= 0) reject()
    else child.stdin.write(open + '\n')
  } catch {
    reject()
  }
  return {
    async start() {
      await first
      clearTimeout(timeout)
      return ready && !reason && !exited && !startedEarly
    },
    async finish() {
      finishing = true
      try {
        if (!child.stdin.writable) reject()
        else child.stdin.end(ready ? 'finish\n' : '')
      } catch {
        reject()
        child.stdin.destroy()
      }
      await done
      return reason
    },
  }
}

/** 正常和异常分支共用同一次完整收口。原异常仅在进程内关联，不进入 stack 或 cause。 */
export async function withRestoreWindow<T>(
  tool: BoundWorkerTool,
  attempt: string,
  token: string,
  run: (binding: WindowBinding) => Promise<T>,
  secret: string,
  restore?: TargetBinding,
): Promise<T> {
  let window: ReturnType<typeof launch>
  try {
    window = launch(tool, attempt, token, secret, restore)
  } catch (error) {
    if (error === invalidGit) throw failure('恢复来源窗口启动失败，系统 Git 目录无效或存在同名程序')
    throw failure('恢复来源窗口启动失败', error)
  }
  const { child, binding, open } = window
  const identity = { attempt, pid: child.pid ?? 0, binding, token }
  const owner = observe(child, identity, open)
  let outcome: Outcome<T> | undefined
  if (await owner.start()) {
    try {
      outcome = { ok: true, value: await run(Object.freeze({ ...identity, secret })) }
    } catch (error) {
      outcome = { ok: false, error }
    }
  }
  let reason = await owner.finish()
  try {
    tool.verifyUnchanged()
  } catch {
    reason = (reason ? reason + '，' : '') + '工具来源漂移'
  }
  if (!outcome) throw failure('恢复来源窗口未就绪，' + (reason ?? '缺少启动证明'))
  if (!outcome.ok) {
    const post = reason ? '，窗口终检失败，' + reason : ''
    throw failure('恢复浏览器执行失败' + post, outcome.error)
  }
  if (reason) throw failure('恢复来源窗口终检失败，' + reason)
  return outcome.value
}
