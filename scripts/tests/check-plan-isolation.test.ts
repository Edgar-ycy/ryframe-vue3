import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import type { CheckTask } from '../check-plan.ts'

const childEntry = fileURLToPath(new URL('./check-plan-isolation-child.ts', import.meta.url))

test('普通、生成页面与 ctx contract/full 的 plan 不读输入、不落盘、不派生进程', () => {
  for (const stage of ['contract', 'full', 'unit', 'browser']) {
    for (const consumer of [false, true]) {
      if (consumer && ['unit', 'browser'].includes(stage)) continue
      const args = [
        stage === 'full' ? '--full' : '--stage',
        ...(stage === 'full' ? [] : [stage]),
        '--plan',
      ]
      if (consumer) args.push('--consumer-context', 'missing-secret-context.json')
      if (stage === 'browser')
        args.push('--real', '--generated', '--spec', 'generated-catalog-page.spec.ts')
      const result = spawnSync(
        process.execPath,
        [
          childEntry,
          new URL('../check.ts', import.meta.url).href,
          new URL('../check-plan.ts', import.meta.url).href,
          JSON.stringify(args),
        ],
        { encoding: 'utf8', windowsHide: true },
      )
      assert.equal(result.status, 0, result.stderr)
      const plan: { stage: string; tasks: CheckTask[] } = JSON.parse(result.stdout)
      assert.equal(plan.stage, stage)
      assert.equal(
        plan.tasks.some((task) => task.name === 'consumer-proof'),
        consumer,
      )
      if (consumer) assert.equal(plan.tasks[1].name, 'consumer-proof')
      if (stage === 'browser') {
        const { node } = plan.tasks[0]
        assert.ok(node)
        assert.ok(node.includes('--generated'))
        assert.deepEqual(node.slice(-2), ['--spec', 'generated-catalog-page.spec.ts'])
      }
    }
  }
})
