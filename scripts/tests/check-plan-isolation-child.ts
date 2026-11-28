import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import fs from 'node:fs'
import promises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import process from 'node:process'

const [checkModule, planModule, rawArguments] = process.argv.slice(2)
assert.ok(checkModule && planModule && rawArguments)
const { runCheck }: typeof import('../check.ts') = await import(checkModule)
const { parseArguments }: typeof import('../check-plan.ts') = await import(planModule)
assert.equal(typeof runCheck, 'function')
assert.equal(typeof parseArguments, 'function')

const forbidden = () => {
  throw new Error('plan 禁止输入读取、写入或派生进程')
}
for (const name of [
  'readFileSync',
  'writeFileSync',
  'lstatSync',
  'realpathSync',
  'mkdirSync',
  'openSync',
  'renameSync',
  'existsSync',
  'readdirSync',
  'statSync',
  'readFile',
  'writeFile',
  'open',
  'mkdir',
  'access',
] as const) {
  assert.ok(Reflect.set(fs, name, forbidden))
}
for (const name of ['readFile', 'writeFile', 'open', 'mkdir', 'access', 'stat', 'lstat'] as const) {
  assert.ok(Reflect.set(promises, name, forbidden))
}
for (const name of ['execFileSync', 'spawnSync', 'spawn', 'exec'] as const) {
  assert.ok(Reflect.set(childProcess, name, forbidden))
}
syncBuiltinESMExports()

const args: unknown = JSON.parse(rawArguments)
assert.ok(Array.isArray(args) && args.every((arg: unknown) => typeof arg === 'string'))
await runCheck(parseArguments(args))
