import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildTasks } from '../build.ts'

const childEntry = fileURLToPath(new URL('./build-plan-isolation-child.ts', import.meta.url))

test('默认与 formal SHA 的 plan 均不读取文件或 Git、不写 descriptor、不派生任务', () => {
  for (const sourceCommit of [undefined, 'a'.repeat(40)]) {
    const args = ['--real', '--plan']
    if (sourceCommit) args.push('--source-commit', sourceCommit)
    const result = spawnSync(
      process.execPath,
      [childEntry, new URL('../build.ts', import.meta.url).href, JSON.stringify(args)],
      {
        env: { ...process.env, APP_ENV: 'invalid-unread-selection' },
        encoding: 'utf8',
        windowsHide: true,
      },
    )
    assert.equal(result.status, 0, result.stderr)
    const plan: { sourceCommit: string; receipt: boolean; tasks: ReturnType<typeof buildTasks> } =
      JSON.parse(result.stdout)
    assert.equal(plan.sourceCommit, sourceCommit ?? 'development')
    assert.equal(plan.receipt, true)
    assert.deepEqual(plan.tasks, buildTasks())
    assert.deepEqual(
      plan.tasks.map((task) => task.name),
      ['app-types', 'production-build'],
    )
  }
})
