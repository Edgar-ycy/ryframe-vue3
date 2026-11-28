if (new URLSearchParams(window.location.search).has('schedule-form')) {
  await import('./scheduleFormHarness.ts')
} else {
  await import('./cronBuilderHarness.ts')
}

export {}
