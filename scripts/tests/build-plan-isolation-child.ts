import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import process from 'node:process'

const [buildModule, rawArguments] = process.argv.slice(2)
assert.ok(buildModule && rawArguments)
const { parseBuildArguments, runBuild }: typeof import('../build.ts') = await import(buildModule)
assert.equal(typeof parseBuildArguments, 'function')
assert.equal(typeof runBuild, 'function')

const forbidden = () => {
  throw new Error('plan 禁止文件 IO、Git 或派生进程')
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
] as const) {
  assert.ok(Reflect.set(fs, name, forbidden))
}
for (const name of ['execFileSync', 'spawnSync', 'spawn', 'exec'] as const) {
  assert.ok(Reflect.set(childProcess, name, forbidden))
}
syncBuiltinESMExports()

const args: unknown = JSON.parse(rawArguments)
assert.ok(Array.isArray(args) && args.every((arg: unknown) => typeof arg === 'string'))
const result = runBuild('/must-not-be-read', parseBuildArguments(args))
console.log(JSON.stringify(result))
