import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import type { CheckTask } from '../check-plan.ts'

const source = String.raw`
import fs from 'node:fs'
import promises from 'node:fs/promises'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
const { runCheck } = await import(process.argv[1])
const { parseArguments } = await import(process.argv[2])
const forbidden = () => { throw new Error('plan 禁止输入读取、写入或派生进程') }
for (const name of [
  'readFileSync', 'writeFileSync', 'lstatSync', 'realpathSync', 'mkdirSync',
  'openSync', 'renameSync', 'existsSync', 'readdirSync', 'statSync',
  'readFile', 'writeFile', 'open', 'mkdir', 'access',
]) fs[name] = forbidden
for (const name of ['readFile', 'writeFile', 'open', 'mkdir', 'access', 'stat', 'lstat']) {
  promises[name] = forbidden
}
for (const name of ['execFileSync', 'spawnSync', 'spawn', 'exec']) childProcess[name] = forbidden
syncBuiltinESMExports()
await runCheck(parseArguments(JSON.parse(process.argv[3])))
`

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
          '--input-type=module',
          '-e',
          source,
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
