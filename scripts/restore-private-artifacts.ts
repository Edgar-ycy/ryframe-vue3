import { spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, opendirSync } from 'node:fs'
import path from 'node:path'
import { checkApplicationPath } from './application-config-paths.ts'
import type { BoundWorkerTool } from './worker-tool.ts'

interface AclResponse {
  status: number | null
  signal: NodeJS.Signals | null
  error?: unknown
  stdout: Uint8Array
  stderr: Uint8Array
}

const limit = 1024 * 1024
const parentPattern = /^(?:report|results)(?:\/core(?:\/(?:dev|preview))?)?$/u
const privatePattern =
  /^private-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u

function failure(stage: string): Error {
  const error = new Error(`恢复私有证据目录${stage}失败，保留现场，禁止自动重试。`)
  error.stack = `Error: ${error.message}`
  return error
}

function guarded<T>(stage: string, action: () => T): T {
  try {
    return action()
  } catch {
    throw failure(stage)
  }
}

function validSid(sid: unknown): sid is string {
  if (typeof sid !== 'string' || !/^S-1-\d{1,15}(?:-\d{1,10}){1,15}$/u.test(sid)) return false
  return sid
    .split('-')
    .slice(2)
    .every((part, index) => {
      const value = Number(part)
      return String(value) === part && value <= (index === 0 ? 0xffffffffffff : 0xffffffff)
    })
}

/** 只接受绑定 xtask 的 Windows ACL 成功收据。按 Rust 的字段顺序和末尾 LF 复核原字节。 */
export function parseRestoreAcl(output: AclResponse): string {
  return guarded('权限收据核验', () => {
    if (
      output.error !== undefined ||
      output.signal !== null ||
      output.status !== 0 ||
      output.stderr.byteLength !== 0 ||
      output.stdout.byteLength > limit
    )
      throw failure('权限命令')
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(output.stdout)
    const value: unknown = JSON.parse(text)
    if (!value || typeof value !== 'object' || !('result' in value)) throw failure('权限收据')
    const acl = value.result
    if (!acl || typeof acl !== 'object' || !('current_sid' in acl) || !('entries' in acl))
      throw failure('权限描述符')
    const sid = acl.current_sid
    if (!validSid(sid) || !Array.isArray(acl.entries)) throw failure('权限主体')
    if (!acl.entries.length || acl.entries.length > 4095) throw failure('权限项数量')
    const entries = acl.entries.map(() => ({ sid, kind: 0, rights: 0x001f01ff, flags: 3 }))
    const result = { current_sid: sid, owner_sid: sid, protected: true, entries }
    if (text !== JSON.stringify({ result, error: null }) + '\n') throw failure('权限范围')
    return sid
  })
}

function directoryIdentity(directory: string): string {
  return guarded('路径核验', () => {
    checkApplicationPath(directory, { directory: true, label: '恢复私有证据目录' })
    const stat = lstatSync(directory, { bigint: true })
    if (!stat.isDirectory() || stat.isSymbolicLink() || !stat.ino) throw failure('目录身份')
    return `${stat.dev}:${stat.ino}`
  })
}

function requireEmpty(directory: string) {
  guarded('新目录空状态核验', () => {
    const handle = opendirSync(directory)
    try {
      if (handle.readSync()) throw failure('空目录核验')
    } finally {
      handle.closeSync()
    }
  })
}

function windowsOwner(
  directory: string,
  tool: BoundWorkerTool,
  operation: 'secure-directory' | 'read',
  check: () => void,
): string {
  const stage = operation === 'read' ? '读取 Windows 权限' : '保护 Windows 新目录'
  return guarded(stage, () => {
    const systemRoot = process.env.SystemRoot
    if (!systemRoot || !path.isAbsolute(systemRoot) || !path.isAbsolute(tool.executable))
      throw failure(stage)
    tool.verifyUnchanged()
    try {
      check()
      const output = spawnSync(tool.executable, ['__windows-acl', operation, directory], {
        cwd: tool.root,
        env: { SystemRoot: systemRoot },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        timeout: 10_000,
        maxBuffer: limit,
      })
      return parseRestoreAcl(output)
    } finally {
      tool.verifyUnchanged()
    }
  })
}

function unixOwner(directory: string): string {
  return guarded('Unix 权限核验', () => {
    if (!process.getuid) throw failure('当前用户核验')
    const stat = lstatSync(directory, { bigint: true })
    if (stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o7777n) !== 0o700n)
      throw failure('Unix 私有权限核验')
    return String(stat.uid)
  })
}

function protectDirectory(root: string, tool: BoundWorkerTool, relative: string, create: boolean) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || typeof create !== 'boolean')
    throw failure('参数核验')
  // 先核对原始路径的所有分量，不能在检查链接前规约掉 ..。
  const runner = directoryIdentity(root)
  const directory = path.join(root, '.local-tests', 'playwright-real', relative)
  const parent = path.dirname(directory)
  const container = directoryIdentity(parent)
  const fresh = guarded('排他创建', () => {
    if (lstatSync(directory, { throwIfNoEntry: false })) return false
    if (!create) throw failure('目录缺失')
    mkdirSync(directory, { mode: 0o700 })
    return true
  })
  const identity = directoryIdentity(directory)
  const check = () => {
    if (
      directoryIdentity(root) !== runner ||
      directoryIdentity(parent) !== container ||
      directoryIdentity(directory) !== identity
    )
      throw failure('身份复核')
  }
  const owner = () => {
    check()
    const sid =
      process.platform === 'win32'
        ? windowsOwner(directory, tool, 'read', check)
        : unixOwner(directory)
    check()
    return sid
  }
  if (fresh) requireEmpty(directory)
  const secured =
    fresh && process.platform === 'win32'
      ? windowsOwner(directory, tool, 'secure-directory', check)
      : undefined
  const initial = owner()
  if (secured !== undefined && secured !== initial) throw failure('新目录属主复核')
  if (fresh) requireEmpty(directory)
  return () => {
    if (owner() !== initial) throw failure('属主复核')
  }
}

/** 上游提供已有的 runner/.local-tests。已有证据根只验不改。 */
export function protectRestoreArtifacts(
  root: string,
  tool: BoundWorkerTool,
  create: boolean,
): () => void {
  return protectDirectory(root, tool, '', create)
}

/** 从根向下逐级调用。Playwright 会删除并重建运行叶目录，受保护目录必须在它上层。 */
export function protectRestoreParent(
  root: string,
  tool: BoundWorkerTool,
  relative: string,
  create: boolean,
): () => void {
  if (
    typeof relative !== 'string' ||
    (!parentPattern.test(relative) && !privatePattern.test(relative))
  )
    throw failure('子目录范围核验')
  return protectDirectory(root, tool, relative, create)
}
