import { defineConfig } from '@playwright/test'

// 绑定故意缺失的原件，只验证调度顺序，不加载实际业务凭据。
export default defineConfig({
  testDir: '.',
  testMatch: '**/restore-dispatch-probe.ts',
  retries: 0,
  workers: 1,
  globalSetup: '../../restore-global-setup.ts',
  reporter: [
    ['line'],
    ['../../restore-reporter.ts', { expectedRestore: {}, browserBinding: { restore: {} } }],
  ],
})
