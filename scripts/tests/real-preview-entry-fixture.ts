import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { RealBrowserEnvironment } from '../real-browser-environment.ts'
import type { RealPreviewPorts } from './real-preview-ports-fixture.ts'

// 仅替换配置的外部端口；实际 TS 配置与 node:fs 均由 Node 原样加载。
const [configFile, root] = process.argv.slice(2)
if (!path.isAbsolute(configFile) || !path.isAbsolute(root) || process.cwd() !== root)
  throw new Error('配置和夹具必须使用绝对路径，并在独占夹具目录运行')
let input = ''
for await (const chunk of process.stdin) input += chunk
const scenario: Pick<RealBrowserEnvironment, 'serverMode' | 'baseURL'> & {
  environmentError?: boolean
  receiptError?: string
} = JSON.parse(input)
const directories = () => ({
  report: existsSync(path.join(root, '.local-tests/playwright-real/report')),
  results: existsSync(path.join(root, '.local-tests/playwright-real/results')),
})
const trace: { port: string; args: unknown[]; directories: ReturnType<typeof directories> }[] = []
const record = (port: string, args: unknown[]) =>
  trace.push({ port, args, directories: directories() })
const environment: ReturnType<RealPreviewPorts['environment']> = {
  fixture: 'core',
  port: 5199,
  runId: 'entry-fixture',
  serverMode: scenario.serverMode,
  baseURL: scenario.baseURL,
}
const fixturePorts: RealPreviewPorts = {
  environment() {
    record('environment', [])
    if (scenario.environmentError) throw new Error('fixture: invalid environment')
    return environment
  },
  receipt(...args: unknown[]) {
    record('receipt', args)
    if (scenario.receiptError) throw new Error(`fixture: ${scenario.receiptError} receipt`)
  },
  selection(...args: unknown[]) {
    record('selection', args)
    return { selection: {} }
  },
  defineConfig(config: unknown) {
    record('defineConfig', [])
    return config
  },
}
const key = '__realPreviewEntryPorts'
const fixtureGlobal = globalThis as typeof globalThis & { [key]?: RealPreviewPorts }
fixtureGlobal[key] = fixturePorts
const ports = new Set([
  '@playwright/test',
  './scripts/real-browser-environment.ts',
  './scripts/restore-build.ts',
  './scripts/restore-scenarios.ts',
])
const configURL = pathToFileURL(configFile).href
const portsURL = new URL('./real-preview-ports-fixture.ts', import.meta.url).href
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === configURL && ports.has(specifier))
      return { url: portsURL, shortCircuit: true }
    return nextResolve(specifier, context)
  },
})
let config: unknown
let error: string | undefined
try {
  config = (await import(configURL)).default
} catch (caught) {
  error = (caught as Error).message
} finally {
  hooks.deregister()
  delete fixtureGlobal[key]
}
process.stdout.write(JSON.stringify({ trace, config, error, directories: directories() }) + '\n')
