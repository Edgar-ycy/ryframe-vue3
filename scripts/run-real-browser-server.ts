import { isAbsolute, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { InlineConfig, PreviewServer, ViteDevServer } from 'vite'
import type { startDelayProxy } from './browser-delay-proxy.ts'
import type { createStaticResponseAudit } from './browser-static-response-audit.ts'
import {
  loadRealBrowserEnvironment,
  type RealBrowserEnvironment,
} from './real-browser-environment.ts'
import { isResourceScopeId } from './resource-scope.ts'

type ServerMode = RealBrowserEnvironment['serverMode']
type ServerEnvironment = Partial<
  Pick<
    RealBrowserEnvironment,
    'gateEndpoint' | 'fixture' | 'runId' | 'scopeId' | 'previewResponseAudit'
  >
>
type ServerOptions = {
  mode: ServerMode
  port: number
  endpoint: string
  responseAudit?: ReturnType<typeof responseAudit>
}
type PreviewHandle = {
  httpServer: Pick<PreviewServer['httpServer'], 'address' | 'listening'> & {
    close(callback: (error?: Error) => void): void
  }
}
type DevHandle = Pick<ViteDevServer, 'close'> & {
  httpServer: Pick<NonNullable<ViteDevServer['httpServer']>, 'address'> | null
  listen(): Promise<unknown>
}
type ViteHandle = { mode: 'preview'; server: PreviewHandle } | { mode: 'dev'; server: DevHandle }
type ResponseAudit = Omit<Awaited<ReturnType<typeof createStaticResponseAudit>>, 'publish'> & {
  publish(): Promise<unknown>
}
type ProxyHandle = Pick<Awaited<ReturnType<typeof startDelayProxy>>, 'origin' | 'close'>
type ServerDependencies = {
  viteApi?: {
    createServer(config: InlineConfig): Promise<DevHandle>
    preview(config: InlineConfig): Promise<PreviewHandle>
  }
  startProxy?: (options: Parameters<typeof startDelayProxy>[0]) => Promise<ProxyHandle>
  createAudit?: (options: Parameters<typeof createStaticResponseAudit>[0]) => Promise<ResponseAudit>
}

export class BrowserServerUsageError extends Error {}

function responseAudit(mode: ServerMode, environment: ServerEnvironment) {
  const { previewResponseAudit: output, runId, scopeId } = environment
  const formal =
    mode === 'preview' && environment.fixture === 'business' && typeof runId === 'string'
  if (!formal) {
    if (output !== undefined) {
      throw new BrowserServerUsageError('静态响应审计只允许用于正式 业务 preview')
    }
    return undefined
  }
  if (
    !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(runId) ||
    !isResourceScopeId(scopeId) ||
    typeof output !== 'string' ||
    output !== output.trim() ||
    /[\r\n\0]/u.test(output) ||
    !isAbsolute(output)
  ) {
    throw new BrowserServerUsageError('正式 业务 preview 缺少有效的静态响应审计绑定')
  }
  return Object.freeze({ output: resolve(output), runId, scopeId })
}

export function parseBrowserServerArguments(
  argv: unknown,
  environment?: ServerEnvironment | null,
): Readonly<ServerOptions> {
  if (
    !Array.isArray(argv) ||
    argv.length !== 2 ||
    argv.some((value) => typeof value !== 'string')
  ) {
    throw new BrowserServerUsageError('真实浏览器服务需要模式和端口')
  }
  const [mode, rawPort] = argv as [string, string]
  if (mode !== 'dev' && mode !== 'preview') {
    throw new BrowserServerUsageError('真实浏览器服务模式必须为 dev 或 preview')
  }
  if (!/^[1-9][0-9]{0,4}$/u.test(rawPort)) {
    throw new BrowserServerUsageError('真实浏览器服务端口必须是 1 到 65535 的整数')
  }
  const port = Number(rawPort)
  if (port > 65535) throw new BrowserServerUsageError('真实浏览器服务端口超出范围')
  environment ??= loadRealBrowserEnvironment()
  const endpoint = environment.gateEndpoint
  if (
    !endpoint ||
    endpoint !== endpoint.trim() ||
    endpoint.includes('\0') ||
    /[\r\n]/u.test(endpoint) ||
    endpoint.length > 240 ||
    !isAbsolute(endpoint)
  ) {
    throw new BrowserServerUsageError('真实浏览器服务需要独立的绝对 IPC 地址')
  }
  return Object.freeze({ mode, port, endpoint, responseAudit: responseAudit(mode, environment) })
}

async function closeVite(handle: ViteHandle | undefined) {
  if (!handle) return
  if (handle.mode === 'dev') {
    await handle.server.close()
    return
  }
  const { httpServer } = handle.server
  if (!httpServer.listening) return
  await new Promise<void>((resolveClose, reject) => {
    httpServer.close((error) => (error ? reject(error) : resolveClose()))
  })
}

export async function startRealBrowserServer(
  options: Readonly<ServerOptions>,
  dependencies: ServerDependencies = {},
) {
  const viteApi = dependencies.viteApi ?? (await import('vite'))
  const startProxy =
    dependencies.startProxy ?? (await import('./browser-delay-proxy.ts')).startDelayProxy
  const createAudit = dependencies.createAudit
  const listen = { host: '127.0.0.1', port: 0, strictPort: true }
  let vite: ViteHandle | undefined
  let proxy: ProxyHandle | undefined
  let audit: ResponseAudit | undefined
  try {
    if (options.responseAudit) {
      const create =
        createAudit ??
        (await import('./browser-static-response-audit.ts')).createStaticResponseAudit
      audit = await create(options.responseAudit)
    }
    if (options.mode === 'preview') {
      vite = { mode: 'preview', server: await viteApi.preview({ preview: listen }) }
    } else {
      vite = { mode: 'dev', server: await viteApi.createServer({ server: listen }) }
      await vite.server.listen()
    }
    const address = vite.server.httpServer!.address()
    if (!address || typeof address === 'string') {
      throw new Error('Vite 没有取得真实浏览器内部监听地址')
    }
    proxy = await startProxy({
      target: `http://127.0.0.1:${address.port}`,
      port: options.port,
      endpoint: options.endpoint,
      ...(audit ? { audit } : {}),
    })
  } catch (error) {
    await proxy?.close().catch(() => undefined)
    await closeVite(vite).catch(() => undefined)
    throw error
  }
  let closing: Promise<void> | undefined
  return {
    origin: proxy.origin,
    close() {
      closing ??= (async () => {
        await proxy.close()
        await closeVite(vite)
        await audit?.publish()
      })()
      return closing
    },
  }
}

async function run() {
  const options = parseBrowserServerArguments(process.argv.slice(2))
  const server = await startRealBrowserServer(options)
  console.log(`真实浏览器代理已就绪：${server.origin}`)
  let stopping: Promise<void> | undefined
  for (const [signal, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const) {
    process.once(signal, () => {
      stopping ??= server.close().then(
        () => {
          process.exitCode = code
        },
        (error) => {
          console.error(error instanceof Error ? error.message : '真实浏览器服务关闭失败')
          process.exitCode = 1
        },
      )
    })
  }
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  run().catch((error) => {
    console.error(error instanceof Error ? error.message : '真实浏览器服务启动失败')
    process.exitCode = error instanceof BrowserServerUsageError ? 2 : 1
  })
}
