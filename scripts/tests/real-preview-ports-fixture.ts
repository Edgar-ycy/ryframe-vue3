import type { RealBrowserEnvironment } from '../real-browser-environment.ts'

export type RealPreviewPorts = {
  environment: () => Pick<
    RealBrowserEnvironment,
    'fixture' | 'port' | 'runId' | 'serverMode' | 'baseURL'
  >
  receipt: (...args: unknown[]) => void
  selection: (...args: unknown[]) => { selection: Record<string, never> }
  defineConfig: (config: unknown) => unknown
}

const ports = (globalThis as typeof globalThis & { __realPreviewEntryPorts?: RealPreviewPorts })
  .__realPreviewEntryPorts
if (!ports) throw new Error('真实 preview 配置端口夹具尚未登记')

export const loadRealBrowserEnvironment = ports.environment
export const verifyBuildReceipt = ports.receipt
export const realTestSelection = ports.selection
export const defineConfig = ports.defineConfig
