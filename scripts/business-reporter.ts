import { closeSync, existsSync, fsyncSync, openSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { FullResult, Reporter, TestCase, TestResult } from '@playwright/test/reporter'

import { evidenceDirectory } from './restore-verification.mjs'

export const requiredBusinessScenarios = Object.freeze([
  'shared-migration',
  'dedicated-migration',
  'retention',
  'cancellation',
  'crash-recovery',
])
export const requiredBusinessTests: Readonly<Record<string, readonly string[]>> = Object.freeze({
  '真实业务数据从 shared-control 复制校验并切换到 shared': ['shared-migration'],
  '真实业务数据从 dedicated-a 复制校验并切换到 dedicated-b': ['dedicated-migration', 'retention'],
  '真实排队业务迁移取消恢复源数据，并允许再次迁移': ['cancellation'],
  '真实业务复制阻塞时 Worker 崩溃，重启后同一迁移恢复并完成校验': ['crash-recovery'],
})

const runFields = ['title', 'status', 'retry', 'scenarios'] as const

type BusinessServer = 'dev' | 'preview'

type BusinessRun = {
  title: (string | undefined)[]
  status: TestResult['status']
  retry: number
  scenarios: (string | undefined)[]
}

function exactObject<Key extends string>(
  value: unknown,
  fields: readonly Key[],
  label: string,
): Record<Key, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).sort().join('\0') !== [...fields].sort().join('\0')
  )
    throw new Error(`${label}字段必须精确匹配当前格式`)
  return value as Record<Key, unknown>
}

function validRunId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/u.test(value)
}

export function verifyBusinessTestReceipt(
  value: unknown,
  expected: { server: BusinessServer; runId: string },
) {
  const receipt = exactObject(
    value,
    ['format_version', 'kind', 'fixture', 'server', 'run_id', 'status', 'runs'],
    'Business 浏览器测试收据',
  )
  if (
    receipt.format_version !== 1 ||
    receipt.kind !== 'business-browser-tests' ||
    receipt.fixture !== 'business' ||
    (receipt.server !== 'dev' && receipt.server !== 'preview') ||
    !validRunId(receipt.run_id) ||
    receipt.status !== 'passed' ||
    receipt.server !== expected.server ||
    receipt.run_id !== expected.runId ||
    !Array.isArray(receipt.runs) ||
    receipt.runs.length !== 4
  )
    throw new Error('Business 浏览器测试收据与当前运行不一致')

  const titles = new Set<string>()
  const scenarios: unknown[] = []
  const runs: unknown[] = receipt.runs
  for (const item of runs) {
    const run = exactObject(item, runFields, 'Business 浏览器测试明细')
    if (
      !Array.isArray(run.title) ||
      run.title.length !== 1 ||
      run.title.some((part: unknown) => typeof part !== 'string' || !part.trim()) ||
      run.status !== 'passed' ||
      run.retry !== 0 ||
      !Array.isArray(run.scenarios) ||
      run.scenarios.length === 0 ||
      run.scenarios.some((scenario: unknown) => typeof scenario !== 'string' || !scenario)
    )
      throw new Error('Business 浏览器测试包含失败、跳过、重试或无效标题')
    const title = JSON.stringify(run.title)
    if (titles.has(title)) throw new Error('Business 浏览器测试标题重复')
    const name: unknown = run.title[0]
    if (
      typeof name !== 'string' ||
      !Object.hasOwn(requiredBusinessTests, name) ||
      JSON.stringify(run.scenarios) !== JSON.stringify(requiredBusinessTests[name])
    )
      throw new Error('Business 浏览器测试标题与场景不匹配')
    titles.add(title)
    scenarios.push(...run.scenarios)
  }
  const titleNames = new Set(
    [...titles].map((title) => {
      const decoded: unknown[] = JSON.parse(title)
      return decoded[0]
    }),
  )
  if (titleNames.size !== Object.keys(requiredBusinessTests).length)
    throw new Error('Business 浏览器测试标题集合不完整')
  const names = new Set(scenarios)
  if (
    scenarios.length !== requiredBusinessScenarios.length ||
    names.size !== requiredBusinessScenarios.length ||
    !requiredBusinessScenarios.every((name) => names.has(name))
  )
    throw new Error('Business 浏览器场景缺失、重复或包含未知值')
  return receipt
}

function publish(pathname: string, value: unknown) {
  const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n')
  const descriptor = openSync(pathname, 'wx')
  try {
    writeFileSync(descriptor, bytes)
    fsyncSync(descriptor)
  } finally {
    closeSync(descriptor)
  }
}

export default class BusinessReporter implements Pick<Reporter, 'onTestEnd'> {
  runs: BusinessRun[] = []
  declare output: string
  declare server: BusinessServer
  declare runId: string

  constructor({
    output,
    server,
    runId,
  }: { output?: unknown; server?: unknown; runId?: unknown } = {}) {
    if (
      (server !== 'dev' && server !== 'preview') ||
      !validRunId(runId) ||
      typeof output !== 'string'
    )
      throw new Error('Business reporter 缺少 server、run id 或输出文件')
    const parent = evidenceDirectory(path.dirname(path.resolve(output)), 'Business 测试结果目录')
    this.output = path.join(parent, path.basename(output))
    if (existsSync(this.output)) throw new Error('Business 测试收据必须使用全新 run id')
    this.server = server
    this.runId = runId
  }

  onTestEnd(
    test: Pick<TestCase, 'titlePath' | 'annotations'>,
    result: Pick<TestResult, 'status' | 'retry'>,
  ) {
    this.runs.push({
      title: [test.titlePath().at(-1)],
      status: result.status,
      retry: result.retry,
      scenarios: test.annotations
        .filter((item) => item.type === 'business-scenario')
        .map((item) => item.description),
    })
  }

  onEnd(result: Pick<FullResult, 'status'>): { status: 'failed' } | undefined {
    const receipt = {
      format_version: 1,
      kind: 'business-browser-tests',
      fixture: 'business',
      server: this.server,
      run_id: this.runId,
      status: result.status,
      runs: this.runs,
    }
    try {
      verifyBusinessTestReceipt(receipt, { server: this.server, runId: this.runId })
      publish(this.output, receipt)
    } catch (error) {
      console.error(error instanceof Error ? error.message : 'Business 测试收据生成失败')
      return { status: 'failed' }
    }
  }
}
