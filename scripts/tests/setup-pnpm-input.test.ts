import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../setup-pnpm-input.ts', import.meta.url))

function fixture(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'setup pnpm input '))
  context.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

function invoke(directory: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: directory,
    encoding: 'utf8',
  })
  assert.equal(result.error, undefined)
  return result
}

test('读取带空格目录中的固定 pnpm 版本并保留预发布后缀', (context) => {
  const directory = fixture(context)
  const manifest = join(directory, 'package.json')
  for (const [packageManager, version] of [
    ['pnpm@12.8.1', '12.8.1'],
    ['pnpm@12.8.1+sha512.ABC', '12.8.1'],
    ['pnpm@0.1.0-rc.1+sha512.ABC', '0.1.0-rc.1'],
  ]) {
    writeFileSync(manifest, `\uFEFF${JSON.stringify({ packageManager })}\r\n`)
    const result = invoke(directory, 'version')
    assert.equal(result.status, 0)
    assert.equal(result.stdout, version)
    assert.equal(result.stderr, '')
  }
})

test('固定版本缺失或无效时拒绝输出', (context) => {
  const directory = fixture(context)
  for (const packageManager of [
    undefined,
    'npm@12.8.1',
    'pnpm@^12.8.1',
    'pnpm@12.8',
    'pnpm@12.8.1+',
  ]) {
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ packageManager }))
    const result = invoke(directory, 'version')
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /packageManager must declare an exact pnpm version/u)
  }
})

test('缓存指纹按原顺序拼接三个清单的原始字节', (context) => {
  const directory = fixture(context)
  const manifest = Buffer.from('{ "packageManager": "pnpm@12.8.1" }\r\n')
  const lockfile = Buffer.from([0x0a, 0xff, 0x0d, 0x0a])
  const workspace = Buffer.from('packages:\n  - "packages/*"\n')
  writeFileSync(join(directory, 'package.json'), manifest)
  writeFileSync(join(directory, 'pnpm-lock.yaml'), lockfile)
  writeFileSync(join(directory, 'pnpm-workspace.yaml'), workspace)

  const result = invoke(directory, 'fingerprint')
  assert.equal(result.status, 0)
  assert.equal(
    result.stdout,
    createHash('sha256')
      .update(Buffer.concat([manifest, lockfile, workspace]))
      .digest('hex'),
  )
  assert.equal(result.stderr, '')
})

test('缺失清单时不会产生版本或指纹', (context) => {
  const directory = fixture(context)
  const version = invoke(directory, 'version')
  assert.equal(version.status, 1)
  assert.equal(version.stdout, '')
  assert.match(version.stderr, /package\.json/u)

  writeFileSync(join(directory, 'package.json'), '{}')
  writeFileSync(join(directory, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
  const fingerprint = invoke(directory, 'fingerprint')
  assert.equal(fingerprint.status, 1)
  assert.equal(fingerprint.stdout, '')
  assert.match(fingerprint.stderr, /pnpm-workspace\.yaml/u)
})

test('缺失、未知或多余参数返回用法错误', (context) => {
  const directory = fixture(context)
  for (const args of [[], ['other'], ['version', 'fingerprint']]) {
    const result = invoke(directory, ...args)
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /<version\|fingerprint>/u)
  }
})
