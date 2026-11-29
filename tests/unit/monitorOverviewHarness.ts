import { createSSRApp, h, nextTick, ref, type FunctionalComponent, type Ref } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { afterEach, beforeEach, vi } from 'vitest'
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
  handleRangeChange: () => void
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

export { deferred, leave, requests, resume, settle, setupOverview, snapshot, trends }
