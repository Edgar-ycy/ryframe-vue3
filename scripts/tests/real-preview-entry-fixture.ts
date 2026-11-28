import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { RealBrowserEnvironment } from '../real-browser-environment.ts'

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
const environment = {
  fixture: 'core',
  port: 5199,
  runId: 'entry-fixture',
  serverMode: scenario.serverMode,
  baseURL: scenario.baseURL,
}
const fixturePorts = {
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
const fixtureGlobal = globalThis as typeof globalThis & { [key]?: typeof fixturePorts }
fixtureGlobal[key] = fixturePorts
const ports = new Map<string, readonly [string, keyof typeof fixturePorts]>([
  ['@playwright/test', ['defineConfig', 'defineConfig']],
  ['./scripts/real-browser-environment.ts', ['loadRealBrowserEnvironment', 'environment']],
  ['./scripts/restore-build.ts', ['verifyBuildReceipt', 'receipt']],
  ['./scripts/restore-scenarios.ts', ['realTestSelection', 'selection']],
])
const configURL = pathToFileURL(configFile).href
const sources = new Map<string, string>()
for (const [specifier, [name, port]] of ports) {
  const source = `export const ${name} = globalThis.${key}.${port}`
  sources.set(specifier, `data:text/javascript,${encodeURIComponent(source)}`)
}
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const source = sources.get(specifier)
    if (context.parentURL === configURL && source !== undefined)
      return { url: source, shortCircuit: true }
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
