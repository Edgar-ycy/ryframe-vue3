import http, { type IncomingMessage, type RequestListener, type ServerResponse } from 'node:http'
import type { Server as NetworkServer } from 'node:net'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { PreviewServer, ViteDevServer } from 'vite'

interface PreviewHarnessServerOptions {
  port: number
}

interface PreviewHarnessDependencies {
  viteApi?: Pick<typeof import('vite'), 'createServer' | 'preview'>
  createServer?: (listener: RequestListener) => http.Server
}

export class PreviewHarnessServerUsageError extends Error {}

export function parsePreviewHarnessServerArguments(
  argv: unknown,
): Readonly<PreviewHarnessServerOptions> {
  if (!Array.isArray(argv) || argv.length !== 1 || typeof argv[0] !== 'string') {
    throw new PreviewHarnessServerUsageError('生产预览测试服务需要端口')
  }
  if (!/^[1-9][0-9]{0,4}$/u.test(argv[0])) {
    throw new PreviewHarnessServerUsageError('生产预览测试服务端口必须是 1 到 65535 的整数')
  }
  const port = Number(argv[0])
  if (port > 65535) throw new PreviewHarnessServerUsageError('生产预览测试服务端口超出范围')
  return Object.freeze({ port })
}

function origin(server: Pick<NetworkServer, 'address'>, label: string): string {
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error(label + '没有取得本机监听地址')
  return 'http://127.0.0.1:' + address.port
}

export function isPreviewHarnessModulePath(pathname: string): boolean {
  return (
    pathname.startsWith('/tests/browser/support/') ||
    pathname.startsWith('/src/') ||
    pathname.startsWith('/@fs/') ||
    pathname.startsWith('/@id/') ||
    pathname.startsWith('/@vite/') ||
    pathname.startsWith('/node_modules/.pnpm/') ||
    pathname.startsWith('/node_modules/.vite/')
  )
}

function closeHttpServer(
  server: Pick<NetworkServer, 'listening' | 'close'> | undefined,
): Promise<void> {
  if (!server?.listening) return Promise.resolve()
  return new Promise<void>((resolveClose, reject) => {
    server.close((error) => (error ? reject(error) : resolveClose()))
  })
}

function forward(request: IncomingMessage, response: ServerResponse, target: string): void {
  const targetUrl = new URL(request.url || '/', target)
  const upstream = http.request(
    {
      headers: { ...request.headers, host: targetUrl.host },
      hostname: targetUrl.hostname,
      method: request.method,
      path: targetUrl.pathname + targetUrl.search,
      port: targetUrl.port,
    },
    (upstreamResponse) => {
      response.writeHead(upstreamResponse.statusCode || 502, upstreamResponse.headers)
      upstreamResponse.pipe(response)
    },
  )
  upstream.on('error', () => {
    if (!response.headersSent) response.writeHead(502)
    response.end()
  })
  request.pipe(upstream)
}

/**
 * 应用资源由 preview 提供；仅明确的浏览器夹具模块由隔离 Vite 实例转换。
 * 该程序只供 Playwright 使用，不是用户开发或产品服务入口。
 */
export async function startPreviewHarnessServer(
  options: PreviewHarnessServerOptions,
  dependencies: PreviewHarnessDependencies = {},
) {
  const viteApi = dependencies.viteApi ?? (await import('vite'))
  const createServer = dependencies.createServer ?? http.createServer
  const listen = { host: '127.0.0.1', port: 0, strictPort: true }
  let development: ViteDevServer | undefined
  let preview: PreviewServer | undefined
  let bridge: http.Server | undefined
  try {
    development = await viteApi.createServer({ server: listen })
    await development.listen()
    preview = await viteApi.preview({ preview: listen })
    const developmentOrigin = origin(development.httpServer!, '测试模块服务')
    const previewOrigin = origin(preview.httpServer, '生产预览服务')
    const bridgeServer = createServer((request, response) => {
      const pathname = new URL(request.url || '/', 'http://127.0.0.1').pathname
      forward(
        request,
        response,
        isPreviewHarnessModulePath(pathname) ? developmentOrigin : previewOrigin,
      )
    })
    bridge = bridgeServer
    await new Promise<void>((resolveListen, reject) => {
      bridgeServer.once('error', reject)
      bridgeServer.listen(options.port, '127.0.0.1', () => {
        bridgeServer.off('error', reject)
        resolveListen()
      })
    })
  } catch (error) {
    await closeHttpServer(bridge).catch(() => undefined)
    await closeHttpServer(preview?.httpServer).catch(() => undefined)
    await development?.close().catch(() => undefined)
    throw error
  }
  let closing: Promise<void> | undefined
  return {
    origin: origin(bridge, '生产预览测试桥接'),
    close() {
      closing ??= (async () => {
        await closeHttpServer(bridge)
        await closeHttpServer(preview?.httpServer)
        await development?.close()
      })()
      return closing
    },
  }
}

async function run() {
  const server = await startPreviewHarnessServer(
    parsePreviewHarnessServerArguments(process.argv.slice(2)),
  )
  console.log('生产预览测试桥接已就绪：' + server.origin)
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
        () => {
          process.exitCode = 1
        },
      )
    })
  }
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  run().catch((error) => {
    console.error(error instanceof Error ? error.message : '生产预览测试桥接启动失败')
    process.exitCode = error instanceof PreviewHarnessServerUsageError ? 2 : 1
  })
}
