import { onActivated, onDeactivated, onMounted, onUnmounted } from 'vue'

interface OverviewRefreshScheduleOptions {
  loadSnapshot: (force: boolean) => Promise<void>
  loadTrends: (force: boolean) => Promise<void>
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
  let cancellation = Promise.resolve()

  function captureActivity(): () => boolean {
    const current = generation
    return () => active && generation === current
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
      await options.loadTrends(true)
      scheduleTrendRefresh(isCurrent)
    }, 5 * 60_000)
  }

  function scheduleRefresh(): void {
    clearTimers()
    if (!active) return
    const isCurrent = captureActivity()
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
    await Promise.all([
      options.snapshotReady() ? undefined : options.loadSnapshot(false),
      options.trendsReady() ? undefined : options.loadTrends(false),
    ])
    if (isCurrent()) scheduleRefresh()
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
