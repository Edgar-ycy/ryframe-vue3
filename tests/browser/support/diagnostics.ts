import { createHmac, randomBytes } from 'node:crypto'
import { expect, type Page, type Request } from '@playwright/test'
import type { BrowserDiagnostics } from './types'

// 断言失败时 Playwright 会展示收到的数组，仅记录已知类别和网络码。
const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])
const networkErrors = new Set([
  'net::ERR_ABORTED',
  'net::ERR_FAILED',
  'net::ERR_TIMED_OUT',
  'net::ERR_CONNECTION_REFUSED',
  'net::ERR_CONNECTION_RESET',
  'net::ERR_CONNECTION_CLOSED',
  'net::ERR_CONNECTION_TIMED_OUT',
  'net::ERR_NAME_NOT_RESOLVED',
  'net::ERR_INTERNET_DISCONNECTED',
])

// 期望与观测在同一 worker 中精确比较路径，报告不能用公开路径字典反查。
const pathKey = randomBytes(32)

export function httpDiagnostic(status: number, pathname: string | null): string {
  if (!Number.isInteger(status) || status < 400 || status > 999) return 'invalid'
  const digest =
    pathname === null ? 'invalid' : createHmac('sha256', pathKey).update(pathname).digest('hex')
  return `${status} ${digest}`
}

export function observeDiagnostics(
  page: Page,
  expectedCancellation?: (request: Request) => boolean,
): BrowserDiagnostics {
  const diagnostics: BrowserDiagnostics = {
    console: [],
    httpErrors: [],
    pageErrors: [],
    requestFailures: [],
    unhandledApi: [],
  }
  page.on('console', (message) => {
    if (message.text().startsWith('Failed to load resource:')) return
    const type = message.type()
    if (type === 'error' || type === 'warning') diagnostics.console.push(type)
  })
  page.on('response', (response) => {
    const status = response.status()
    if (status < 400) return
    const url = response.url()
    const pathname = URL.canParse(url) ? new URL(url).pathname : null
    if (status === 401 && pathname === '/api/v1/auth/refresh') return
    diagnostics.httpErrors.push(httpDiagnostic(status, pathname))
  })
  page.on('pageerror', () => diagnostics.pageErrors.push('pageerror'))
  page.on('requestfailed', (request) => {
    const failure = request.failure()?.errorText ?? ''
    if (failure === 'net::ERR_ABORTED' && expectedCancellation?.(request)) return
    const method = request.method()
    const operation = methods.has(method) ? method : 'UNKNOWN'
    const code = networkErrors.has(failure) ? failure : 'NETWORK_ERROR'
    diagnostics.requestFailures.push(`${operation}: ${code}`)
  })
  return diagnostics
}

export async function expectCleanDiagnostics(
  page: Page,
  diagnostics: BrowserDiagnostics,
): Promise<void> {
  await page.waitForTimeout(200)
  // 模拟接口夹具可能包含原始查询串，按条保留失败，不将其交给差异报告。
  expect(diagnostics.unhandledApi.map(() => 'unhandled API')).toEqual([])
  expect(diagnostics.httpErrors).toEqual([])
  expect(diagnostics.pageErrors).toEqual([])
  expect(diagnostics.requestFailures).toEqual([])
  expect(diagnostics.console).toEqual([])
}
