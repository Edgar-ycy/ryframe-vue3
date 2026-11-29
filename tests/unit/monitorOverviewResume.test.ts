import { describe, expect, it, vi } from 'vitest'
import type { MonitorOverview, MonitorOverviewTrends } from '@/api/modules/monitor'
import {
  deferred,
  leave,
  requests,
  resume,
  settle,
  setupOverview,
  snapshot,
  trends,
} from './monitorOverviewHarness'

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

  it.each(['成功', '失败'])(
    '范围连续切换立即发请求，旧%s和初载完成不能覆盖最新范围或重置时钟',
    async (outcome) => {
      const initial = deferred<MonitorOverviewTrends>()
      const sixHours = deferred<MonitorOverviewTrends>()
      const sevenDays = deferred<MonitorOverviewTrends>()
      requests.trends
        .mockReturnValueOnce(initial.promise)
        .mockReturnValueOnce(sixHours.promise)
        .mockReturnValueOnce(sevenDays.promise)
      const state = await setupOverview()
      await settle()
      state.range.value = '6h'
      state.handleRangeChange()
      state.range.value = '7d'
      state.handleRangeChange()
      await settle()
      expect(requests.trends.mock.calls).toEqual([
        ['24h', false],
        ['6h', true],
        ['7d', true],
      ])
      await state.manualRefresh()
      expect(requests.snapshot).toHaveBeenCalledOnce()
      expect(requests.trends).toHaveBeenCalledTimes(3)
      sixHours.resolve({ ...trends, range: '6h' })
      await settle()
      expect(state.trends.value).toBeUndefined()
      expect(state.trendsLoading.value).toBe(true)
      expect(state.activityChart.value?.setOption).not.toHaveBeenCalled()
      const latest = { ...trends, range: '7d' }
      sevenDays.resolve(latest)
      await settle()
      expect(state.trends.value).toEqual(latest)
      expect(state.trendsLoading.value).toBe(false)
      expect(state.activityChart.value?.setOption).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(10_000)
      if (outcome === '成功') initial.resolve({ ...trends, range: '24h' })
      else initial.reject(new Error('旧范围请求失败'))
      await settle()
      expect(state.trends.value).toEqual(latest)
      expect(state.trendsError.value).toBe('')
      expect(state.trendsLoading.value).toBe(false)
      expect(state.activityChart.value?.setOption).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(2)
      await vi.advanceTimersByTimeAsync(20_000)
      expect(requests.snapshot).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(270_000)
      expect(requests.trends).toHaveBeenLastCalledWith('7d', true)
      expect(requests.trends).toHaveBeenCalledTimes(4)
    },
  )

  it('旧快照和趋势定时请求晚结束时，不重新排定最新范围已经重置的两个时钟', async () => {
    const state = await setupOverview()
    await settle()
    const oldSnapshot = deferred<MonitorOverview>()
    const oldTrends = deferred<MonitorOverviewTrends>()
    const selected = deferred<MonitorOverviewTrends>()
    requests.snapshot.mockReturnValueOnce(oldSnapshot.promise)
    requests.trends.mockReturnValueOnce(oldTrends.promise).mockReturnValueOnce(selected.promise)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(requests.trends).toHaveBeenLastCalledWith('24h', true)
    state.range.value = '6h'
    state.handleRangeChange()
    await settle()
    expect(requests.trends).toHaveBeenLastCalledWith('6h', true)
    await vi.advanceTimersByTimeAsync(10_000)
    selected.resolve({ ...trends, range: '6h' })
    await settle()
    await vi.advanceTimersByTimeAsync(10_000)
    oldSnapshot.resolve(snapshot)
    oldTrends.resolve({ ...trends, range: '24h' })
    await settle()
    expect(state.trends.value?.range).toBe('6h')
    expect(vi.getTimerCount()).toBe(2)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(requests.snapshot).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(270_000)
    expect(requests.trends).toHaveBeenLastCalledWith('6h', true)
    expect(requests.trends).toHaveBeenCalledTimes(4)
    expect(vi.getTimerCount()).toBe(2)
  })
})
