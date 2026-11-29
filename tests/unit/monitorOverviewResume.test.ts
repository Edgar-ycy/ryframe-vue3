import { createSSRApp, h, nextTick, ref, type FunctionalComponent, type Ref } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MonitorOverview, MonitorOverviewTrends, OverviewRange } from '@/api/modules/monitor'

const lifecycle = vi.hoisted(() => ({
  mounted: [] as Array<() => void>,
  activated: [] as Array<() => void>,
  deactivated: [] as Array<() => void>,
  unmounted: [] as Array<() => void>,
}))
const requests = vi.hoisted(() => ({
  snapshot: vi.fn(),
  trends: vi.fn(),
  cancel: vi.fn(),
}))

vi.mock('vue', async (loadActual) => ({
  ...(await loadActual<typeof import('vue')>()),
  onMounted: (callback: () => void) => lifecycle.mounted.push(callback),
  onActivated: (callback: () => void) => lifecycle.activated.push(callback),
  onDeactivated: (callback: () => void) => lifecycle.deactivated.push(callback),
  onUnmounted: (callback: () => void) => lifecycle.unmounted.push(callback),
}))
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
vi.mock('@/stores/user', () => ({ useUserStore: () => ({ tenantId: 'tenant-a' }) }))
vi.mock('@/stores/settings', () => ({
  useSettingsStore: () => ({ theme: 'light', themeColor: '#409eff' }),
}))
vi.mock('@/i18n', () => ({
  formatLocalizedDate: (value: string) => value,
  getApplicationLocale: () => 'zh-CN',
}))
vi.mock('@/components/charts/EChartContainer.vue', () => ({ default: {} }))
vi.mock('@/views/monitor/overview/chartOptions', () => ({
  jobsChartOption: (value: unknown) => ({ value }),
  activityChartOption: (value: unknown) => ({ value }),
  scheduleChartOption: (value: unknown) => ({ value }),
  accessChartOption: (value: unknown) => ({ value }),
}))
vi.mock('@/views/monitor/overview/data', () => ({
  fetchOverviewSnapshot: requests.snapshot,
  fetchOverviewTrends: requests.trends,
  cancelOverviewRequests: requests.cancel,
}))

import Overview from '@/views/monitor/overview/index.vue'

interface ChartHandle {
  clear: () => void
  resize: () => void
  setOption: ReturnType<typeof vi.fn>
}

interface OverviewState {
  snapshot: Ref<MonitorOverview | undefined>
  trends: Ref<MonitorOverviewTrends | undefined>
  range: Ref<OverviewRange>
  snapshotLoading: Ref<boolean>
  trendsLoading: Ref<boolean>
  snapshotError: Ref<string>
  trendsError: Ref<string>
  jobsChart: Ref<ChartHandle | undefined>
  activityChart: Ref<ChartHandle | undefined>
  manualRefresh: () => Promise<void>
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept
    reject = decline
  })
  return { promise, resolve, reject }
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 12; turn++) await Promise.resolve()
  await nextTick()
}

async function setupOverview(): Promise<OverviewState> {
  const component = Overview as unknown as {
    setup: (props: object, context: { expose: () => void }) => OverviewState
  }
  let state!: OverviewState
  const app = createSSRApp({
    ...Overview,
    setup(props, context) {
      state = component.setup(props, context)
      return state
    },
  })
  const passthrough: FunctionalComponent = (_props, { slots }) => h('div', slots.default?.())
  for (const name of [
    'ElCard',
    'ElRadioGroup',
    'ElRadioButton',
    'ElButton',
    'ElAlert',
    'ElSkeleton',
    'ElTag',
    'ElEmpty',
  ]) {
    app.component(name, passthrough)
  }
  await renderToString(app)
  state.jobsChart.value = { clear: vi.fn(), resize: vi.fn(), setOption: vi.fn() }
  state.activityChart.value = { clear: vi.fn(), resize: vi.fn(), setOption: vi.fn() }
  lifecycle.mounted.forEach((callback) => callback())
  lifecycle.activated.forEach((callback) => callback())
  return state
}

function leave(): void {
  lifecycle.deactivated.forEach((callback) => callback())
}

function resume(): void {
  lifecycle.activated.forEach((callback) => callback())
}

const snapshot = { calculated_at: '2026-11-29T02:00:00Z' } as MonitorOverview
const trends = { buckets: [] } as unknown as MonitorOverviewTrends

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('ref', ref)
  vi.stubGlobal('nextTick', nextTick)
  Object.values(lifecycle).forEach((callbacks) => (callbacks.length = 0))
  requests.snapshot.mockResolvedValue(snapshot)
  requests.trends.mockResolvedValue(trends)
  requests.cancel.mockResolvedValue(undefined)
})

afterEach(() => {
  lifecycle.unmounted.forEach((callback) => callback())
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('运维概览 KeepAlive 续载', () => {
  it('双启动钩子只加载一次；首次取消 settled 后立即非强制补发两个缺失块', async () => {
    const oldSnapshot = deferred<MonitorOverview>()
    const oldTrends = deferred<MonitorOverviewTrends>()
    const cancellation = deferred<void>()
    requests.snapshot.mockReturnValueOnce(oldSnapshot.promise)
    requests.trends.mockReturnValueOnce(oldTrends.promise)
    requests.cancel.mockReturnValueOnce(cancellation.promise)
    const state = await setupOverview()
    await settle()
    expect(requests.snapshot.mock.calls).toEqual([[false]])
    expect(requests.trends.mock.calls).toEqual([['24h', false]])

    leave()
    resume()
    resume()
    oldSnapshot.reject(new Error('旧快照已取消'))
    oldTrends.reject(new Error('旧趋势已取消'))
    await settle()
    expect(requests.snapshot).toHaveBeenCalledOnce()
    expect(state.snapshotError.value).toBe('')
    expect(state.trendsError.value).toBe('')
    expect(vi.getTimerCount()).toBe(0)

    cancellation.resolve()
    await settle()
    expect(requests.snapshot.mock.calls).toEqual([[false], [false]])
    expect(requests.trends.mock.calls).toEqual([
      ['24h', false],
      ['24h', false],
    ])
    expect(state.snapshot.value).toEqual(snapshot)
    expect(state.trends.value).toEqual(trends)
    expect(vi.getTimerCount()).toBe(2)
  })

  it('重进只补缺失趋势，保留成功快照且原快照和趋势 cadence 不变', async () => {
    const oldTrends = deferred<MonitorOverviewTrends>()
    requests.trends.mockReturnValueOnce(oldTrends.promise)
    const state = await setupOverview()
    await settle()
    leave()
    oldTrends.reject(new Error('离开时取消'))
    await settle()
    resume()
    await settle()
    expect(requests.snapshot.mock.calls).toEqual([[false]])
    expect(requests.trends.mock.calls).toEqual([
      ['24h', false],
      ['24h', false],
    ])
    expect(state.snapshot.value).toEqual(snapshot)

    await vi.advanceTimersByTimeAsync(30_000)
    expect(requests.snapshot.mock.calls).toEqual([[false], [true]])
    expect(requests.trends).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(270_000)
    expect(requests.snapshot).toHaveBeenCalledTimes(11)
    expect(requests.trends).toHaveBeenLastCalledWith('24h', true)
    expect(requests.trends).toHaveBeenCalledTimes(3)
  })

  it('旧成功和失败晚于重进时不覆盖新请求的结果、loading、错误、渲染和定时器', async () => {
    const oldSnapshot = deferred<MonitorOverview>()
    const oldTrends = deferred<MonitorOverviewTrends>()
    const newSnapshot = deferred<MonitorOverview>()
    const newTrends = deferred<MonitorOverviewTrends>()
    requests.snapshot
      .mockReturnValueOnce(oldSnapshot.promise)
      .mockReturnValueOnce(newSnapshot.promise)
    requests.trends.mockReturnValueOnce(oldTrends.promise).mockReturnValueOnce(newTrends.promise)
    const state = await setupOverview()
    await settle()
    leave()
    resume()
    await settle()
    expect(requests.snapshot).toHaveBeenCalledTimes(2)
    expect(state.snapshotLoading.value).toBe(true)
    expect(state.trendsLoading.value).toBe(true)

    oldSnapshot.resolve({ ...snapshot, calculated_at: '旧代次' })
    oldTrends.reject(new Error('旧代次错误'))
    await settle()
    expect(state.snapshot.value).toBeUndefined()
    expect(state.trends.value).toBeUndefined()
    expect(state.snapshotError.value).toBe('')
    expect(state.trendsError.value).toBe('')
    expect(state.snapshotLoading.value).toBe(true)
    expect(state.trendsLoading.value).toBe(true)
    expect(state.jobsChart.value?.setOption).not.toHaveBeenCalled()
    expect(state.activityChart.value?.setOption).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)

    newSnapshot.resolve(snapshot)
    newTrends.resolve(trends)
    await settle()
    expect(state.snapshot.value).toEqual(snapshot)
    expect(state.trends.value).toEqual(trends)
    expect(state.snapshotLoading.value).toBe(false)
    expect(state.trendsLoading.value).toBe(false)
    expect(vi.getTimerCount()).toBe(2)
  })

  it('已成功块重进不重发；手动强制刷新离开后不得重置新代次定时器', async () => {
    const state = await setupOverview()
    await settle()
    leave()
    resume()
    await settle()
    expect(requests.snapshot).toHaveBeenCalledOnce()
    expect(requests.trends).toHaveBeenCalledOnce()
    const manualSnapshot = deferred<MonitorOverview>()
    const manualTrends = deferred<MonitorOverviewTrends>()
    requests.snapshot.mockReturnValueOnce(manualSnapshot.promise)
    requests.trends.mockReturnValueOnce(manualTrends.promise)
    const refresh = state.manualRefresh()
    expect(requests.snapshot).toHaveBeenLastCalledWith(true)
    expect(requests.trends).toHaveBeenLastCalledWith('24h', true)
    leave()
    resume()
    await settle()
    await vi.advanceTimersByTimeAsync(10_000)
    manualSnapshot.resolve({ ...snapshot, calculated_at: '过期手动刷新' })
    manualTrends.reject(new Error('过期手动刷新'))
    await refresh
    await settle()
    expect(state.snapshot.value).toEqual(snapshot)
    expect(state.trendsError.value).toBe('')
    await vi.advanceTimersByTimeAsync(20_000)
    expect(requests.snapshot).toHaveBeenCalledTimes(3)
    expect(vi.getTimerCount()).toBe(2)
  })
})
