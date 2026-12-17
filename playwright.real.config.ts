import { defineConfig, type ReporterDescription } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { realBrowserArtifactDirectories } from './scripts/real-browser-artifacts.ts'
import { loadRealBrowserEnvironment } from './scripts/real-browser-environment.ts'
import { verifyBuildReceipt } from './scripts/restore-build.ts'
import { restoreLocations } from './scripts/restore-private-run.ts'
import { realTestSelection } from './scripts/restore-scenarios.ts'
import { bindRestoreWorkerTool as bindWorkerTool } from './scripts/restore-window.ts'

const root = process.cwd()
export const environment = loadRealBrowserEnvironment(root)
const { fixture, port, runId, serverMode } = environment
const externalBaseUrl = environment.baseURL
const baseURL = externalBaseUrl || `http://127.0.0.1:${port}`
if (serverMode === 'preview' && !externalBaseUrl) {
  verifyBuildReceipt(fileURLToPath(new URL('.', import.meta.url)))
}
const verifier = environment.restore ? bindWorkerTool(environment.workerTool) : undefined
if (verifier) restoreLocations(root, serverMode, verifier, false)
const restore = realTestSelection(environment.restore, fixture, baseURL, verifier)
const channel = environment.channel
const { reportDirectory, resultsDirectory } = realBrowserArtifactDirectories(root, environment)
const reporters: ReporterDescription[] = [
  ['line'],
  ['html', { open: 'never', outputFolder: reportDirectory }],
]
if (restore.reporter)
  reporters.push([
    './scripts/restore-reporter.ts',
    { expectedRestore: restore.reporter, browserBinding: environment },
  ])
if (fixture === 'business')
  reporters.push([
    './scripts/business-reporter.ts',
    {
      output: `${resultsDirectory}/business-tests.json`,
      server: serverMode,
      runId,
    },
  ])

for (const directory of [reportDirectory, resultsDirectory]) {
  mkdirSync(directory, { recursive: true })
}

export default defineConfig({
  testDir: fixture === 'business' ? 'tests/browser-business' : 'tests/browser-real',
  ...restore.selection,
  ...(environment.restore ? { globalSetup: './scripts/restore-global-setup.ts' } : {}),
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: !environment.restore && process.env.CI ? 1 : 0,
  workers: 1,
  reporter: reporters,
  outputDir: resultsDirectory,
  metadata: restore.worker ? { restoreDatasetAuthority: restore.worker } : {},
  use: {
    baseURL,
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
    ...(channel ? { channel } : {}),
    browserName: 'chromium',
    serviceWorkers: 'block',
    locale: 'zh-CN',
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
    video: 'retain-on-failure',
  },
  webServer: externalBaseUrl
    ? undefined
    : {
        command: `node scripts/run-real-browser-server.ts ${serverMode} ${port}`,
        reuseExistingServer: false,
        stderr: 'pipe',
        stdout: 'pipe',
        timeout: 120_000,
        url: `${baseURL}/login`,
      },
})
