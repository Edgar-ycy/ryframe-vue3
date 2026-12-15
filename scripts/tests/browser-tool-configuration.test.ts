import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import type { ExecFileSyncOptionsWithStringEncoding } from 'node:child_process'
import test from 'node:test'
import { fixture } from './application-config-fixture.ts'
import {
  configured,
  fakeBrowserChild,
  verifyGeneratedBrowserConfiguration,
} from './browser-tool-configuration-fixture.ts'
import { createBrowserControl, readBrowserControl } from '../browser-control.ts'
import { realBrowserArtifactDirectories } from '../real-browser-artifacts.ts'
import { runBrowser, parseBrowserArguments } from '../run-browser.ts'
import { loadSmokeBrowserConfiguration } from '../smoke-browser-configuration.ts'
import {
  loadRealBrowserEnvironment,
  realBrowserCredentials,
  restorePassword,
} from '../real-browser-environment.ts'

test('业务凭据由受管代理读取且公开绑定和控制文件均不包含密码', (t) => {
  const { root, input } = configured(t)
  const close = createBrowserControl(root, { real: true, fixture: 'business', server: 'preview' })
  try {
    const binding = loadRealBrowserEnvironment(root)
    assert.deepEqual(binding.workerTool, input.workerTool)
    assert.notEqual(binding.workerTool.root, binding.backendDir)
    assert.equal(binding.serverMode, 'preview')
    assert.equal(binding.fixture, 'business')
    assert.equal(binding.channel, undefined)
    assert.ok(path.isAbsolute(binding.gateEndpoint!))
    const execute = (
      _command: string,
      argv: readonly string[],
      options: ExecFileSyncOptionsWithStringEncoding,
    ) => {
      assert.equal(argv.at(-1), input.credentialEndpoint)
      assert.equal(options.encoding, 'utf8')
      return '{"password":"PRIVATE-SENTINEL"}'
    }
    const broker = execute as NonNullable<Parameters<typeof realBrowserCredentials>[1]>
    assert.equal(realBrowserCredentials(root, broker).password, 'PRIVATE-SENTINEL')
    const bytes = fs.readFileSync(path.join(root, '.local-tests/browser-control.json'), 'utf8')
    for (const value of [bytes, JSON.stringify(binding)])
      assert.doesNotMatch(value, /PRIVATE-SENTINEL/u)
    assert.throws(() => createBrowserControl(root, { real: true }), /独占/u)
  } finally {
    close()
  }
  assert.equal(readBrowserControl(root), undefined)
})

test('公开配置中的真实浏览器凭据即使被私有配置覆盖也拒绝且不回显', (t) => {
  const { root, write, input } = configured(t)
  write('config/tools.json', { real_browser: {} })
  const close = createBrowserControl(root, { real: true })
  try {
    assert.deepEqual(loadRealBrowserEnvironment(root).workerTool, input.workerTool)
  } finally {
    close()
  }
  for (const section of [
    { password: 'PRIVATE-SENTINEL' },
    { restorePasswords: { tenant: 'PRIVATE-SENTINEL' } },
    { workerTool: { root: 'PRIVATE-SENTINEL' } },
    'PRIVATE-SENTINEL',
  ]) {
    write('config/tools.json', { real_browser: section })
    assert.throws(
      () => createBrowserControl(root, { real: true }),
      (error) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /config\/tools\.json 的 real_browser/u)
        assert.doesNotMatch(error.message, /PRIVATE-SENTINEL/u)
        return true
      },
    )
    assert.equal(readBrowserControl(root), undefined)
  }
})

test('工具文件运行中漂移即失败，未知字段和坏 JSON 不回显凭据', (t) => {
  const { root, write, input } = configured(t)
  const close = createBrowserControl(root, { real: true })
  const file = path.join(root, '.local-tests/frontend-tools.json')
  const original = fs.readFileSync(file)
  write('.local-tests/frontend-tools.json', {
    real_browser: { ...input, credentialEndpoint: 'http://127.0.0.1:49153/v1/credentials' },
  })
  assert.throws(() => loadRealBrowserEnvironment(root), /漂移/u)
  fs.writeFileSync(file, original)
  close()
  for (const text of [
    '{"real_browser":{"credentialEndpoint":"PRIVATE-SENTINEL",',
    JSON.stringify({ real_browser: { ...input, wrong: 'PRIVATE-SENTINEL' } }),
    JSON.stringify({ real_browser: { ...input, python: 'PRIVATE-SENTINEL' } }),
  ]) {
    fs.writeFileSync(file, text)
    assert.throws(
      () => loadRealBrowserEnvironment(root),
      (error) => !(error as Error).message.includes('PRIVATE-SENTINEL'),
    )
  }
})

test('控制文件被替换时保留现场，不清理其他控制器的证据', (t) => {
  const { root } = configured(t)
  const close = createBrowserControl(root, {})
  const file = path.join(root, '.local-tests/browser-control.json')
  fs.writeFileSync(file, '{}')
  assert.throws(close, /发生变化/u)
  assert.equal(fs.readFileSync(file, 'utf8'), '{}')
})

test('smoke 每次分配新代次，CLI 模式使用受管文件传递', (t) => {
  const { root, write } = fixture(t)
  write('config/tools.json', { browser_smoke: { channel: 'chromium', serverMode: 'dev' } })
  const attempts: ReturnType<typeof loadSmokeBrowserConfiguration>['attempt'][] = []
  for (let index = 0; index < 2; index += 1) {
    const close = createBrowserControl(root, { server: 'preview' })
    try {
      const config = loadSmokeBrowserConfiguration(root)
      assert.equal(config.serverMode, 'preview')
      assert.equal(config.channel, undefined)
      assert.equal(config.attempt, loadSmokeBrowserConfiguration(root).attempt)
      attempts.push(config.attempt)
    } finally {
      close()
    }
  }
  assert.notEqual(attempts[0], attempts[1])
})

test('外部代理保留显式 IPC 绑定；无效配置在假进程启动前失败并清理控制文件', async (t) => {
  const { root, write, input } = configured(t)
  const gateEndpoint =
    process.platform === 'win32' ? '\\\\.\\pipe\\external-unit' : '/tmp/external-unit.sock'
  write('.local-tests/frontend-tools.json', {
    real_browser: { ...input, baseURL: 'http://127.0.0.1:49152', gateEndpoint },
  })
  const close = createBrowserControl(root, { real: true })
  try {
    assert.equal(loadRealBrowserEnvironment(root).gateEndpoint, gateEndpoint)
  } finally {
    close()
  }
  write('.local-tests/frontend-tools.json', { real_browser: { ...input, password: '' } })
  await assert.rejects(
    runBrowser({ real: true }, root, () => assert.fail('无效配置不得启动进程')),
    /凭据/u,
  )
  assert.equal(readBrowserControl(root), undefined)
})

test('普通真实浏览器仍从本机工具配置读取显式凭据', (t) => {
  const { root, write, input } = configured(t)
  write('.local-tests/frontend-tools.json', {
    real_browser: {
      ...input,
      fixture: 'core',
      runId: undefined,
      credentialEndpoint: undefined,
      password: 'CORE-PRIVATE',
      restorePasswords: { restored: 'RESTORE-SECRET' },
    },
  })
  assert.equal(realBrowserCredentials(root).password, 'CORE-PRIVATE')
  assert.equal(restorePassword('restored', root), 'RESTORE-SECRET')
  assert.throws(() => restorePassword('unknown', root), /密码/u)
})

test('受管 core 复验按控制器代次保存报告与结果，保留原产物', async (t) => {
  const { root, write, input } = configured(t)
  write('.local-tests/frontend-tools.json', {
    real_browser: {
      ...input,
      fixture: 'core',
      runId: undefined,
      credentialEndpoint: undefined,
      password: 'CORE-PRIVATE',
    },
  })
  const options = parseBrowserArguments(['--real', '--fixture', 'core', '--server', 'dev'])
  const attempts: ReturnType<typeof realBrowserArtifactDirectories>[] = []
  for (const sentinel of ['first', 'second']) {
    await runBrowser(options, root, (_command, argv) => {
      assert.ok(argv.includes('playwright.real.config.ts'))
      const { attempt } = readBrowserControl(root)!
      const binding = loadRealBrowserEnvironment(root)
      assert.equal(binding.runId, undefined)
      const directories = realBrowserArtifactDirectories(root, binding)
      assert.deepEqual(directories, {
        reportDirectory: `.local-tests/playwright-real/report/core/dev/${attempt}`,
        resultsDirectory: `.local-tests/playwright-real/results/core/dev/${attempt}`,
      })
      for (const directory of Object.values(directories)) {
        fs.mkdirSync(path.join(root, directory), { recursive: true })
        fs.writeFileSync(path.join(root, directory, 'sentinel'), sentinel, { flag: 'wx' })
      }
      attempts.push(directories)
      return fakeBrowserChild(0)
    })
    assert.equal(readBrowserControl(root), undefined)
  }
  assert.notEqual(attempts[0].reportDirectory, attempts[1].reportDirectory)
  assert.notEqual(attempts[0].resultsDirectory, attempts[1].resultsDirectory)
  for (const directory of Object.values(attempts[0]))
    assert.equal(fs.readFileSync(path.join(root, directory, 'sentinel'), 'utf8'), 'first')
  const binding = loadRealBrowserEnvironment(root)
  const direct = realBrowserArtifactDirectories(root, binding)
  assert.match(direct.reportDirectory, /\/core\/dev\/[a-f0-9-]{36}$/u)
  assert.notEqual(
    direct.reportDirectory,
    realBrowserArtifactDirectories(root, binding).reportDirectory,
  )
})

test('显式 runId 的已有产物和产物路径上的链接在 Playwright 启动前拒绝', async (t) => {
  for (const location of ['report', 'results', 'link', 'ancestor']) {
    const { root, write, input } = configured(t)
    write('.local-tests/frontend-tools.json', {
      real_browser: {
        ...input,
        fixture: 'core',
        credentialEndpoint: undefined,
        password: 'CORE-PRIVATE',
      },
    })
    const ancestor = location === 'ancestor'
    const isLink = location === 'link' || ancestor
    const kind = isLink ? 'results' : location
    const relative = `.local-tests/playwright-real/${kind}/core/dev/${input.runId}`
    const destination = path.join(root, relative)
    const link = ancestor ? path.dirname(destination) : destination
    const target = path.join(root, 'artifact-link-target')
    if (isLink) {
      if (ancestor) {
        fs.mkdirSync(target)
        fs.writeFileSync(path.join(target, 'sentinel'), location)
      }
      fs.mkdirSync(path.dirname(link), { recursive: true })
      fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
    } else {
      fs.mkdirSync(destination, { recursive: true })
      fs.writeFileSync(path.join(destination, 'sentinel'), location)
    }
    await assert.rejects(
      runBrowser(parseBrowserArguments(['--real']), root, () =>
        assert.fail('存在产物或链接时不得启动 Playwright'),
      ),
      ancestor
        ? /真实浏览器产物目录.*(?:链接|重解析)/u
        : (error) => (error as Error).message.includes(`真实浏览器产物目录已存在：${relative}`),
    )
    assert.equal(readBrowserControl(root), undefined)
    if (isLink) assert.ok(fs.lstatSync(link).isSymbolicLink())
    else assert.equal(fs.readFileSync(path.join(destination, 'sentinel'), 'utf8'), location)
    if (ancestor) {
      assert.deepEqual(fs.readdirSync(target), ['sentinel'])
      assert.equal(fs.readFileSync(path.join(target, 'sentinel'), 'utf8'), location)
    }
  }
})

test('运行器保留失败语义和清理，使用假进程不启动浏览器或服务', async (t) => {
  const { root } = configured(t)
  for (const status of [0, 9]) {
    const running = runBrowser(
      parseBrowserArguments(['--real', '--server', 'preview']),
      root,
      (command, argv) => {
        assert.ok(command)
        assert.ok(argv.includes('playwright.real.config.ts'))
        assert.ok(readBrowserControl(root))
        assert.deepEqual(realBrowserArtifactDirectories(root, loadRealBrowserEnvironment(root)), {
          reportDirectory: '.local-tests/playwright-real/report/business/preview/unit-run',
          resultsDirectory: '.local-tests/playwright-real/results/business/preview/unit-run',
        })
        return fakeBrowserChild(status)
      },
    )
    if (status) await assert.rejects(running, /9/u)
    else await running
    assert.equal(readBrowserControl(root), undefined)
  }
  for (const argv of [
    ['--fixture', 'core'],
    ['--real', '--real'],
    ['--server', 'bad'],
    ['--real', '--fixture', 'core', '--fixture', 'business'],
  ])
    assert.throws(() => parseBrowserArguments(argv))
})

test(
  '生成页面运行器独占执行专用 config，拒绝恢复和业务凭据且不留下控制文件',
  verifyGeneratedBrowserConfiguration,
)
