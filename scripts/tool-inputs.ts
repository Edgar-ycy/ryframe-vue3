import path from 'node:path'
import { readManagedJson, unchangedManagedJson } from './application-config-files.ts'

const inputs = ['config/tools.json', '.local-tests/frontend-tools.json']
const fields = new Set(['application_config_dir', 'api_contract', 'real_browser', 'browser_smoke'])

export function bundledCorepackPath(
  nodeExecutable = process.execPath,
  platform: NodeJS.Platform = process.platform,
): string {
  const windows = platform === 'win32'
  const paths = windows ? path.win32 : path.posix
  return paths.join(
    paths.dirname(nodeExecutable),
    windows ? 'node_modules' : '../lib/node_modules',
    'corepack/dist/corepack.js',
  )
}

export function loadToolInputs(root: string): {
  value: Record<string, unknown>
  files: { path: string; sha256: string }[]
} {
  const before = inputs.map((file) => readManagedJson(root, file, `前端工具配置 ${file}`))
  const selected = before.filter((input) => input !== null)
  const value: Record<string, unknown> = {}
  for (const input of selected) {
    if (
      !input.value ||
      typeof input.value !== 'object' ||
      Array.isArray(input.value) ||
      Object.keys(input.value).some((key) => !fields.has(key))
    ) {
      throw new Error('前端工具配置字段无效；请核对工具配置结构')
    }
    if (input.source.path === 'config/tools.json' && Object.hasOwn(input.value, 'real_browser')) {
      toolObject(
        input.value.real_browser,
        [],
        'config/tools.json 的 real_browser 只允许空对象，请移除公共文件中的该节并使用私有维护配置；',
      )
    }
    Object.assign(value, input.value)
  }
  inputs.forEach((file, index) =>
    unchangedManagedJson(root, file, before[index], `前端工具配置 ${file}`),
  )
  return { value, files: selected.map((input) => input.source) }
}

export function toolObject(
  value: unknown,
  allowed: readonly string[],
  label: string,
): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !allowed.includes(key))
  ) {
    throw new Error(`${label}字段无效；请核对配置结构`)
  }
  return value as Record<string, unknown>
}

export function toolProcessEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(environment).filter(([name]) => {
      const key = name.toUpperCase()
      return (
        key === 'APP_ENV' ||
        (!key.startsWith('RYFRAME_') && !key.startsWith('APP_') && key !== 'PLAYWRIGHT_CHANNEL')
      )
    }),
  )
}
