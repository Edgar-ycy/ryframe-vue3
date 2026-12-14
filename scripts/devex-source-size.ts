import { execFileSync } from 'node:child_process'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import type * as TypeScript from 'typescript'
import process from 'node:process'
import { TextDecoder } from 'node:util'

import {
  generatedResources,
  ownershipPath,
  typescript,
  validateOpenapiOwnership,
  viteDeclarations,
} from './devex-source-ownership.ts'

const oldScanExcluded = new Set([
  '.git',
  '.github',
  '.local-tests',
  'coverage',
  'dist',
  'node_modules',
  'openapi',
])
const groupNames = ['vue', 'typescript', 'scss', 'mjs', 'markdown'] as const
type Group = (typeof groupNames)[number]
type Summary = { files: number; max_lines: number; max_paths: string[] }

const newline = /\r\n|\r|\n/u
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const gitEnvironment = { ...process.env }
for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) {
  delete gitEnvironment[key]
}

function git(root: string, ...args: string[]): Buffer {
  return execFileSync('git', ['--no-optional-locks', '-C', root, ...args], {
    env: gitEnvironment,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

function safePart(part: string): boolean {
  return Boolean(part) && part !== '.' && part !== '..' && !/[\\:\p{Cc}]/u.test(part)
}

function inspect(file: string, directory: boolean, label: string) {
  const stat = lstatSync(file, { bigint: true })
  if (
    stat.isSymbolicLink() ||
    (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) ||
    !samePath(realpathSync.native(file), file)
  ) {
    throw new Error(`源码路径必须是原位置的普通${directory ? '目录' : '文件'}：${label}`)
  }
  return stat
}

function gitRoot(raw: string | undefined): string {
  if (!raw || !path.isAbsolute(raw) || /[\p{Cc}]/u.test(raw)) {
    throw new Error('用法：node scripts/devex-source-size.ts --root <绝对前端 Git 根>')
  }
  const { root: anchor } = path.parse(raw)
  const parts = raw
    .slice(anchor.length)
    .split(process.platform === 'win32' ? /[\\/]/u : '/')
    .filter(Boolean)
  if (!parts.every(safePart)) throw new Error('前端 Git 根包含无效路径分量')
  let current = path.normalize(anchor)
  inspect(current, true, current)
  for (const part of parts) {
    current = path.join(current, part)
    inspect(current, true, current)
  }
  const top = utf8.decode(git(current, 'rev-parse', '--show-toplevel')).replace(/\r?\n$/u, '')
  if (!samePath(path.normalize(top), current)) throw new Error('必须指定实际的前端 Git 根目录')
  return current
}

function trackedPaths(root: string): Set<string> {
  const records = utf8.decode(git(root, 'ls-files', '--stage', '-z')).split('\0')
  if (records.pop() !== '') throw new Error('Git 源码清单缺少结束标记')
  const keys = new Set<string>()
  return new Set(
    records.map((record) => {
      const match = /^(100644|100755) [0-9a-f]+ 0\t(.+)$/u.exec(record)
      const relative = match?.[2]
      if (!relative || !relative.split('/').every(safePart)) {
        throw new Error(
          `Git 源码清单包含无效路径、链接或未合并文件：${record.split('\t')[1] ?? ''}`,
        )
      }
      const key = process.platform === 'win32' ? relative.toLowerCase() : relative
      if (keys.has(key)) throw new Error(`Git 源码清单包含重复路径：${relative}`)
      keys.add(key)
      return relative
    }),
  )
}

function readSource(root: string, relative: string): string {
  const parts = relative.split('/')
  let current = root
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part)
    inspect(current, true, relative)
  }
  const file = path.join(current, parts.at(-1)!)
  const before = inspect(file, false, relative)
  const descriptor = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const opened = fstatSync(descriptor, { bigint: true })
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== 1n) {
      throw new Error(`源码文件在读取前发生替换：${relative}`)
    }
    return utf8.decode(readFileSync(descriptor))
  } finally {
    closeSync(descriptor)
  }
}

function openapiOwnership(root: string, tracked: ReadonlySet<string>): Set<string> {
  if (!tracked.has(ownershipPath)) throw new Error(`缺少 Git 管理的 OpenAPI 归属：${ownershipPath}`)
  const value: unknown = JSON.parse(readSource(root, ownershipPath))
  const { generator, files } = validateOpenapiOwnership(value, tracked)
  readSource(root, generator)
  return new Set(files)
}

function translationData(file: string, source: string): boolean {
  const ts = createRequire(import.meta.url)('typescript') as typeof TypeScript
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest)
  const constants = new Set<string>()
  function data(node: TypeScript.Expression): boolean {
    if (ts.isAsExpression(node)) return node.type.getText(tree) === 'const' && data(node.expression)
    if (ts.isIdentifier(node)) return constants.has(node.text)
    if (ts.isStringLiteralLike(node)) return true
    return (
      ts.isObjectLiteralExpression(node) &&
      node.properties.every(
        (item) =>
          ts.isPropertyAssignment(item) &&
          !ts.isComputedPropertyName(item.name) &&
          data(item.initializer),
      )
    )
  }
  // 导入聚合层仍按普通源码计数，词条只允许引用本文件先前已验证的常量。
  for (const statement of tree.statements) {
    if (
      !ts.isVariableStatement(statement) ||
      !(statement.declarationList.flags & ts.NodeFlags.Const)
    )
      return false
    for (const item of statement.declarationList.declarations) {
      if (!ts.isIdentifier(item.name) || !item.initializer || !data(item.initializer)) return false
      constants.add(item.name.text)
    }
  }
  return constants.size > 0
}

function sizeLevels(file: string, group: Group): [number, number, number] | undefined {
  if (group === 'vue') return [600, 900, 1200]
  if (group === 'scss') return [400, 600, 1000]
  if (group !== 'typescript') return
  if (/(?:^|\/)(?:tests?|__tests__|e2e)\/|\.(?:test|spec)\./u.test(file)) return [600, 1000, 1800]
  if (file.startsWith('scripts/')) return [600, 900, 1200]
  if (/(?:^|\/)(?:composables\/|use[A-Z])/u.test(file)) return [300, 450, 600]
  return [400, 600, 1000]
}

function groupFor(file: string): Group | undefined {
  if (typescript.test(file)) return 'typescript'
  const extension = path.posix.extname(file).toLowerCase()
  if (extension === '.vue') return 'vue'
  if (extension === '.scss') return 'scss'
  if (
    file
      .split('/')
      .slice(0, -1)
      .some((part) => oldScanExcluded.has(part))
  )
    return undefined
  if (extension === '.mjs') return 'mjs'
  if (extension === '.md') return 'markdown'
}

function updateSummary(summary: Summary, file: string, lines: number): void {
  summary.files += 1
  if (lines > summary.max_lines) {
    summary.max_lines = lines
    summary.max_paths = []
  }
  if (lines === summary.max_lines) summary.max_paths.push(file)
}

function scan(root: string) {
  const tracked = trackedPaths(root)
  const openapi = openapiOwnership(root, tracked)
  const resources = generatedResources(tracked, (file) => readSource(root, file))
  const vite = viteDeclarations(
    tracked.has('vite.config.ts') ? readSource(root, 'vite.config.ts') : '',
  )
  const groups = Object.fromEntries(
    groupNames.map((group): [Group, Summary] => [group, { files: 0, max_lines: 0, max_paths: [] }]),
  ) as Record<Group, Summary> & Record<string, Summary>
  const excluded = {
    openapi_typescript: 0,
    vite_typescript: 0,
    resource_typescript: 0,
    resource_vue: 0,
  }
  const violations: { path: string; lines: number; limit: number }[] = []
  for (const file of tracked) {
    const group = groupFor(file)
    if (!group) continue
    const source = readSource(root, file)
    const lines = source ? source.split(newline) : []
    if (lines.at(-1) === '') lines.pop()
    if (
      group === 'typescript' &&
      openapi.has(file) &&
      lines[1] === ' * 此文件由 OpenAPI 契约自动生成。'
    ) {
      excluded.openapi_typescript += 1
    } else if (
      vite.has(file) &&
      lines.slice(0, 10).includes(`// Generated by ${vite.get(file)![1]}`)
    ) {
      excluded.vite_typescript += 1
    } else if (resources.get(file) === source) {
      excluded[group === 'vue' ? 'resource_vue' : 'resource_typescript'] += 1
    } else {
      updateSummary(groups[group], file, lines.length)
      if (
        group === 'typescript' &&
        file.startsWith('src/i18n/catalog/') &&
        lines.length >= 400 &&
        translationData(file, source)
      )
        continue
      const levels = sizeLevels(file, group)
      if (!levels) continue
      const [hint, strong, limit] = levels
      if (lines.length > limit) {
        violations.push({ path: file, lines: lines.length, limit })
      } else if (lines.length >= hint) {
        const label = lines.length >= strong ? '强警告' : '提示'
        process.stderr.write(`${label}：${file}（${lines.length}/${limit} 行）\n`)
      }
    }
  }
  return { groups, excluded, violations }
}

try {
  const [, , option, raw, ...extra] = process.argv
  if (option !== '--root' || extra.length)
    throw new Error('用法：node scripts/devex-source-size.ts --root <绝对前端 Git 根>')
  const result = scan(gitRoot(raw))
  process.stdout.write(`${JSON.stringify(result)}\n`)
  if (result.violations.length) process.exitCode = 1
} catch (error) {
  process.stderr.write(`DevEx 前端源码规模检查失败：${(error as Error).message}\n`)
  process.exitCode = 1
}
