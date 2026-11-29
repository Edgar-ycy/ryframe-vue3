import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createSSRApp,
  getCurrentInstance,
  h,
  nextTick,
  ref,
  type ComponentInternalInstance,
} from 'vue'
import { renderToString } from 'vue/server-renderer'
import type { MonitorOverviewTrendBucket, MonitorOverviewTrends } from '@/api/modules/monitor'
import TenantActivityChart from '@/views/dashboard/TenantActivityChart.vue'
import { cancelOverviewTrendRequests, fetchOverviewTrends } from '@/views/monitor/overview/data'

const scenario = vi.hoisted(() => ({
  setOption: vi.fn(),
  component: undefined as ComponentInternalInstance | undefined,
  mounted: undefined as (() => void) | undefined,
  activated: undefined as (() => void) | undefined,
  deactivated: undefined as (() => void) | undefined,
  unmounted: undefined as (() => void) | undefined,
}))

vi.mock('vue', async (original) => ({
  ...(await original<typeof import('vue')>()),
  onMounted: (callback: () => void) => {
    scenario.mounted = callback
  },
  onActivated: (callback: () => void) => {
    scenario.activated = callback
  },
  onDeactivated: (callback: () => void) => {
    scenario.deactivated = callback
  },
  onUnmounted: (callback: () => void) => {
    scenario.unmounted = callback
  },
}))

vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/stores/settings', () => ({
  useSettingsStore: () => ({ theme: 'light', themeColor: '#123456' }),
}))
vi.mock('@/stores/user', () => ({
  useUserStore: () => {
    scenario.component = getCurrentInstance() ?? undefined
    return { tenantId: 'tenant-a' }
  },
}))
vi.mock('@/components/charts/EChartContainer.vue', () => ({ default: () => h('div') }))
vi.mock('@/views/monitor/overview/chartOptions', () => ({
  activityChartOption: (buckets: MonitorOverviewTrendBucket[]) => ({
    jobs: buckets[0]?.background_jobs_created,
  }),
}))
vi.mock('@/views/monitor/overview/data', () => ({
  fetchOverviewTrends: vi.fn(),
  cancelOverviewTrendRequests: vi.fn(),
}))

function trends(jobs: number): MonitorOverviewTrends {
  const at = '2026-11-29T00:00:00Z'
  return {
    range: '24h',
    bucket_seconds: 3600,
    calculated_at: at,
    buckets: [
      {
        started_at: at,
        background_jobs_created: jobs,
        login_success: 0,
        login_failure: 0,
        operation_success: 0,
        operation_failure: 0,
        schedule_enqueued: 0,
        schedule_invalid_configuration: 0,
        schedule_skipped_concurrency: 0,
        schedule_skipped_misfire: 0,
        schedule_target_unavailable: 0,
      },
    ],
  }
}

async function flushView(): Promise<void> {
  await nextTick()
  await vi.advanceTimersByTimeAsync(0)
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept
    reject = decline
  })
  return { promise, resolve, reject }
}

describe('首页趋势的 KeepAlive 恢复', () => {
  const fetch = vi.mocked(fetchOverviewTrends)
  const cancel = vi.mocked(cancelOverviewTrendRequests)
  beforeEach(() => {
    scenario.component = undefined
    scenario.mounted = undefined
    scenario.activated = undefined
    scenario.deactivated = undefined
    scenario.unmounted = undefined
    vi.useFakeTimers()
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    vi.stubGlobal('ref', ref)
    vi.stubGlobal('nextTick', nextTick)
    cancel.mockResolvedValue(undefined)
  })

  afterEach(() => {
    scenario.unmounted?.()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  async function mountDashboard() {
    const app = createSSRApp({ render: () => h(TenantActivityChart) })
    for (const name of ['ElButton', 'ElAlert', 'ElSkeleton', 'ElEmpty']) {
      app.component(name, () => h('div'))
    }
    await renderToString(app)
    const component = scenario.component
    const state = component && 'setupState' in component ? component.setupState : undefined
    if (
      !state ||
      typeof state !== 'object' ||
      !('chart' in state) ||
      !('loading' in state) ||
      !('error' in state) ||
      !('trends' in state) ||
      !scenario.mounted ||
      !scenario.activated ||
      !scenario.deactivated
    ) {
      throw new Error('未挂接首页趋势的实际组件状态和生命周期')
    }
    state.chart = { setOption: scenario.setOption }
    scenario.mounted()
    scenario.activated()
    return {
      state,
      async show(value: boolean) {
        if (value) scenario.activated?.()
        else scenario.deactivated?.()
        await flushView()
      },
    }
  }

  it.each(['success', 'error'] as const)(
    '等旧取消后只有最新激活发起请求，丢弃旧响应 %s',
    async (outcome) => {
      const initial = deferred<MonitorOverviewTrends>()
      const resumed = deferred<MonitorOverviewTrends>()
      const cancellation = deferred<void>()
      fetch.mockReturnValueOnce(initial.promise).mockReturnValueOnce(resumed.promise)
      cancel.mockReturnValue(cancellation.promise)
      const page = await mountDashboard()
      await flushView()
      expect(fetch.mock.calls).toEqual([['24h', false]])

      await page.show(false)
      expect(cancel).toHaveBeenCalledOnce()
      await page.show(true)
      await page.show(false)
      await page.show(true)
      expect(fetch).toHaveBeenCalledOnce()

      cancellation.resolve(undefined)
      await flushView()
      expect(fetch.mock.calls).toEqual([
        ['24h', false],
        ['24h', false],
      ])
      if (outcome === 'error') {
        initial.reject(new Error('过期错误'))
        await flushView()
        expect(page.state.loading).toBe(true)
        expect(page.state.error).toBe('')
        expect(page.state.trends).toBeUndefined()
      }

      resumed.resolve(trends(2))
      await flushView()
      expect(scenario.setOption).toHaveBeenCalledExactlyOnceWith({ jobs: 2 })

      if (outcome === 'success') {
        await vi.advanceTimersByTimeAsync(60_000)
        initial.resolve(trends(7))
        await flushView()
        expect(scenario.setOption).toHaveBeenCalledExactlyOnceWith({ jobs: 2 })
        expect(page.state.trends).toEqual(trends(2))
        fetch.mockResolvedValueOnce(trends(3))
        await vi.advanceTimersByTimeAsync(4 * 60_000)
        expect(fetch.mock.calls).toEqual([
          ['24h', false],
          ['24h', false],
          ['24h', true],
        ])
        expect(scenario.setOption).toHaveBeenLastCalledWith({ jobs: 3 })
      }
    },
  )

  it('返回已加载首页立即显示原趋势并沿用五分钟刷新', async () => {
    fetch.mockResolvedValueOnce(trends(1)).mockResolvedValueOnce(trends(2))
    const page = await mountDashboard()
    await flushView()
    expect(scenario.setOption).toHaveBeenLastCalledWith({ jobs: 1 })

    await page.show(false)
    await vi.advanceTimersByTimeAsync(60_000)
    await page.show(true)
    expect(scenario.setOption).toHaveBeenLastCalledWith({ jobs: 1 })
    expect(fetch.mock.calls).toEqual([['24h', false]])
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1)
    expect(fetch).toHaveBeenCalledOnce()

    await vi.advanceTimersByTimeAsync(1)
    expect(fetch.mock.calls).toEqual([
      ['24h', false],
      ['24h', true],
    ])
    expect(scenario.setOption).toHaveBeenLastCalledWith({ jobs: 2 })

    fetch.mockRejectedValueOnce(new Error('真实刷新失败'))
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(page.state.error).toBe('真实刷新失败')
    await page.show(false)
    await page.show(true)
    expect(page.state.error).toBe('真实刷新失败')
    expect(page.state.trends).toEqual(trends(2))
    expect(fetch.mock.calls).toEqual([
      ['24h', false],
      ['24h', true],
      ['24h', true],
    ])
  })
})
