import { expect, type BrowserContext, type Page } from '@playwright/test'
import { selectLoginTenant } from '../tests/browser-real/login-tenant.ts'
import { isIsolatedRequest } from '../tests/browser-real/network.ts'
import { fail, type HomepageIdentity, type HomepageInput } from './devex-homepage-input.ts'

export interface HomepageObservation {
  phase: 'preparing' | 'login' | 'warming' | 'measuring'
  diagnostics: string[]
  preparation_requests: number
  measured_requests: number
}

export type HomepageTimes = { navigation: number; lcp: number; content: number }
export type StaticCacheObservation = { responses: number; hits: number; primed_hits: number }

type SessionCandidate = {
  user?: { tenant_id?: unknown; username?: unknown; id?: unknown }
  password_change_required?: unknown
}
type AuthReply = { data?: SessionCandidate & { session_context?: SessionCandidate } }
type HomepageWindow = typeof globalThis & { __ryframeHomepageLcp: number }
type CacheResponse = {
  url: string
  status: number
  fromDiskCache?: boolean
  fromServiceWorker?: boolean
  fromPrefetchCache?: boolean
}
type CacheEvent = { requestId: string }
type CacheCompletionEvent = 'Network.requestServedFromCache' | 'Network.loadingFinished'
type CacheSendEvent = CacheEvent & {
  request: { method: string; url: string }
  redirectResponse?: unknown
  type?: string
}
type CacheReceiveEvent = CacheEvent & { response: CacheResponse; type?: string }
interface CacheSession {
  on(event: CacheCompletionEvent, listener: (event: CacheEvent) => void): unknown
  on(event: 'Network.requestWillBeSent', listener: (event: CacheSendEvent) => void): unknown
  on(event: 'Network.responseReceived', listener: (event: CacheReceiveEvent) => void): unknown
}
type CacheRequest = {
  stage: HomepageObservation['phase']
  url: string
  response?: { hit: boolean }
  finished?: boolean
}

export async function bounded<T>(operation: Promise<T>, timeout: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(Object.assign(new Error('homepage_timeout'), { name: 'TimeoutError' })),
          timeout,
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function validateSession(session: SessionCandidate | undefined, identity: HomepageIdentity) {
  if (
    session?.user?.tenant_id !== identity.tenant_id ||
    session?.user?.username !== identity.username ||
    session.password_change_required !== false ||
    typeof session.user.id !== 'string'
  )
    fail('homepage_session_binding')
}

/** CDP 请求标识只用于合并事件，收据不包含任何资源 URL。 */
export function observeHomepageStaticCache(
  session: CacheSession,
  origin: string,
  phase: () => HomepageObservation['phase'],
): () => StaticCacheObservation {
  const assetPrefix = '/assets/'
  const requests = new Map<string, CacheRequest>()
  const servedFromCache = new Set<string>()
  session.on('Network.requestWillBeSent', ({ requestId, request, redirectResponse, type }) => {
    // 同一请求标识贯穿跳转链，目标响应也不能算作直接资源读取。
    if (redirectResponse) {
      requests.delete(requestId)
      return
    }
    const stage = phase()
    if (
      !['warming', 'measuring'].includes(stage) ||
      request.method !== 'GET' ||
      type === 'Prefetch'
    )
      return
    const url = URL.parse(request.url)
    if (
      url?.origin !== origin ||
      url.username ||
      url.password ||
      !url.pathname.startsWith(assetPrefix) ||
      /%2f|%5c/iu.test(url.pathname)
    )
      return
    let relative
    try {
      relative = decodeURIComponent(url.pathname.slice(assetPrefix.length))
    } catch {
      return
    }
    const parts = relative.split('/')
    if (
      /[\\\p{Cc}]/u.test(relative) ||
      (process.platform === 'win32' && relative.includes(':')) ||
      parts.some((part) => part === '' || part === '.' || part === '..') ||
      !/^.+\.(?:js|css|woff2?|ttf|svg|png|jpe?g|webp|ico)$/iu.test(parts.at(-1) ?? '')
    )
      return
    requests.set(requestId, { stage, url: url.href })
  })
  session.on('Network.requestServedFromCache', ({ requestId }) => {
    servedFromCache.add(requestId)
  })
  session.on('Network.responseReceived', ({ requestId, response, type }) => {
    const request = requests.get(requestId)
    if (
      request?.stage === phase() &&
      request.url === response.url &&
      response.status >= 200 &&
      response.status < 300 &&
      !response.fromServiceWorker &&
      !response.fromPrefetchCache &&
      type !== 'Prefetch'
    )
      request.response = { hit: response.fromDiskCache === true }
  })
  session.on('Network.loadingFinished', ({ requestId }) => {
    const request = requests.get(requestId)
    if (request?.stage === phase()) request.finished = true
  })

  return () => {
    const primed = new Set<string>()
    const measured = new Set<string>()
    const hits = new Set<string>()
    for (const [id, entry] of requests) {
      if (!entry.response || !entry.finished) continue
      if (entry.stage === 'warming') primed.add(entry.url)
      // 按请求起始顺序归因，避免同一测量导航稍后的缓存复用抬高首次读取。
      else if (!measured.has(entry.url)) {
        measured.add(entry.url)
        if (entry.response.hit || servedFromCache.has(id)) hits.add(entry.url)
      }
    }
    return {
      responses: measured.size,
      hits: hits.size,
      primed_hits: [...hits].filter((url) => primed.has(url)).length,
    }
  }
}

/** CDP 拦截不使用 Playwright HTTP route，保留浏览器的真实 HTTP 缓存。 */
export async function preparePage(
  context: BrowserContext,
  input: HomepageInput,
  row: HomepageObservation,
  identity: HomepageIdentity,
) {
  const page = await context.newPage()
  page.setDefaultTimeout(input.timeout_ms)
  page.setDefaultNavigationTimeout(input.timeout_ms)
  const session = await context.newCDPSession(page)
  await session.send('Network.enable')
  await session.send('Network.setCacheDisabled', { cacheDisabled: false })
  const staticCache = observeHomepageStaticCache(session, input.frontend_url, () => row.phase)
  const pending = new Set<Promise<unknown>>()
  const note = (code: string) => {
    if (!row.diagnostics.includes(code)) row.diagnostics.push(code)
  }
  session.on('Fetch.requestPaused', (event) => {
    const allowed = isIsolatedRequest(event.request.url, input.frontend_url)
    if (!allowed) note('homepage_network_origin')
    const action = session
      .send(allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest', {
        requestId: event.requestId,
        ...(!allowed ? { errorReason: 'BlockedByClient' as const } : {}),
      })
      .catch(() => note('homepage_network_interception'))
    pending.add(action)
    void action.finally(() => pending.delete(action))
  })
  await session.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] })
  await context.routeWebSocket('**/*', async (socket) => {
    if (isIsolatedRequest(socket.url(), input.frontend_url)) socket.connectToServer()
    else {
      note('homepage_network_origin')
      await socket.close({ code: 1008, reason: '隔离范围之外的连接' })
    }
  })
  page.on('request', () => {
    if (row.phase === 'measuring') row.measured_requests += 1
    else row.preparation_requests += 1
  })
  page.on('requestfailed', () => note('homepage_network_request_failed'))
  page.on('response', (response) => {
    if (response.status() >= 400) note(`homepage_http_${response.status()}`)
    const pathname = new URL(response.url()).pathname
    if (response.ok() && ['/api/v1/auth/refresh', '/api/v1/auth/context'].includes(pathname)) {
      const action = bounded<AuthReply | undefined>(response.json(), input.timeout_ms)
        .then((body) =>
          validateSession(
            pathname.endsWith('/context') ? body?.data : body?.data?.session_context,
            identity,
          ),
        )
        .catch(() => note('homepage_session_binding'))
      pending.add(action)
      void action.finally(() => pending.delete(action))
    }
  })
  page.on('pageerror', () => note('homepage_page_error'))
  await page.addInitScript(() => {
    const browserWindow = globalThis as HomepageWindow
    browserWindow.__ryframeHomepageLcp = 0
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) browserWindow.__ryframeHomepageLcp = entry.startTime
    }).observe({ type: 'largest-contentful-paint', buffered: true })
  })
  return { page, staticCache, settle: () => Promise.all([...pending]) }
}

export async function login(page: Page, input: HomepageInput, identity: HomepageIdentity) {
  await page.goto(`${input.frontend_url}/login`, { waitUntil: 'networkidle' })
  await expect(page.getByRole('heading', { name: 'RyFrame' })).toBeVisible({
    timeout: input.timeout_ms,
  })
  const button = page.getByRole('button', { name: '登录', exact: true })
  await expect(button).toBeEnabled({ timeout: input.timeout_ms })
  await selectLoginTenant(page, identity.tenant_id)
  await page.getByPlaceholder('用户名', { exact: true }).fill(identity.username)
  await page.getByPlaceholder('密码', { exact: true }).fill(identity.password)
  if (await page.getByPlaceholder('验证码', { exact: true }).isVisible())
    fail('homepage_captcha_requires_disabled_fixture')
  const response = page.waitForResponse(
    (item) =>
      new URL(item.url()).pathname === '/api/v1/auth/login' && item.request().method() === 'POST',
  )
  const [result] = await Promise.all([response, button.click()])
  if (!result.ok()) fail('homepage_login_rejected')
  validateSession(
    (await bounded<AuthReply | undefined>(result.json(), input.timeout_ms))?.data?.session_context,
    identity,
  )
  await page.waitForURL(`${input.frontend_url}/index`)
  await page.waitForLoadState('networkidle')
}

export async function visit(
  page: Page,
  input: HomepageInput,
  identity: HomepageIdentity,
): Promise<HomepageTimes> {
  await page.goto(`${input.frontend_url}/index`, { waitUntil: 'load' })
  const account = page.locator('main.workspace .account-summary dd').first()
  await account.waitFor({ state: 'visible' })
  await expect(account).toHaveText(identity.username, { timeout: input.timeout_ms })
  const content = await page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        globalThis.requestAnimationFrame(() =>
          globalThis.requestAnimationFrame(() => resolve(performance.now())),
        )
      }),
  )
  await page.waitForLoadState('networkidle')
  await page.waitForFunction(() => (globalThis as HomepageWindow).__ryframeHomepageLcp > 0)
  const times = await page.evaluate(() => ({
    navigation: performance.getEntriesByType('navigation')[0]?.duration,
    lcp: (globalThis as HomepageWindow).__ryframeHomepageLcp,
  }))
  if (
    ![content, times.navigation, times.lcp].every(
      (value) => typeof value === 'number' && Number.isFinite(value) && value > 0,
    )
  )
    fail('homepage_real_timing')
  if (page.url() !== `${input.frontend_url}/index`) fail('homepage_session_lost')
  return { ...times, content } as HomepageTimes
}
