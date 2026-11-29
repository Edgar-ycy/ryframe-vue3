import { onActivated, onDeactivated, onMounted, onUnmounted } from 'vue'

interface OverviewRefreshScheduleOptions {
  loadSnapshot: (force: boolean) => Promise<void>
  loadTrends: (force: boolean) => Promise<void>
  captureTrendsRequest: () => () => boolean
  snapshotReady: () => boolean
  trendsReady: () => boolean
  onResume: () => void
  onStop: () => Promise<void>
}

export function useOverviewRefreshSchedule(options: OverviewRefreshScheduleOptions) {
  let snapshotTimer: number | undefined
  let trendsTimer: number | undefined
  let active = false
  let generation = 0
  let scheduleSequence = 0
  let cancellation = Promise.resolve()

  function captureActivity(): () => boolean {
    const current = generation
    return () => active && generation === current
  }

  function captureSchedule(): () => boolean {
    const current = scheduleSequence
    const isActive = captureActivity()
    return () => isActive() && current === scheduleSequence
  }

  function clearTimers(): void {
    if (snapshotTimer !== undefined) window.clearTimeout(snapshotTimer)
    if (trendsTimer !== undefined) window.clearTimeout(trendsTimer)
    snapshotTimer = undefined
    trendsTimer = undefined
  }

  function scheduleSnapshotRefresh(isCurrent: () => boolean): void {
    if (!isCurrent()) return
    snapshotTimer = window.setTimeout(async () => {
      if (!isCurrent()) return
      snapshotTimer = undefined
      await options.loadSnapshot(true)
      scheduleSnapshotRefresh(isCurrent)
    }, 30_000)
  }

  function scheduleTrendRefresh(isCurrent: () => boolean): void {
    if (!isCurrent()) return
    trendsTimer = window.setTimeout(async () => {
      if (!isCurrent()) return
      trendsTimer = undefined
      const completion = options.loadTrends(true)
      const isTrendsCurrent = options.captureTrendsRequest()
      await completion
      if (isTrendsCurrent()) scheduleTrendRefresh(isCurrent)
    }, 5 * 60_000)
  }

  function scheduleRefresh(): void {
    scheduleSequence++
    clearTimers()
    if (!active) return
    const isCurrent = captureSchedule()
    scheduleSnapshotRefresh(isCurrent)
    scheduleTrendRefresh(isCurrent)
  }

  async function start(): Promise<void> {
    if (active) return
    active = true
    generation++
    const isCurrent = captureActivity()
    await cancellation
    if (!isCurrent()) return
    options.onResume()
    const completion = Promise.all([
      options.snapshotReady() ? undefined : options.loadSnapshot(false),
      options.trendsReady() ? undefined : options.loadTrends(false),
    ])
    const isTrendsCurrent = options.captureTrendsRequest()
    const isScheduled = captureSchedule()
    await completion
    if (isTrendsCurrent() && isScheduled()) scheduleRefresh()
  }

  function stop(): void {
    if (!active) return
    active = false
    generation++
    clearTimers()
    cancellation = Promise.allSettled([cancellation, options.onStop()]).then(() => undefined)
  }

  onMounted(start)
  onActivated(start)
  onDeactivated(stop)
  onUnmounted(stop)

  return { captureActivity, scheduleRefresh }
}
