import type { FullConfig } from '@playwright/test/reporter'
import { takeRestoreReporter } from './restore-reporter.ts'

export default function restoreGlobalSetup(config: Pick<FullConfig, 'projects' | 'reporter'>) {
  const reporters = config.reporter
    .map(([, options]) => takeRestoreReporter(options))
    .filter((reporter) => reporter !== undefined)
  if (reporters.length !== 1) throw new Error('恢复验收必须启用唯一的恢复证明 reporter')
  reporters[0].prepare(config)
}
