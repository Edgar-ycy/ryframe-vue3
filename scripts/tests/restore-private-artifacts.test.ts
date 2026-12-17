import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import {
  parseRestoreAcl,
  protectRestoreArtifacts,
  protectRestoreParent,
} from '../restore-private-artifacts.ts'

const sid = 'S-1-5-21-123-456-789-1001'
const entry = { sid, kind: 0, rights: 0x001f01ff, flags: 3 }
const descriptor = { current_sid: sid, owner_sid: sid, protected: true, entries: [entry] }

function command(stdout: string) {
  return { status: 0, signal: null, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) }
}

function receipt(result: unknown = descriptor) {
  return JSON.stringify({ result, error: null }) + '\n'
}

function safeFailure(error: unknown) {
  assert.ok(error instanceof Error)
  assert.match(error.message, /^恢复私有证据目录/u)
  assert.doesNotMatch(error.message, /PRIVATE|S-1-|[\\/]/u)
  assert.equal(error.stack, `Error: ${error.message}`)
  assert.equal(error.cause, undefined)
  return true
}

test('Windows 只接受当前用户持有、受保护且仅向对象和容器继承完全控制的 ACL', () => {
  assert.equal(parseRestoreAcl(command(receipt())), sid)
  for (const change of [
    { owner_sid: 'S-1-5-18' },
    { current_sid: 'S-1-5-18' },
    { protected: false },
    { protected: 1 },
    { entries: [] },
    { entries: null },
    { entries: [entry, { ...entry, sid: 'S-1-5-18' }] },
    { extension: 'PRIVATE' },
  ]) {
    assert.throws(
      () => parseRestoreAcl(command(receipt({ ...descriptor, ...change }))),
      safeFailure,
    )
  }
  for (const change of [
    { kind: 1 },
    { kind: 42 },
    { sid: 'S-1-5-18' },
    { rights: '2032127' },
    { rights: 0x001f01fe },
    { flags: 0 },
    { flags: 1 },
    { flags: 2 },
    { flags: 19 },
    { inherited: false },
  ]) {
    const result = { ...descriptor, entries: [{ ...entry, ...change }] }
    assert.throws(() => parseRestoreAcl(command(receipt(result))), safeFailure)
  }
})

test('Windows 拒绝伪造 SID、字段污染、非唯一或异常子进程响应，不转发原始诊断', () => {
  const body = receipt()
  for (const invalid of [
    '',
    'PRIVATE',
    'S-1-05-18',
    'S-1-5-01',
    'S-1-5-4294967296',
    'S-1-281474976710656-1',
    'S-1-5' + '-0'.repeat(16),
    'S-1-5',
  ]) {
    assert.throws(() => parseRestoreAcl(command(body.replaceAll(sid, invalid))), safeFailure)
  }
  for (const stdout of [
    body + body,
    body.replace('"error":null', '"error":null,"error":null'),
    body.replace('"error":null', '"error":"PRIVATE"'),
    body.replace('"kind":0', '"kind":0,"kind":0'),
    body.replace('"flags":3', '"flags":3.0'),
    body.replace(',"error":null', ''),
    body.replace('"error":null', '"error":null,"extra":"PRIVATE"'),
    body + 'PRIVATE',
    'PRIVATE' + body,
    'null\n',
  ]) {
    assert.throws(() => parseRestoreAcl(command(stdout)), safeFailure)
  }
  for (const change of [
    { status: 1 },
    { status: null },
    { signal: 'SIGTERM' as const },
    { error: new Error('PRIVATE') },
    { stdout: Buffer.from([0xff]) },
    { stdout: Buffer.alloc(1024 * 1024 + 1) },
    { stderr: Buffer.from('PRIVATE') },
  ]) {
    assert.throws(() => parseRestoreAcl({ ...command(body), ...change }), safeFailure)
  }
})

function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(realpathSync.native(tmpdir()), 'PRIVATE-restore-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const local = path.join(root, '.local-tests')
  mkdirSync(local)
  const directory = path.join(local, 'playwright-real')
  const tool = {
    root,
    executable: path.join(root, 'PRIVATE'),
    verifyUnchanged: () => assert.fail('纯解析和 Unix 目录用例不能调用 Windows 工具'),
  }
  return { root, directory, tool }
}

test('只验时不创建，路径白名单之外的父目录不得写入', (t) => {
  const { root, directory, tool } = fixture(t)
  assert.throws(() => protectRestoreArtifacts(root, tool, false), safeFailure)
  assert.equal(existsSync(directory), false)
  for (const item of [
    '',
    'results/..',
    'report/core/test',
    'report/core/dev/id',
    'results/business',
    'results\\core',
    'private-PRIVATE',
    'report/private-' + randomUUID(),
  ]) {
    assert.throws(() => protectRestoreParent(root, tool, item, true), safeFailure)
  }
  assert.equal(existsSync(directory), false)
})

const unix = { skip: process.platform === 'win32' }

test('Unix 只建当前一级，现有原件保持不变，复核拒绝权限变化和同名替换', unix, (t) => {
  const { root, directory, tool } = fixture(t)
  const check = protectRestoreArtifacts(root, tool, true)
  assert.equal(lstatSync(directory).mode & 0o7777, 0o700)
  assert.throws(() => protectRestoreParent(root, tool, 'results/core', true), safeFailure)
  const parents = ['report', 'report/core', 'report/core/dev', 'results', 'results/core']
  for (const relative of [...parents, 'results/core/preview', 'private-' + randomUUID()]) {
    const inspect = protectRestoreParent(root, tool, relative, true)
    const child = path.join(directory, relative)
    assert.equal(lstatSync(child).mode & 0o7777, 0o700)
    protectRestoreParent(root, tool, relative, false)()
    inspect()
  }
  const original = path.join(directory, 'kept')
  writeFileSync(original, 'PRIVATE')
  protectRestoreArtifacts(root, tool, true)()
  check()
  assert.equal(readFileSync(original, 'utf8'), 'PRIVATE')
  chmodSync(directory, 0o750)
  assert.throws(check, safeFailure)
  assert.throws(() => protectRestoreArtifacts(root, tool, true), safeFailure)
  assert.equal(lstatSync(directory).mode & 0o7777, 0o750)
  chmodSync(directory, 0o700)
  renameSync(directory, directory + '-original')
  mkdirSync(directory, { mode: 0o700 })
  assert.throws(check, safeFailure)
})

test('Unix 拒绝目录和任一上层链接，不在链接目标补建目录', unix, (t) => {
  const { root, directory, tool } = fixture(t)
  const other = path.join(root, 'PRIVATE')
  mkdirSync(other, { mode: 0o700 })
  symlinkSync(other, directory)
  assert.throws(() => protectRestoreArtifacts(root, tool, true), safeFailure)
  assert.throws(() => protectRestoreParent(root, tool, 'report', true), safeFailure)
  assert.equal(existsSync(path.join(other, 'report')), false)
})
