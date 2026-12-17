import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { createBrowserControl, readBrowserControl } from '../browser-control.ts'
import { withWindowFile } from '../restore-window.ts'
import type { WindowBinding } from '../restore-window-owner.ts'
import { hash } from './application-config-fixture.ts'
import { configured } from './browser-tool-configuration-fixture.ts'

const secret = 'd7'.repeat(32)
const windowKey = hash(secret)

function redacted(error: unknown) {
  assert.ok(error instanceof Error)
  const detail = error.message + error.stack + JSON.stringify(error)
  assert.ok(!detail.includes(secret) && !detail.includes('PRIVATE'))
  assert.equal(error.cause, undefined)
  return true
}

function setup(t: TestContext) {
  const { root } = configured(t)
  const close = createBrowserControl(root, { real: true }, windowKey)
  const control = readBrowserControl(root)
  assert.ok(control && typeof control.attempt === 'string')
  assert.equal(control.owner, process.pid)
  assert.equal(control.real, true)
  assert.equal(control.windowKey, windowKey)
  const controlFile = path.join(root, '.local-tests/browser-control.json')
  assert.equal(fs.readFileSync(controlFile).includes(secret), false)
  const session: WindowBinding = {
    attempt: control.attempt,
    pid: 12345,
    binding: 'a1'.repeat(32),
    token: 'b2'.repeat(32),
    secret,
  }
  const directory = path.join(root, '.local-tests/playwright-real', 'private-' + control.attempt)
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const file = path.join(directory, 'window.json')
  return { root, directory, session, file, controlFile, close }
}

test('受管窗口只在回调期间交接完整身份，正常和异常结束均删除原件', async (t) => {
  const { root, directory, session, file, close } = setup(t)
  try {
    for (const fail of [false, true]) {
      let calls = 0
      let observed: unknown
      let mode: number | undefined
      const result = withWindowFile(root, directory, session, async () => {
        calls++
        observed = JSON.parse(fs.readFileSync(file, 'utf8'))
        mode = fs.lstatSync(file).mode & 0o777
        if (fail) throw new Error('PRIVATE ' + secret)
      })
      if (fail) await assert.rejects(result, redacted)
      else await result
      assert.equal(calls, 1)
      assert.deepEqual(observed, session)
      if (process.platform !== 'win32') assert.equal(mode, 0o600)
      assert.deepEqual(fs.readdirSync(directory), [])
    }
  } finally {
    close()
  }
})

test('错误代次、凭据或目录在业务执行前拒绝且不创建交接文件', async (t) => {
  const { root, directory, session, close } = setup(t)
  const other = path.join(path.dirname(directory), 'private-' + randomUUID())
  fs.mkdirSync(other, { mode: 0o700 })
  let calls = 0
  const run = async () => {
    calls++
  }
  try {
    await assert.rejects(withWindowFile(root, other, session, run), redacted)
    for (const changed of [
      { ...session, attempt: randomUUID() },
      { ...session, secret: 'f3'.repeat(32) },
    ]) {
      await assert.rejects(withWindowFile(root, directory, changed, run), redacted)
    }
    assert.equal(calls, 0)
    assert.deepEqual(fs.readdirSync(directory), [])
    assert.deepEqual(fs.readdirSync(other), [])
  } finally {
    close()
  }
})

test('控制文件必须归本进程，且真实模式和密钥摘要均保持原绑定', async (t) => {
  const { root, directory, session, controlFile, close } = setup(t)
  const bytes = fs.readFileSync(controlFile)
  const control = JSON.parse(bytes.toString('utf8'))
  const other = process.pid + 1
  t.mock.method(process, 'kill', (pid: number, signal?: number | NodeJS.Signals) => {
    assert.equal(signal, 0)
    assert.ok(pid === process.pid || pid === other)
    return true
  })
  let calls = 0
  try {
    for (const changes of [{ owner: other }, { real: false }, { windowKey: undefined }]) {
      fs.writeFileSync(controlFile, JSON.stringify({ ...control, ...changes }))
      await assert.rejects(
        withWindowFile(root, directory, session, async () => {
          calls++
        }),
        redacted,
      )
    }
    assert.equal(calls, 0)
    assert.deepEqual(fs.readdirSync(directory), [])
  } finally {
    fs.writeFileSync(controlFile, bytes)
    close()
  }
})

test('不能覆盖或回收同名旧文件，即使业务尚未开始', async (t) => {
  const { root, directory, session, file, close } = setup(t)
  const original = 'PRIVATE ' + secret
  fs.writeFileSync(file, original, { flag: 'wx', mode: 0o600 })
  const before = fs.lstatSync(file, { bigint: true })
  let calls = 0
  try {
    await assert.rejects(
      withWindowFile(root, directory, session, async () => {
        calls++
      }),
      redacted,
    )
    assert.equal(calls, 0)
    assert.equal(fs.readFileSync(file, 'utf8'), original)
    assert.equal(fs.lstatSync(file, { bigint: true }).ino, before.ino)
  } finally {
    close()
  }
})

test('同内容换文件和同文件改内容均保留冲突现场，业务同时失败也不泄漏', async (t) => {
  for (const change of ['replace', 'mutate', 'mutate-and-fail']) {
    const { root, directory, session, file, close } = setup(t)
    let kept: Buffer | undefined
    let inode: bigint | undefined
    try {
      await assert.rejects(
        withWindowFile(root, directory, session, async () => {
          if (change === 'replace') {
            const moved = path.join(directory, 'original.json')
            fs.renameSync(file, moved)
            fs.copyFileSync(moved, file, fs.constants.COPYFILE_EXCL)
          } else {
            fs.writeFileSync(file, 'PRIVATE ' + secret)
          }
          kept = fs.readFileSync(file)
          inode = fs.lstatSync(file, { bigint: true }).ino
          if (change === 'mutate-and-fail') throw new Error('PRIVATE ' + secret)
        }),
        redacted,
      )
      assert.ok(kept)
      assert.deepEqual(fs.readFileSync(file), kept)
      assert.equal(fs.lstatSync(file, { bigint: true }).ino, inode)
    } finally {
      close()
    }
  }
})
