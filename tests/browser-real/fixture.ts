import { loadRealBrowserEnvironment } from '../../scripts/real-browser-environment.ts'
import { test as base, type BrowserContext } from '@playwright/test'
import { bindRestoreWorkerTool } from '../../scripts/restore-window.ts'
import { guardNetwork } from './network'
import { fixedClientAddress } from '../../scripts/browser-login-budget.ts'
import { registerClientAddress } from './client-address'

export const test = base.extend<{
  clientAddress: string
  newClientContext: (address: string) => Promise<BrowserContext>
}>({
  clientAddress: [
    async ({ context, baseURL }, use, info) => {
      const environment = loadRealBrowserEnvironment()
      // CLI 可以覆盖配置。首次执行前检查计划次数，后续轮次也不能再次登录或写入。
      if (environment.restore || info.config.metadata.restoreDatasetAuthority !== undefined) {
        if (info.project.retries !== 0 || info.retry !== 0)
          throw new Error('恢复业务验收禁止自动重试，请保留失败现场并核对可能已发生的写入。')
        if (info.project.repeatEach !== 1 || info.repeatEachIndex !== 0)
          throw new Error('恢复业务验收禁止重复执行，请保留现场并核对可能已发生的写入。')
        if (!environment.restore) throw new Error('恢复业务缺少本轮运行绑定')
        if (process.platform === 'win32') bindRestoreWorkerTool(environment.workerTool)
      }
      const verify = await guardNetwork(context, baseURL)
      // 同一 scope 的 dev、preview 与重跑使用相同客户，不能换地址绕过限流。
      const address = fixedClientAddress(environment.scopeId, info.testId)
      await context.setExtraHTTPHeaders({ 'X-Forwarded-For': address })
      registerClientAddress(context, address)
      await use(address)
      verify()
    },
    { auto: true },
  ],
  newClientContext: async ({ browser, baseURL }, use) => {
    const clients: { context: BrowserContext; verify: () => void }[] = []
    await use(async (address) => {
      const context = await browser.newContext({
        baseURL,
        serviceWorkers: 'block',
        extraHTTPHeaders: { 'X-Forwarded-For': address },
      })
      registerClientAddress(context, address)
      clients.push({ context, verify: await guardNetwork(context, baseURL) })
      return context
    })
    await Promise.all(clients.map(({ context }) => context.close()))
    for (const client of clients) client.verify()
  },
})
