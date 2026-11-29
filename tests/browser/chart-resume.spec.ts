import { expect, test, type Page, type Request, type Route } from '@playwright/test'
import type { MonitorOverview, MonitorOverviewTrends, OverviewRange } from '@/api/modules/monitor'
import { installApiFixture } from './support/apiFixture'
import { expectCleanDiagnostics, observeDiagnostics } from './support/diagnostics'
import { fixtureRequest, fulfillJson } from './support/http'
import { loginWithFixture, openSidebarPage } from './support/navigation'
import { createSessionContext } from './support/sessionFixture'
import type { BrowserDiagnostics } from './support/types'

type Resource = OverviewRange | 'snapshot'
type Pending = Record<Resource, Route[]>
const at = '2026-11-29T00:00:00Z'
const dependency = { configured: true, status: 'up', detail: null }
const snapshot = {
  calculated_at: at,
  database_pool: { active_connections: 1, status: 'up' },
  dependencies: {
    database: dependency,
    redis: dependency,
    object_storage: dependency,
    messaging: dependency,
  },
  jobs: {
    mode: 'external',
    scheduler_enabled: false,
    enabled_schedules: 0,
    schedule_lag_seconds: 0,
    pending: 0,
    ready: 0,
    running: 0,
    succeeded: 1,
    dead: 0,
    total: 1,
  },
  system: {
    cpu_cores: 1,
    cpu_usage: 1,
    hostname: 'chart-fixture',
    memory_usage: 25,
    os: 'Windows',
    process_id: '1',
    process_status: 'running',
    total_memory_gb: 4,
    uptime_seconds: 1,
    used_memory_gb: 1,
  },
} satisfies MonitorOverview

function trends(range: OverviewRange, count: number): MonitorOverviewTrends {
  return {
    range,
    bucket_seconds: 3600,
    calculated_at: at,
    buckets: [
      {
        started_at: at,
        background_jobs_created: count,
        login_success: 1,
        login_failure: 0,
        operation_success: 1,
        operation_failure: 0,
        schedule_enqueued: 1,
        schedule_invalid_configuration: 0,
        schedule_skipped_concurrency: 0,
        schedule_skipped_misfire: 0,
        schedule_target_unavailable: 0,
      },
    ],
  }
}

async function installCharts(page: Page, diagnostics: BrowserDiagnostics): Promise<Pending> {
  await installApiFixture(page, diagnostics)
  const session = createSessionContext()
  const system = session.menus.find((menu) => menu.route_key === 'system')
  const child = system?.children[0]
  if (!system || !child) throw new Error('公开会话夹具缺少系统菜单')
  session.permissions.push('monitor:overview:list')
  session.menus.push({
    ...system,
    id: '300',
    name: 'monitor',
    route_key: 'monitor',
    sort: 3,
    children: [
      {
        ...child,
        id: '301',
        parent_id: '300',
        name: 'monitor.overview',
        route_key: 'monitor.overview',
        perm_code: 'monitor:overview:list',
      },
    ],
  })
  const pending: Pending = { snapshot: [], '6h': [], '24h': [], '7d': [] }
  await page.route('**/api/v1/**', async (route) => {
    const { path, method, request, url } = fixtureRequest(route)
    if (path === '/auth/login') {
      expect(method).toBe('POST')
      expect(request.postDataJSON()).toMatchObject({
        username: 'tester',
        password: 'browser-secret',
      })
      expect(request.headers()['x-csrf-token']).toBe('csrf-smoke')
      await fulfillJson(route, {
        access_token: 'access-token-smoke',
        expires_in: 900,
        session_context: session,
      })
    } else if (path === '/auth/context') {
      await fulfillJson(route, session)
    } else if (path === '/monitor/overview') {
      expect(method).toBe('GET')
      expect(url.search).toBe('')
      pending.snapshot.push(route)
    } else if (path === '/monitor/overview/trends') {
      expect(method).toBe('GET')
      const range = url.searchParams.get('range')
      if (range !== '6h' && range !== '24h' && range !== '7d') throw new Error('趋势范围无效')
      expect([...url.searchParams.keys()]).toEqual(['range'])
      pending[range].push(route)
    } else await route.fallback()
  })
  return pending
}

async function tab(page: Page, title: string): Promise<void> {
  await page.locator('.tags-view-item__link').filter({ hasText: title }).click()
}

async function reply(pending: Pending, key: Resource, index: number, count = 1): Promise<void> {
  const route = pending[key][index]
  if (!route) throw new Error(`未观察到 ${key} 的第 ${index + 1} 个真实浏览器请求`)
  await fulfillJson(route, key === 'snapshot' ? snapshot : trends(key, count))
}

async function replyAndPaint(
  page: Page,
  pending: Pending,
  key: OverviewRange,
  index: number,
  count: number,
): Promise<void> {
  const request = pending[key][index]?.request()
  if (!request) throw new Error('迟到范围请求未被实际观察')
  const received = page.waitForResponse(
    (response) => response.request() === request && response.url() === request.url(),
  )
  await reply(pending, key, index, count)
  const response = await received
  expect(response.status()).toBe(200)
  expect(await response.finished()).toBeNull()
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  )
}

test('真实路由往返保留图表实例、取消续载及最新趋势范围', async ({ page }) => {
  const expectedCancellation = new Set<Request>()
  const cancelled = new Set<Request>()
  const diagnostics = observeDiagnostics(page, (request) => expectedCancellation.has(request))
  page.on('requestfailed', (request) => {
    if (expectedCancellation.has(request) && request.failure()?.errorText === 'net::ERR_ABORTED')
      cancelled.add(request)
  })
  const pending = await installCharts(page, diagnostics)
  await loginWithFixture(page)
  await expect.poll(() => pending['24h'].length).toBe(1)
  const home = await page.locator('.activity-panel').elementHandle()
  if (!home) throw new Error('首页活动图表未挂载')
  expectedCancellation.add(pending['24h'][0]!.request())
  await openSidebarPage(page, '系统管理', '岗位管理')
  await expect.poll(() => cancelled.size).toBe(1)
  await tab(page, '首页')
  await expect.poll(() => pending['24h'].length).toBe(2)
  await reply(pending, '24h', 1, 1111)
  await expect(page.locator('.activity-panel .chart-summary')).toContainText('1111')
  await expect(page.locator('.activity-panel [role="img"] svg')).toBeVisible()
  expect(await home.evaluate((element) => element.isConnected)).toBe(true)
  await tab(page, '岗位管理')
  await tab(page, '首页')
  await expect(page.locator('.activity-panel [role="img"] svg')).toBeVisible()
  expect(pending['24h']).toHaveLength(2)
  expect(await home.evaluate((element) => element.isConnected)).toBe(true)

  await openSidebarPage(page, '系统监控', '运维总览')
  await expect.poll(() => pending.snapshot.length).toBe(1)
  const overview = await page.locator('.overview-page').elementHandle()
  if (!overview) throw new Error('运维总览未挂载')
  await page.locator('.overview-actions').getByText('最近 6 小时', { exact: true }).click()
  await expect.poll(() => pending['6h'].length).toBe(1)
  expectedCancellation.add(pending.snapshot[0]!.request())
  expectedCancellation.add(pending['6h'][0]!.request())
  await tab(page, '岗位管理')
  await expect.poll(() => cancelled.size).toBe(3)
  await tab(page, '运维总览')
  await expect.poll(() => pending.snapshot.length).toBe(2)
  await expect.poll(() => pending['6h'].length).toBe(2)
  await Promise.all([reply(pending, 'snapshot', 1), reply(pending, '6h', 1, 1606)])
  await expect(
    page.locator('.overview-page .chart-summary').filter({ hasText: '1606' }),
  ).toBeVisible()
  await expect(page.locator('.overview-page [role="img"] svg')).toHaveCount(4)
  expect(await overview.evaluate((element) => element.isConnected)).toBe(true)
  await tab(page, '岗位管理')
  await tab(page, '运维总览')
  await expect(page.locator('.overview-page [role="img"] svg')).toHaveCount(4)
  expect(pending.snapshot).toHaveLength(2)
  expect(pending['6h']).toHaveLength(2)
  expect(await overview.evaluate((element) => element.isConnected)).toBe(true)

  await page.locator('.overview-actions').getByText('最近 24 小时', { exact: true }).click()
  await expect.poll(() => pending['24h'].length).toBe(3)
  await page.locator('.overview-actions').getByText('最近 7 天', { exact: true }).click()
  await expect.poll(() => pending['7d'].length).toBe(1)
  await reply(pending, '7d', 0, 7707)
  await expect(
    page.locator('.overview-page .chart-summary').filter({ hasText: '7707' }),
  ).toBeVisible()
  await replyAndPaint(page, pending, '24h', 2, 2424)
  await expect(
    page.locator('.overview-page .chart-summary').filter({ hasText: '7707' }),
  ).toBeVisible()
  await page.locator('.overview-actions').getByText('最近 6 小时', { exact: true }).click()
  await expect.poll(() => pending['6h'].length).toBe(3)
  await page.locator('.overview-actions').getByText('最近 24 小时', { exact: true }).click()
  await expect.poll(() => pending['24h'].length).toBe(4)
  await reply(pending, '24h', 3, 2424)
  await expect(
    page.locator('.overview-page .chart-summary').filter({ hasText: '2424' }),
  ).toBeVisible()
  await replyAndPaint(page, pending, '6h', 2, 6666)
  await expect(
    page.locator('.overview-page .chart-summary').filter({ hasText: '2424' }),
  ).toBeVisible()
  await expect(page.getByRole('radio', { name: '最近 24 小时', exact: true })).toBeChecked()
  await expectCleanDiagnostics(page, diagnostics)
  await test.info().attach('chart-requests.json', {
    body: JSON.stringify({
      requests: Object.fromEntries(
        Object.entries(pending).map(([key, rows]) => [key, rows.length]),
      ),
      cancelled: cancelled.size,
    }),
    contentType: 'application/json',
  })
})
