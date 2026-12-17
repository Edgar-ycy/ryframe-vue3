import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { withRestoreWindow, type WindowBinding } from '../restore-window-owner.ts'

const attempt = '74b79255-b877-4f35-89de-3c15e6343060'
const secret = 'dc'.repeat(32)
const token = 'ba'.repeat(32)
const manifest = Buffer.from('{"fixture":"来源"}\n')
const binding = createHash('sha256').update(manifest).digest('hex')
const identity = { attempt, pid: 77, binding, token }
const ready = { kind: 'source-window-ready', ...identity }
const closed = { kind: 'source-window-closed', ...identity, checks: 2 }
const line = (value: unknown) => JSON.stringify(value) + '\n'
const privateError = new Error('PRIVATE ' + secret)

function redacted(pattern: RegExp) {
  return (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.match(error.message, pattern)
    assert.doesNotMatch(error.message + error.stack + JSON.stringify(error), /PRIVATE|dcdcdcdc/u)
    assert.equal(error.cause, undefined)
    return true
  }
}

interface Response {
  first?: string
  last?: string
  code?: number | null
  signal?: string
  stderr?: string
  early?: boolean
  drift?: boolean
  fail?: boolean
  hold?: Promise<void>
}

function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'window-owner-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, '.local-tests'))
  fs.writeFileSync(path.join(root, '.local-tests/frontend-origin-tool.json'), manifest)
  let response: Response = {}
  let runs = 0
  let checks = 0
  let launches = 0
  const gitPaths: (string | undefined)[] = []
  const sent: string[] = []
  const events: string[] = []
  const calls: WindowBinding[] = []
  const tool = {
    root,
    executable: path.join(root, 'simulated.exe'),
    verifyUnchanged() {
      checks++
      events.push('verify')
      if (response.drift) throw privateError
    },
  }
  t.mock.method(os, 'platform', () => 'win32')
  type Args = Parameters<typeof childProcess.spawn>
  t.mock.method(childProcess, 'spawn', (...[program, args, options]: Args) => {
    launches++
    assert.equal(program, tool.executable)
    assert.deepEqual(args, ['__frontend-origin', 'hold-sources'])
    assert.equal(options?.cwd, root)
    assert.equal(options?.windowsHide, true)
    assert.equal(options?.stdio, 'pipe')
    assert.equal(options?.env?.APP_ENV, 'test')
    gitPaths.push(options?.env?.PATH)
    assert.ok(
      Object.keys(options?.env ?? {}).every((key) =>
        /^(?:SystemRoot|WINDIR|TEMP|TMP|APP_ENV|PATH)$/iu.test(key),
      ),
    )
    const child = Object.assign(new EventEmitter(), {
      pid: identity.pid,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    })
    const { stdin, stdout, stderr } = child
    const reply = response
    const end = async () => {
      const ended = Promise.all([once(stdout, 'end'), once(stderr, 'end')])
      stdout.end()
      stderr.end(reply.stderr ?? '')
      await ended
      await reply.hold
      const code = reply.code === undefined ? 0 : reply.code
      const signal = reply.signal ?? null
      child.emit('exit', code, signal)
      events.push('close')
      child.emit('close', code, signal)
    }
    let opened = false
    stdin.on('data', (bytes: Buffer) => {
      sent.push(bytes.toString('utf8'))
      if (opened) return
      opened = true
      const first = reply.first ?? line(ready)
      stdout.write(first.slice(0, 5))
      stdout.write(first.slice(5))
      if (reply.early) void end()
    })
    stdin.on('end', () => {
      events.push('eof')
      if (reply.early) return
      stdout.write(reply.last ?? line(closed))
      void end()
    })
    return child
  })
  return {
    tool,
    gitPaths,
    sent,
    events,
    calls,
    counts: () => ({ runs, checks, launches }),
    invoke(next: Response = {}, target?: Parameters<typeof withRestoreWindow>[5]) {
      response = next
      return withRestoreWindow(
        tool,
        attempt,
        token,
        async (current) => {
          runs++
          calls.push(current)
          events.push('run')
          if (response.fail) throw privateError
          return 123
        },
        secret,
        target,
      )
    },
  }
}

test('首帧绑定真实清单字节与工具 PID，等待 finish、EOF、正常退出及工具终检', async (t) => {
  const f = fixture(t)
  let release!: () => void
  const hold = new Promise<void>((resolve) => {
    release = resolve
  })
  const result = f.invoke({ hold })
  await nextTurn()
  assert.deepEqual(f.events, ['run', 'eof'])
  assert.deepEqual(f.gitPaths, [undefined])
  assert.deepEqual(f.sent, [
    line({ attempt, secret, root: f.tool.root, binding, bytes: manifest.length, token }),
    'finish\n',
  ])
  assert.deepEqual(f.calls, [{ ...identity, secret }])
  assert.equal(Object.isFrozen(f.calls[0]), true)
  release()
  assert.equal(await result, 123)
  assert.deepEqual(f.events, ['run', 'eof', 'close', 'verify'])
  assert.deepEqual(f.counts(), { runs: 1, checks: 1, launches: 1 })
})

test('不合规参数在启动前拒绝，不经命令参数、环境或异常回显密钥', async (t) => {
  const f = fixture(t)
  for (const [id, source, key] of [
    [attempt.toUpperCase(), token, secret],
    [attempt.replace('-4', '-3'), token, secret],
    [attempt, token.slice(1), secret],
    [attempt, token, secret.toUpperCase()],
    [attempt, token, '0'.repeat(64)],
  ]) {
    await assert.rejects(
      withRestoreWindow(f.tool, id, source, async () => assert.fail(), key),
      redacted(/启动失败/u),
    )
  }
  assert.deepEqual(f.counts(), { runs: 0, checks: 0, launches: 0 })
})

test('伪造首帧、重复行、重复字段、异常输出或未就绪中断不进入业务', async (t) => {
  const f = fixture(t)
  const cases = [
    { first: line({ ...ready, pid: 78 }) },
    { first: line({ ...ready, binding: token }) },
    { first: line({ ...ready, token: binding }) },
    { first: line({ ...ready, attempt: attempt.toUpperCase() }) },
    { first: line({ ...ready, extra: secret }) },
    { first: line(ready).replace('"pid":77', '"pid":77,"pid":77') },
    { first: line(ready) + line(ready) },
    { first: line(ready).replace('\n', '\r\n') },
    { first: 'x'.repeat(4097) },
    { first: 'PRIVATE ' + secret + '\n' },
    { first: line({ kind: 'source-window-failed', stage: 'binding' }), code: 2 },
    { first: '', early: true },
  ]
  for (const response of cases) {
    await assert.rejects(f.invoke(response), redacted(/未就绪/u))
  }
  assert.deepEqual(f.counts(), { runs: 0, checks: cases.length, launches: cases.length })
})

test('首帧超时关闭输入并等候收口，保留拒绝结果', async (t) => {
  const f = fixture(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const result = f.invoke({ first: '' })
  t.mock.timers.tick(300_000)
  await assert.rejects(result, redacted(/未就绪.*超时/u))
  assert.deepEqual(f.events, ['eof', 'close', 'verify'])
  assert.deepEqual(f.counts(), { runs: 0, checks: 1, launches: 1 })
})

test('业务失败和双故障都只收口一次，私有错误不进入公开异常', async (t) => {
  const f = fixture(t)
  await assert.rejects(f.invoke({ fail: true }), redacted(/执行失败，保留现场/u))
  await assert.rejects(
    f.invoke({
      fail: true,
      last: line({ kind: 'source-window-failed', stage: 'terminal' }),
      code: 2,
    }),
    redacted(/执行失败.*窗口终检失败.*完整终检失败/u),
  )
  await assert.rejects(f.invoke({ fail: true, drift: true }), redacted(/执行失败.*工具来源漂移/u))
  assert.equal(f.sent.filter((message) => message === 'finish\n').length, 3)
  assert.deepEqual(f.counts(), { runs: 3, checks: 3, launches: 3 })
})

test('目标失败仅公开明确登记的阶段，拒绝带附加内容的近似阶段名', async (t) => {
  const f = fixture(t)
  for (const [stage, detail] of [
    ['target_binding', /目标绑定失败/u],
    ['target_terminal', /目标完整终检失败/u],
    ['target_operation_or_terminal', /目标核验或终检失败/u],
    ['target_operation_and_checkpoint', /目标操作与检查点均失败/u],
    ['target_authority', /恢复数据只读预检失败/u],
    ['target_snapshot', /导出对象快照未确认/u],
    ['target_deleted', /对象删除核验未确认/u],
    ['target_snapshot_PRIVATE' + secret, /管道中断或输出无效/u],
  ] as const) {
    const before = f.counts().runs
    const reply = line({ kind: 'source-window-failed', stage })
    await assert.rejects(
      f.invoke(stage === 'target_binding' ? { first: reply, code: 2 } : { last: reply, code: 2 }),
      redacted(detail),
    )
    if (stage === 'target_binding') assert.equal(f.counts().runs, before)
  }
})

test('无检查、收据或进程身份漂移、进程失联及工具漂移均不可签发成功', async (t) => {
  const f = fixture(t)
  const cases: Response[] = [
    ...[0, -1, 0.5, 65_537, '1'].map((checks) => ({ last: line({ ...closed, checks }) })),
    { last: line({ ...closed, token: binding }) },
    { last: line({ ...closed, pid: 78 }) },
    { last: line({ ...closed, binding: token }) },
    { last: line({ ...closed, attempt: attempt.toUpperCase() }) },
    { last: line({ ...closed, extra: secret }) },
    { last: line(closed) + '\n' },
    { last: line(closed).trimEnd() },
    { last: '' },
    { code: 2 },
    { code: null, signal: 'SIGTERM' },
    { stderr: 'PRIVATE ' + secret },
    { drift: true },
  ]
  for (const response of cases) {
    await assert.rejects(f.invoke(response), redacted(/终检失败/u))
  }
  assert.deepEqual(f.counts(), { runs: cases.length, checks: cases.length, launches: cases.length })
})

test('目标窗口仅在首帧标准输入绑定四个路径，缺项或相对路径不启动', async (t) => {
  const f = fixture(t)
  const root = f.tool.root
  const restore = {
    backend: root,
    runtime: path.join(root, 'runtime.json'),
    target: path.join(root, 'target.json'),
    directory: path.join(root, '.local-tests', 'export'),
  }
  for (const key of Object.keys(restore)) {
    await assert.rejects(f.invoke({}, { ...restore, [key]: 'PRIVATE' }), redacted(/启动失败/u))
  }
  assert.equal(f.counts().launches, 0)
  if (process.platform === 'win32') {
    const shadow = path.join(root, 'git.exe')
    fs.writeFileSync(shadow, 'PRIVATE')
    await assert.rejects(f.invoke({}, restore), redacted(/启动失败.*Git/u))
    fs.unlinkSync(shadow)
    assert.equal(f.counts().launches, 0)
    t.mock.property(process, 'env', {
      ...process.env,
      PATH: '.;PRIVATE;',
      ProgramFiles: root,
      GIT_EXEC_PATH: root,
      GIT_CONFIG_COUNT: '1',
    })
  }
  assert.equal(await f.invoke({}, restore), 123)
  if (process.platform === 'win32') {
    assert.equal(f.gitPaths.length, 1)
    assert.match(f.gitPaths[0] ?? '', /^[a-z]:\\[^;]+\\Git\\cmd$/iu)
    assert.ok(!f.gitPaths[0]?.startsWith(root))
  }
  assert.deepEqual(f.sent, [
    line({ attempt, secret, root, binding, bytes: manifest.length, token, restore }),
    'finish\n',
  ])
  assert.deepEqual(f.calls, [{ ...identity, secret }])
})
