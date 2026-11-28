import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fixture, buildEnvironment } from './restore-build-fixture.ts'
import { buildExternalReceipt, receiptPath } from '../restore-build.ts'

// 独立目标入口用于检查派生进程路径；真实 Vite 打包由 application-vite-isolation 场景覆盖。
const targetEntry = String.raw`
const fs = require('node:fs')
const path = require('node:path')
if (process.argv[2] !== 'build') throw new Error('目标入口只接受 build')
const identity = JSON.parse(fs.readFileSync('.local-tests/build/source.json', 'utf8'))
fs.writeFileSync('dist/build-identity.json', JSON.stringify({
  frontend_commit: identity.frontend_commit,
}))
fs.writeFileSync('.local-tests/target-dispatch.json', JSON.stringify({
  entry: __filename, cwd: process.cwd(), environment: process.env.APP_ENV,
}))
`

test('外部构建确实派生目标工作树的 Vite 入口，并向它传递文件选择环境', (t) => {
  const root = fixture(t, { loader: 'application-config.mjs' })
  const environment = { ...buildEnvironment(root), APP_ENV: 'test' }
  const head = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const entry = path.join(root, 'node_modules/vite/target-vite.cjs')
  fs.writeFileSync(entry, targetEntry)
  fs.writeFileSync(
    path.join(root, 'node_modules/vite/package.json'),
    JSON.stringify({ version: '7.1.7', bin: { vite: './target-vite.cjs' } }),
  )
  const receipt = buildExternalReceipt(root, head, {
    environment,
    observeToolchain: () => ({
      node: process.version,
      pnpm: { pinned: '11.20.0', observed: '11.20.0' },
      vite: '7.1.7',
    }),
  })
  const dispatched: unknown = JSON.parse(
    fs.readFileSync(path.join(root, '.local-tests/target-dispatch.json'), 'utf8'),
  )
  assert.deepEqual(dispatched, { entry, cwd: root, environment: 'test' })
  assert.equal(receipt.build.identity.frontend_commit, head)
  assert.equal(receipt.build.configuration.environment, 'test')
  assert.ok(
    receipt.sources.full.files.some((file) => file.path === 'scripts/application-config.mjs'),
  )
})

test('外部构建只接受目标 Git 来源中唯一的普通公开配置入口', (t) => {
  const root = fixture(t, { loader: null })
  const head = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const current = path.join(root, 'scripts/application-config.ts')
  const legacy = path.join(root, 'scripts/application-config.mjs')
  const identity = path.join(root, 'dist/build-identity.json')
  const before = fs.readFileSync(identity)
  const source = path.join(root, '.local-tests/build/source.json')
  const sourceBefore = Buffer.from('{"format_version":1,"frontend_commit":"development"} \n')
  fs.mkdirSync(path.dirname(source), { recursive: true })
  fs.writeFileSync(source, sourceBefore)
  const options = {
    environment: buildEnvironment(root),
    executeBuild: () => assert.fail('无效配置入口禁止派生 Vite'),
    observeToolchain: () => ({
      node: process.version,
      pnpm: { pinned: '11.20.0', observed: '11.20.0' },
      vite: '7.1.7',
    }),
  }
  const reject = (message: RegExp) => {
    assert.throws(() => buildExternalReceipt(root, head, options), message)
    assert.deepEqual(fs.readFileSync(source), sourceBefore)
    assert.deepEqual(fs.readdirSync(path.dirname(source)), ['source.json'])
  }

  reject(/唯一的公开配置入口/u)
  fs.writeFileSync(current, 'export const fixture = true\n')
  fs.writeFileSync(legacy, 'export const fixture = true\n')
  reject(/唯一的公开配置入口/u)
  fs.rmSync(legacy)

  fs.mkdirSync(legacy)
  reject(/必须是普通文件/u)
  fs.rmdirSync(legacy)

  fs.symlinkSync(
    path.join(root, 'config'),
    legacy,
    process.platform === 'win32' ? 'junction' : 'dir',
  )
  reject(/链接|重解析/u)
  fs.rmSync(legacy)

  reject(/必须属于目标 Git 来源清单/u)
  fs.appendFileSync(path.join(root, '.git/info/exclude'), '\n/scripts/application-config.ts\n')
  reject(/必须属于目标 Git 来源清单/u)
  assert.deepEqual(fs.readFileSync(identity), before)
  assert.equal(fs.existsSync(path.join(root, 'dist', receiptPath)), false)
})
