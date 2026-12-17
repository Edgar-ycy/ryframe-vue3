import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { privateBrowserEnvironment, runPrivateBrowser } from '../restore-private-run.ts'

test('恢复浏览器进程拒绝继承报告重定向、加载钩子和调试输出', () => {
  const input = {
    PLAYWRIGHT_HTML_REPORT: 'PRIVATE',
    playwright_html_output_dir: 'PRIVATE',
    PW_TEST_REPORTER: 'PRIVATE',
    PW_TEST_HTML_REPORT_OPEN: 'PRIVATE',
    NODE_OPTIONS: 'PRIVATE',
    NODE_DEBUG: 'PRIVATE',
    DEBUG: 'PRIVATE',
    SSLKEYLOGFILE: 'PRIVATE',
    TMPDIR: 'PRIVATE',
    Tmp: 'PRIVATE',
    TEMP: 'PRIVATE',
    playwright_json_output_file: 'PRIVATE',
    APP_PASSWORD: 'PRIVATE',
    RYFRAME_TEST: 'PRIVATE',
    SystemRoot: 'system',
    PLAYWRIGHT_BROWSERS_PATH: 'browsers',
    PATH: 'path',
  }
  const env = privateBrowserEnvironment('controlled', input)
  assert.deepEqual(env, {
    SystemRoot: 'system',
    PLAYWRIGHT_BROWSERS_PATH: 'browsers',
    PATH: 'path',
    TEMP: 'controlled',
    TMP: 'controlled',
    TMPDIR: 'controlled',
  })
  assert.equal(input.TMPDIR, 'PRIVATE')
})

test('恢复子进程的两个输出使用排他私有文件，失败及终检冲突不回显正文且不覆盖', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-command-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  let checks = 0
  let calls = 0
  const locations = {
    directory,
    verify: () => {
      if (++checks === 2) throw new Error('PRIVATE-END')
    },
  }
  await assert.rejects(
    runPrivateBrowser(locations, async ({ stdio, env }) => {
      calls++
      assert.equal(env?.TEMP, directory)
      assert.ok(Array.isArray(stdio))
      assert.equal(stdio[0], 'ignore')
      assert.equal(typeof stdio[1], 'number')
      assert.equal(typeof stdio[2], 'number')
      fs.writeSync(stdio[1] as number, 'PRIVATE-STDOUT')
      fs.writeSync(stdio[2] as number, 'PRIVATE-STDERR')
      throw new Error('PRIVATE-PROCESS')
    }),
    (error) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /执行失败.*终检失败/u)
      assert.doesNotMatch(error.stack ?? '', /PRIVATE/u)
      assert.equal(error.cause, undefined)
      return true
    },
  )
  await assert.rejects(
    runPrivateBrowser(locations, async () => {
      calls++
    }),
    /禁止自动重试/u,
  )
  assert.equal(calls, 1)
  assert.equal(checks, 4)
  assert.equal(fs.readFileSync(path.join(directory, 'stdout.log'), 'utf8'), 'PRIVATE-STDOUT')
  assert.equal(fs.readFileSync(path.join(directory, 'stderr.log'), 'utf8'), 'PRIVATE-STDERR')
})

test('私有目录前检或退出复核失败均不可签发成功', async (t) => {
  for (const fail of [0, 1, 2]) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-checkpoint-'))
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
    let calls = 0
    let checks = 0
    const running = runPrivateBrowser(
      {
        directory,
        verify: () => {
          if (++checks === fail) throw new Error('PRIVATE')
        },
      },
      async () => {
        calls++
      },
    )
    if (fail) await assert.rejects(running, fail === 1 ? /执行失败/u : /终检失败/u)
    else await running
    assert.equal(calls, fail === 1 ? 0 : 1)
    assert.equal(checks, 2)
    if (fail === 1) assert.deepEqual(fs.readdirSync(directory), [])
  }
})
