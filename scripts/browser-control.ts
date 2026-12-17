import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { readManagedJson } from './application-config-files.ts'
import { checkApplicationPath } from './application-config-paths.ts'
import { loadToolInputs, toolObject } from './tool-inputs.ts'

const relative = '.local-tests/browser-control.json'

type BrowserAttempt = string | readonly unknown[]

type BrowserControl = Record<string, unknown> & {
  owner: number
  real: boolean
  attempt: BrowserAttempt
  overrides: { fixture?: unknown; serverMode?: unknown; gateEndpoint?: unknown }
}

type BrowserControlOptions = { real?: boolean; fixture?: string; server?: string }

function validAttempt(value: unknown): value is BrowserAttempt {
  // 原控制文件允许按字符串形式匹配，并保留 JSON 中的原值。
  return (
    /^[a-f0-9-]{36}$/u.test(String(value)) && (typeof value === 'string' || Array.isArray(value))
  )
}

function validateControl(value: Record<string, unknown>): asserts value is BrowserControl {
  const { owner, real, attempt } = value
  if (
    typeof owner !== 'number' ||
    !Number.isSafeInteger(owner) ||
    owner < 1 ||
    typeof real !== 'boolean' ||
    !validAttempt(attempt)
  )
    throw new Error('浏览器运行控制文件无效')
  toolObject(value.overrides, ['fixture', 'serverMode', 'gateEndpoint'], '浏览器运行参数')
}

export function readBrowserControl(root: string): BrowserControl | undefined {
  const input = readManagedJson(root, relative, '浏览器运行控制文件')
  if (!input) return undefined
  const value = toolObject(
    input.value,
    ['owner', 'real', 'attempt', 'overrides', 'tools', 'windowKey'],
    '浏览器运行控制文件',
  )
  validateControl(value)
  if (JSON.stringify(value.tools) !== JSON.stringify(loadToolInputs(root).files))
    throw new Error('浏览器工具配置在运行期间漂移')
  try {
    process.kill(value.owner, 0)
  } catch {
    throw new Error('浏览器运行控制器已退出；请核查遗留控制文件')
  }
  return value
}

/** 固定运行目录单控制器；独占创建，失败或退出仅清理本次文件。 */
export function createBrowserControl(
  root: string,
  options: BrowserControlOptions,
  windowKey?: string,
): () => void {
  const selected = loadToolInputs(root)
  checkApplicationPath(root, { directory: true, label: '前端根目录' })
  const directory = path.join(root, '.local-tests')
  fs.mkdirSync(directory, { recursive: true })
  checkApplicationPath(directory, { directory: true, label: '浏览器运行目录' })
  const attempt = randomUUID()
  const overrides: { fixture?: string; serverMode?: string; gateEndpoint?: string } = {
    ...(options.fixture ? { fixture: options.fixture } : {}),
    ...(options.server ? { serverMode: options.server } : {}),
  }
  const realBrowser = selected.value.real_browser
  const usesExternalEndpoint =
    typeof realBrowser === 'object' &&
    realBrowser !== null &&
    (('baseURL' in realBrowser && realBrowser.baseURL) ||
      ('gateEndpoint' in realBrowser && realBrowser.gateEndpoint))
  if (options.real && !usesExternalEndpoint)
    overrides.gateEndpoint =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\ryframe-browser-${attempt}`
        : path.join(directory, `browser-${attempt}.sock`)
  const file = path.join(root, relative)
  const tools = selected.files
  const bytes = JSON.stringify({
    tools,
    windowKey,
    owner: process.pid,
    real: Boolean(options.real),
    attempt,
    overrides,
  })
  try {
    fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 })
  } catch {
    throw new Error('无法独占创建浏览器运行控制文件；请核查已有任务与路径')
  }
  return () => {
    const current = readManagedJson(root, relative, '浏览器运行控制文件')
    if (!current || current.bytes.toString() !== bytes)
      throw new Error('浏览器运行控制文件发生变化，拒绝清理')
    fs.unlinkSync(file)
  }
}
