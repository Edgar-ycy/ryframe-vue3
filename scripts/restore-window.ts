import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, openSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readManagedJson, unchangedManagedJson } from './application-config-files.ts'
import { readBrowserControl } from './browser-control.ts'
import { validateWorkerTool, type WorkerTool } from './real-browser-environment.ts'
import type { WindowBinding } from './restore-window-owner.ts'
import { bindWorkerTool, type BoundWorkerTool } from './worker-tool.ts'

const client = fileURLToPath(new URL('./restore-window-client.ts', import.meta.url))
const label = '恢复浏览器受管窗口'
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const refused = () => new Error('恢复浏览器受管窗口核验失败，请保留证据并检查原代次与工具绑定')

function channel(root: string, parent: boolean) {
  const control = readBrowserControl(root)
  if (
    !control?.real ||
    (control.owner === process.pid) !== parent ||
    typeof control.attempt !== 'string' ||
    !/^[a-f0-9-]{36}$/u.test(control.attempt) ||
    typeof control.windowKey !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(control.windowKey)
  )
    throw refused()
  const relative = '.local-tests/playwright-real/private-' + control.attempt + '/window.json'
  return { attempt: control.attempt, owner: control.owner, key: control.windowKey, relative }
}

function identity(file: string | number) {
  const stat =
    typeof file === 'number' ? fstatSync(file, { bigint: true }) : lstatSync(file, { bigint: true })
  if (!stat.isFile() || !stat.ino || stat.nlink !== 1n || stat.size > 4096n) throw refused()
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/')
}

export function windowBytes(session: WindowBinding) {
  const { attempt, pid, binding, token, secret } = session
  if (
    typeof attempt !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(attempt) ||
    !Number.isSafeInteger(pid) ||
    pid < 1 ||
    pid > 4294967295 ||
    [binding, token, secret].some((v) => typeof v !== 'string' || !/^[0-9a-f]{64}$/u.test(v)) ||
    secret === '0'.repeat(64)
  )
    throw refused()
  return JSON.stringify({ attempt, pid, binding, token, secret })
}

function request(session: WindowBinding) {
  const { attempt, pid, binding, token, secret } = session
  const result = spawnSync(process.execPath, [client], {
    input: JSON.stringify({ attempt, pid, binding, token, secret }) + '\n',
    encoding: 'utf8',
    timeout: 40000,
    maxBuffer: 4096,
    windowsHide: true,
    stdio: 'pipe',
    env: { SystemRoot: process.env.SystemRoot },
  })
  if (
    result.error ||
    result.status !== 0 ||
    result.signal ||
    result.stdout !== 'verified\n' ||
    result.stderr !== ''
  )
    throw refused()
}

// 父控制器在创建私有目录前直接使用内存中的密钥。子进程仅从本轮受保护目录取一次。
export function windowTool(
  input: WorkerTool,
  root: string,
  parent?: WindowBinding,
): BoundWorkerTool {
  try {
    const selected = validateWorkerTool(input)
    const current = () => channel(root, !!parent)
    const initial = current()
    const file = path.resolve(root, initial.relative)
    const stamp = parent ? undefined : identity(file)
    const stored = parent ? null : readManagedJson(root, initial.relative, label)
    const session = parent ?? (stored?.value as unknown as WindowBinding | undefined)
    if (
      !session ||
      session.attempt !== initial.attempt ||
      session.binding !== selected.binding.sha256 ||
      typeof session.secret !== 'string' ||
      digest(session.secret) !== initial.key
    )
      throw refused()
    const bytes = windowBytes(session)
    if (!parent && (!stored || !stored.bytes.equals(Buffer.from(bytes)))) throw refused()
    const bindingFile = '.local-tests/frontend-origin-tool.json'
    const binding = readManagedJson(selected.root, bindingFile, label)
    if (
      !binding ||
      binding.bytes.length !== selected.binding.bytes ||
      digest(binding.bytes) !== session.binding
    )
      throw refused()
    const { executable } = binding.value as { executable: { path: string } }
    if (typeof executable.path !== 'string' || !path.isAbsolute(executable.path)) throw refused()
    function local() {
      const live = current()
      if (
        live.owner !== initial.owner ||
        live.key !== initial.key ||
        live.attempt !== initial.attempt
      )
        throw refused()
      if (!parent) {
        if (identity(file) !== stamp) throw refused()
        unchangedManagedJson(root, initial.relative, stored, label)
      }
      unchangedManagedJson(selected.root, bindingFile, binding, label)
    }
    const verifyUnchanged = () => {
      try {
        local()
        request(session)
        local()
      } catch {
        throw refused()
      }
    }
    verifyUnchanged()
    return Object.freeze({ root: selected.root, executable: executable.path, verifyUnchanged })
  } catch {
    throw refused()
  }
}

export function bindRestoreWorkerTool(input: WorkerTool) {
  return process.platform === 'win32' ? windowTool(input, process.cwd()) : bindWorkerTool(input)
}

export async function withWindowFile(
  root: string,
  directory: string,
  session: WindowBinding,
  run: () => Promise<void>,
) {
  const { relative, attempt, key } = channel(root, true)
  const file = path.resolve(root, relative)
  if (
    attempt !== session.attempt ||
    key !== digest(session.secret) ||
    path.dirname(file) !== directory
  )
    throw refused()
  const bytes = windowBytes(session)
  const fd = openSync(file, 'wx', 0o600)
  let stamp: string
  try {
    writeFileSync(fd, bytes)
    stamp = identity(fd)
  } finally {
    closeSync(fd)
  }
  if (
    identity(file) !== stamp ||
    readManagedJson(root, relative, label)?.bytes.toString() !== bytes
  )
    throw refused()
  let failed = false
  try {
    await run()
  } catch {
    failed = true
  }
  try {
    const actual = readManagedJson(root, relative, label)
    if (!actual || actual.bytes.toString() !== bytes || identity(file) !== stamp) throw refused()
    unlinkSync(file)
  } catch {
    throw new Error(failed ? '恢复运行和窗口交接文件收口均失败' : '恢复窗口交接文件收口失败')
  }
  if (failed) throw new Error('恢复运行失败，已收回窗口交接文件，禁止重放')
}
