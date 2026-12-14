import path from 'node:path'

const stages = ['contract', 'static', 'unit', 'build', 'browser', 'full'] as const
type CheckStage = (typeof stages)[number]

type CheckOptions = {
  generated?: boolean
  spec?: string
  consumerContext?: string
} & (
  | { real: true; fixture: string; server: string }
  | { real?: false; fixture?: never; server?: never }
)

export type CheckArguments = CheckOptions & { full: boolean; stage: CheckStage; plan: boolean }

export type CheckTask =
  | { name: string; node: string[]; args?: never; dependsOn?: string[] }
  | { name: string; args: string[]; node?: never }
  | { name: 'contract'; node?: never; args?: never }

function isCheckStage(value: string): value is CheckStage {
  return stages.some((stage) => stage === value)
}

export function parseArguments(argv: string[]): CheckArguments {
  let stage = 'contract'
  let full = false
  let explicitStage = false
  let plan = false
  let real = false
  let generated = false
  let spec: string | undefined
  let fixture: string | undefined
  let server: string | undefined
  let consumerContext: string | undefined
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index]
    if (value === '--generated') {
      if (generated) throw new Error('--generated 不能重复')
      generated = true
      continue
    }
    if (value === '--spec') {
      if (spec !== undefined) throw new Error('--spec 不能重复')
      spec = argv[++index]
      if (!spec || !/^[a-z0-9]+(?:-[a-z0-9]+)*\.spec\.ts$/.test(spec))
        throw new Error('--spec 必须为生成页面测试文件名')
      continue
    }
    if (value === '--consumer-context') {
      if (consumerContext !== undefined) throw new Error('--consumer-context 不能重复')
      consumerContext = argv[++index]
      if (!consumerContext || consumerContext.startsWith('--')) {
        throw new Error('--consumer-context 缺少文件路径')
      }
      continue
    }
    if (value === '--real') {
      real = true
      continue
    }
    if (value === '--fixture' || value === '--server') {
      const selected = argv[++index]
      const choices = value === '--fixture' ? ['core', 'business'] : ['dev', 'preview']
      if (!choices.includes(selected)) throw new Error(`${value} 必须为 ${choices.join(' 或 ')}`)
      if (value === '--fixture') fixture = selected
      else server = selected
      continue
    }
    if (value === '--plan') {
      plan = true
      continue
    }
    if (value === '--full') {
      full = true
      continue
    }
    if (value === '--stage') {
      explicitStage = true
      stage = argv[++index]
      if (!stage) throw new Error('--stage 缺少值')
      continue
    }
    throw new Error(`未知参数：${value}`)
  }
  if (full && explicitStage) throw new Error('--full 不能与 --stage 同时使用')
  const selected = full ? 'full' : stage
  if (!isCheckStage(selected)) {
    throw new Error(`未知检查阶段：${selected}`)
  }
  if ((real || fixture || server || generated) && selected !== 'browser')
    throw new Error('真实浏览器参数只能用于 browser 阶段')
  if ((fixture || server) && !real) throw new Error('--fixture 和 --server 必须与 --real 一起使用')
  if (generated && (!real || (fixture && fixture !== 'core')))
    throw new Error('--generated 必须与 --real 及 core fixture 一起使用')
  if (
    spec !== undefined &&
    (selected !== 'browser' || !generated || !real || (fixture && fixture !== 'core'))
  )
    throw new Error('--spec 仅适用于 browser --generated --real 的 core 验收')
  if (consumerContext && !['contract', 'full'].includes(selected)) {
    throw new Error('--consumer-context 只能用于 contract 或 full 阶段')
  }
  const options = {
    full,
    stage: selected,
    plan,
    ...(generated ? { generated } : {}),
    ...(spec !== undefined ? { spec } : {}),
    ...(consumerContext ? { consumerContext } : {}),
  }
  return real ? { ...options, real, fixture: fixture || 'core', server: server || 'dev' } : options
}

export function checkTasks(stage: CheckStage, options: CheckOptions = {}): CheckTask[] {
  if (
    options.generated &&
    (stage !== 'browser' || !options.real || (options.fixture && options.fixture !== 'core'))
  )
    throw new Error('--generated 仅适用于 browser 阶段的真实 core 验收')
  if (
    options.spec !== undefined &&
    (stage !== 'browser' ||
      !options.generated ||
      !options.real ||
      (options.fixture && options.fixture !== 'core') ||
      typeof options.spec !== 'string' ||
      !/^[a-z0-9]+(?:-[a-z0-9]+)*\.spec\.ts$/.test(options.spec))
  )
    throw new Error('--spec 仅接受真实 core 生成页面测试文件名')
  if (options.consumerContext && !['contract', 'full'].includes(stage)) {
    throw new Error('--consumer-context 只能用于 contract 或 full 阶段')
  }
  if (stage === 'browser' && options.real)
    return [
      {
        name: 'browser-real',
        node: [
          'scripts/run-browser.ts',
          ...(options.generated ? ['--generated'] : []),
          '--real',
          '--fixture',
          options.fixture,
          '--server',
          options.server,
          ...(options.spec !== undefined ? ['--spec', options.spec] : []),
        ],
      },
    ]
  const tasks: Record<Exclude<CheckStage, 'full'>, CheckTask[]> = {
    contract: [
      { name: 'contract' },
      ...(options.consumerContext
        ? [
            {
              name: 'consumer-proof',
              dependsOn: ['contract'],
              node: [
                'scripts/contract-tests/frontend-native-receipt.ts',
                '--consumer-context',
                options.consumerContext,
              ],
            },
          ]
        : []),
    ],
    static: [
      {
        name: 'source-size',
        node: ['scripts/devex-source-size.ts', '--root', path.resolve(import.meta.dirname, '..')],
      },
      { name: 'documentation', node: ['scripts/check-documentation.ts'] },
      { name: 'import-boundaries', node: ['scripts/check-import-boundaries.ts'] },
      { name: 'workflows', node: ['scripts/check-workflows.ts'] },
      { name: 'eslint', args: ['exec', 'eslint', '.', '--max-warnings', '0'] },
      { name: 'prettier', args: ['exec', 'prettier', '--check', '.'] },
      { name: 'stylelint', args: ['exec', 'stylelint', 'src/**/*.{vue,scss}'] },
    ],
    unit: [
      { name: 'script-tests', node: ['--test', 'scripts/tests/*.test.{ts,mts}'] },
      { name: 'test-types', args: ['exec', 'vue-tsc', '-p', 'tsconfig.test.json'] },
      { name: 'unit-coverage', args: ['exec', 'vitest', 'run', '--coverage'] },
    ],
    build: [
      { name: 'production-build', args: ['build'] },
      { name: 'bundle-budget', node: ['scripts/check-bundle-budget.ts'] },
    ],
    browser: [{ name: 'browser-smoke', node: ['scripts/run-browser.ts'] }],
  }
  if (stage === 'full') {
    return (['contract', 'static', 'unit', 'build'] as const).flatMap((name) =>
      checkTasks(name, name === 'contract' ? options : {}),
    )
  }
  if (!tasks[stage]) throw new Error(`未知检查阶段：${stage}`)
  return tasks[stage]
}
