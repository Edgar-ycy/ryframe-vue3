import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { registerHooks } from 'node:module'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { createBrowserControl, readBrowserControl as originalControl } from '../browser-control.ts'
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
  const control = originalControl(root)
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

export { validateWorkerTool } from '../real-browser-environment.ts'
export function readBrowserControl(root: string) {
  return { ...originalControl(root), owner: process.pid + 1 }
}
export function loadRealBrowserEnvironment(root: string) {
  return {
    restore: {
      coordinatorDir: root,
      runtimeReceipt: path.join(root, 'runtime.json'),
      targetPlan: path.join(root, 'target.json'),
    },
    runtimeDir: path.join(root, '.local-tests', 'artifacts'),
  }
}

type Start = { input: string; timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv }
const launches: Start[] = []
let exit = 0
export function spawnSync(program: string, args: string[], options: Start) {
  launches.push(options)
  assert.equal(program, process.execPath)
  assert.equal(args.length, 1)
  assert.equal(path.basename(args[0]), 'restore-window-client.ts')
  assert.deepEqual(options.env, { SystemRoot: process.env.SystemRoot })
  const stdout = options.input.includes('"action"') ? '{"ok":true}' : 'verified\n'
  return {
    status: exit,
    signal: null,
    stdout: Buffer.from(stdout),
    stderr: Buffer.from(exit ? 'PRIVATE ' + secret : ''),
  }
}

export function execFile(
  program: string,
  args: string[],
  options: Omit<Start, 'input'>,
  callback: (error: Error | null, stdout: Buffer, stderr: Buffer) => void,
) {
  return {
    stdin: {
      on() {},
      end(input: string) {
        const reply = spawnSync(program, args, { ...options, input })
        queueMicrotask(() =>
          callback(exit ? new Error('PRIVATE') : null, reply.stdout, reply.stderr),
        )
      },
    },
  }
}

test('只在本轮子进程窗口内发送目标请求，标准输入不附加路径，失败无回退', async (t) => {
  const entry = new URL('../restore-window.ts?child', import.meta.url).href
  const ports = new Set([
    'node:child_process',
    './browser-control.ts',
    './real-browser-environment.ts',
  ])
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === entry && ports.has(specifier))
        return { url: import.meta.url, shortCircuit: true }
      return nextResolve(specifier, context)
    },
  })
  t.after(() => hooks.deregister())
  const { windowTool, requestWindowTarget, requestWindowArtifact } = (await import(
    entry
  )) as typeof import('../restore-window.ts')
  const { root, directory, session, close } = setup(t)
  const file = path.join(root, '.local-tests/frontend-origin-tool.json')
  const bytes = JSON.stringify({ executable: { path: path.join(root, 'native.exe') } })
  fs.writeFileSync(file, bytes, { flag: 'wx' })
  const binding = { path: file, bytes: Buffer.byteLength(bytes), sha256: hash(bytes) }
  const active = { ...session, binding: binding.sha256 }
  const { runtimeDir, restore } = loadRealBrowserEnvironment(root)
  const snapshot = {
    action: 'snapshot',
    job: '42',
    directory: runtimeDir,
    receipt: path.join(runtimeDir, 'export-artifact-42.json'),
  } as const
  let held: ReturnType<typeof windowTool> | undefined
  try {
    await withWindowFile(root, directory, active, async () => {
      const tool = windowTool({ root, binding }, root)
      held = tool
      assert.equal(
        requestWindowTarget(tool, {
          action: 'authority',
          job: '',
          backend: root,
          runtime: restore.runtimeReceipt,
          target: restore.targetPlan,
        }),
        '{"ok":true}',
      )
      const deadline = performance.now() + 45_000
      await assert.rejects(requestWindowArtifact(tool, snapshot, performance.now()), redacted)
      assert.equal(launches.length, 2)
      const reply = requestWindowArtifact(tool, snapshot, deadline)
      assert.ok(reply instanceof Promise)
      assert.equal(await reply, '{"ok":true}')
      for (const invalid of [
        { ...snapshot, job: '43' },
        { ...snapshot, receipt: path.join(root, 'export-artifact-42.json') },
        { ...snapshot, directory: root },
      ])
        await assert.rejects(requestWindowArtifact(tool, invalid, deadline), redacted)
      await assert.rejects(requestWindowArtifact({ ...tool }, snapshot, deadline), redacted)
      assert.equal(launches.length, 3)
      exit = 1
      await assert.rejects(requestWindowArtifact(tool, snapshot, deadline), redacted)
    })
    assert.ok(held)
    const original = held
    await assert.rejects(
      requestWindowArtifact(original, snapshot, performance.now() + 45_000),
      redacted,
    )
    assert.equal(launches.length, 4)
    for (const [index, { input, timeout, maxBuffer }] of launches.entries()) {
      const operation = [
        undefined,
        { action: 'authority', job: '' },
        { action: 'snapshot', job: '42' },
      ]
      assert.equal(input, JSON.stringify({ ...active, ...operation[Math.min(index, 2)] }) + '\n')
      if (index < 2) assert.equal(timeout, [40000, 300000][index])
      else assert.ok(timeout > 0 && timeout <= 45_000)
      assert.equal(maxBuffer, [4096, 1048576, 65536, 65536][index])
    }
  } finally {
    close()
  }
})
