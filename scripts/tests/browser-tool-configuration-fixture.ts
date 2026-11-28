import assert from 'node:assert/strict'
import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import type { TestContext } from 'node:test'
import { fixture } from './application-config-fixture.ts'
import { readBrowserControl } from '../browser-control.ts'
import { realBrowserArtifactDirectories } from '../real-browser-artifacts.ts'
import { loadRealBrowserEnvironment } from '../real-browser-environment.mjs'
import { parseBrowserArguments, runBrowser } from '../run-browser.ts'

export function configured(t: TestContext) {
  const selected = fixture(t)
  const input = {
    scopeId: 'browser-tool-unit',
    tenantId: 'system',
    username: 'admin',
    credentialEndpoint: 'http://127.0.0.1:49152/v1/credentials',
    workerTool: {
      root: path.resolve('中文 工具来源 N'),
      binding: {
        path: path.resolve('中文 工具来源 N', '.local-tests/frontend-origin-tool.json'),
        bytes: 256,
        sha256: 'a'.repeat(64),
      },
    },
    backendDir: path.resolve('中文 业务后端 O'),
    runtimeDir: path.resolve('中文 运行目录'),
    requestCapacity: 100,
    requestWindowSeconds: 60,
    loginCapacity: 5,
    loginWindowSeconds: 60,
    loginBudgetState: path.resolve('登录 预算.json'),
    channel: 'chromium',
    fixture: 'business',
    runId: 'unit-run',
  }
  fs.mkdirSync(path.join(selected.root, '.local-tests'))
  selected.write('.local-tests/frontend-tools.json', { real_browser: input })
  return { ...selected, input }
}

export function fakeBrowserChild(status: number) {
  const child = new EventEmitter()
  queueMicrotask(() => child.emit('exit', status, null))
  return child as EventEmitter & Pick<ChildProcess, 'once'>
}

export async function verifyGeneratedBrowserConfiguration(t: TestContext): Promise<void> {
  const { root, write, input } = configured(t)
  const core = {
    ...input,
    fixture: 'core',
    runId: undefined,
    credentialEndpoint: undefined,
    password: 'CORE-PRIVATE',
  }
  const options = parseBrowserArguments(['--real', '--fixture', 'core', '--generated'])
  for (const invalid of [
    input,
    { ...core, restore: {} },
    { ...core, credentialEndpoint: input.credentialEndpoint },
  ]) {
    write('.local-tests/frontend-tools.json', { real_browser: invalid })
    await assert.rejects(runBrowser(options, root, () => assert.fail('非法组合不得启动进程')))
    assert.equal(fs.existsSync(path.join(root, '.local-tests/browser-control.json')), false)
  }
  for (const invalid of [{ spec: 'catalog.spec.ts' }, { ...options, spec: '../catalog.spec.ts' }]) {
    await assert.rejects(
      runBrowser(invalid, root, () => assert.fail('非法选择不得启动进程')),
      /spec/u,
    )
    assert.equal(readBrowserControl(root), undefined)
  }
  write('.local-tests/frontend-tools.json', { real_browser: core })
  for (const spec of [undefined, 'generated-catalog-page.spec.ts']) {
    for (const status of [0, 9]) {
      const running = runBrowser(
        { ...options, ...(spec ? { spec } : {}) },
        root,
        (_command, argv) => {
          assert.equal(argv[argv.indexOf('--config') + 1], 'playwright.generated.config.ts')
          assert.deepEqual(argv.slice(argv.indexOf('playwright')), [
            'playwright',
            'test',
            '--config',
            'playwright.generated.config.ts',
            ...(spec
              ? [
                  String.raw`(?:^|[/\\])tests[/\\]browser-generated[/\\]generated-catalog-page\.spec\.ts$`,
                ]
              : []),
          ])
          if (spec) {
            const filter = new RegExp(argv.at(-1)!)
            for (const target of [
              `tests/browser-generated/${spec}`,
              `/workspace/tests/browser-generated/${spec}`,
              String.raw`D:\workspace\tests\browser-generated\generated-catalog-page.spec.ts`,
            ])
              assert.match(target, filter)
            for (const other of [
              `tests/browser-generated/${spec}.backup`,
              `tests/browser-generated/nested/${spec}`,
              String.raw`D:\workspace\tests\browser-generated\nested\generated-catalog-page.spec.ts`,
              'tests/browser-generated/generated-catalog-pageXspecYts',
              `other-tests/browser-generated/${spec}`,
            ])
              assert.doesNotMatch(other, filter)
          }
          const control = readBrowserControl(root)!
          const binding = loadRealBrowserEnvironment(root)
          assert.equal(control.overrides.fixture, 'core')
          assert.equal(binding.runId, undefined)
          assert.equal(
            realBrowserArtifactDirectories(root, binding).resultsDirectory,
            `.local-tests/playwright-real/results/core/dev/${control.attempt}`,
          )
          return fakeBrowserChild(status)
        },
      )
      if (status) await assert.rejects(running, /9/u)
      else await running
      assert.equal(readBrowserControl(root), undefined)
    }
  }
  for (const args of [
    ['--spec', 'catalog.spec.ts'],
    ['--real', '--spec', 'catalog.spec.ts'],
    ['--real', '--generated', '--spec'],
    ['--real', '--generated', '--spec', '--real'],
    ['--real', '--generated', '--spec', 'catalog.spec.ts', '--spec', 'catalog.spec.ts'],
    ...[
      '',
      '..',
      '../catalog.spec.ts',
      'sub/catalog.spec.ts',
      'sub\\catalog.spec.ts',
      'catalog.ts',
    ].map((spec) => ['--real', '--generated', '--spec', spec]),
    ['--generated'],
    ['--real', '--generated', '--fixture', 'business'],
    ['--real', '--generated', '--generated'],
  ])
    assert.throws(() => parseBrowserArguments(args))
}
