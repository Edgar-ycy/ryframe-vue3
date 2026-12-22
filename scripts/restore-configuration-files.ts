import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { checkApplicationPath } from './application-config-paths.ts'
import { sha256 } from './build-source-inventory.ts'
import { parseJson } from './resource-render/json.ts'
import { parseRestoreAcl } from './restore-private-artifacts.ts'
import { registeredDocumentDescriptor } from './restore-proof-bindings.ts'

export function requireInput(value: unknown): asserts value {
  if (!value) throw new Error('恢复配置登记不符')
}

export function fields(value: unknown): Record<string, unknown> {
  requireInput(value && typeof value === 'object' && !Array.isArray(value))
  return value as Record<string, unknown>
}

export function parse(bytes: Buffer) {
  return fields(parseJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
}

export function absolute(file: unknown): asserts file is string {
  requireInput(
    typeof file === 'string' &&
      path.isAbsolute(file) &&
      file.trim() === file &&
      !/^[\\/]{2}|[\r\n\0]/u.test(file) &&
      !file.split(/[\\/]/u).some((part) => part === '.' || part === '..') &&
      (process.platform !== 'win32' || /^[a-z]:[\\/][^:]+$/iu.test(file)),
  )
}

export function contains(root: string, file: string) {
  absolute(file)
  const rel = path.relative(root, file)
  return !!rel && !path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..'
}

export function directory(root: unknown): string {
  absolute(root)
  checkApplicationPath(root, { directory: true, label: '配置目录' })
  return root
}

function identity(file: string) {
  const stat = lstatSync(file, { bigint: true })
  requireInput(
    stat.isFile() &&
      stat.nlink === 1n &&
      stat.ino > 0n &&
      stat.size > 0n &&
      stat.size <= 16n * 1024n * 1024n,
  )
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/')
}

// 所有已采用的登记、配置及激活文件在发布前重验，快照中只留摘要和身份。
export class RestoreInputs {
  private readonly files = new Map<string, string>()
  read(file: string) {
    absolute(file)
    checkApplicationPath(file, { label: '恢复配置输入' })
    const before = identity(file)
    const bytes = readFileSync(file)
    const fingerprint = before + '/' + sha256(bytes)
    requireInput(
      identity(file) === before && (!this.files.has(file) || this.files.get(file) === fingerprint),
    )
    this.files.set(file, fingerprint)
    return bytes
  }
  bytes(value: unknown, root: string, expectedPath?: string) {
    const descriptor = registeredDocumentDescriptor(value, '登记文件')
    requireInput(
      contains(root, descriptor.path) &&
        (!expectedPath || path.resolve(descriptor.path) === path.resolve(expectedPath)),
    )
    const bytes = this.read(descriptor.path)
    requireInput(bytes.length === descriptor.bytes && sha256(bytes) === descriptor.sha256)
    return bytes
  }
  json(value: unknown, root: string, expectedPath?: string) {
    return parse(this.bytes(value, root, expectedPath))
  }
  verify() {
    for (const file of this.files.keys()) this.read(file)
  }
}

// 工具路径仅由主控显式指定，绝不执行 JSON 里给出的文件。这里只读权限，不修复旧目录。
export function privateOwner(parent: string, tool: string) {
  directory(parent)
  const stat = lstatSync(parent, { bigint: true })
  requireInput(stat.ino > 0n)
  const prefix = [stat.dev, stat.ino].join('/') + '/'
  if (process.platform !== 'win32') {
    requireInput(
      process.getuid && stat.uid === BigInt(process.getuid()) && (stat.mode & 0o7777n) === 0o700n,
    )
    return prefix + stat.uid
  }
  const system = process.env.SystemRoot
  requireInput(system && path.isAbsolute(system))
  return (
    prefix +
    parseRestoreAcl(
      spawnSync(tool, ['__windows-acl', 'read', parent], {
        cwd: path.dirname(tool),
        env: { SystemRoot: system },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
      }),
    )
  )
}

export function unused(parent: string) {
  for (const name of ['frontend-tools.json', 'frontend-tools.json.lock', 'browser-control.json']) {
    requireInput(lstatSync(path.join(parent, name), { throwIfNoEntry: false }) === undefined)
  }
}

// 同目录私有临时文件写完并同步后再创建不可覆盖的硬链接。竞争失败只移除自己的临时名字。
export function publishPrivate(parent: string, bytes: Buffer, beforeLink: () => void) {
  const output = path.join(parent, 'frontend-tools.json')
  const pending = path.join(parent, '.frontend-tools.' + randomUUID() + '.pending')
  unused(parent)
  const handle = openSync(pending, 'wx', 0o600)
  const file = fstatSync(handle, { bigint: true })
  const mine = (name: string) => {
    const stat = lstatSync(name, { bigint: true })
    return stat.isFile() && file.ino > 0n && stat.dev === file.dev && stat.ino === file.ino
  }
  try {
    try {
      requireInput(file.ino > 0n && file.nlink === 1n)
      if (process.platform !== 'win32') requireInput((file.mode & 0o7777n) === 0o600n)
      writeFileSync(handle, bytes)
      fsyncSync(handle)
    } finally {
      closeSync(handle)
    }
    beforeLink()
    unused(parent)
    requireInput(
      mine(pending) && lstatSync(pending).nlink === 1 && readFileSync(pending).equals(bytes),
    )
    linkSync(pending, output)
  } finally {
    if (mine(pending)) unlinkSync(pending)
  }
  requireInput(mine(output) && lstatSync(output).nlink === 1 && readFileSync(output).equals(bytes))
}
