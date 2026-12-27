import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { buildEnvironment, fixture, fixtureProgram } from './restore-build-fixture.ts'
import { buildSourceSnapshot } from '../build-source.ts'
import { captureSourceInventory } from '../build-source-inventory.ts'
import { sourceDomains } from '../build-source-domains.ts'
import {
  buildExternalReceipt,
  productionFiles,
  receiptPath,
  verifyBuildReceipt,
  writeBuildReceipt,
} from '../restore-build.ts'

type PreviewDirectories = Record<'report' | 'results', boolean>
type PreviewObservation = {
  trace: { port: string; args: unknown[]; directories: PreviewDirectories }[]
  config?: {
    use: { baseURL: string }
    outputDir: string
    webServer?: { command: string; url: string; reuseExistingServer: boolean }
    reporter: [name: string, options?: { outputFolder: string }][]
  }
  directories: PreviewDirectories
  error?: string
}

test('生产构建收据绑定三域、工具链和完整 dist，非干净候选不能伪装', (t) => {
  const root = fixture(t)
  const environment = buildEnvironment(root)
  const before = buildSourceSnapshot(root, environment)
  assert.equal(before.sources.full.source.snapshot.clean, true)
  writeFileSync(path.join(root, 'new.js'), 'export const untracked = true')
  const candidate = buildSourceSnapshot(root, environment)
  assert.equal(candidate.sources.full.source.snapshot.clean, false)
  assert.deepEqual(Object.keys(candidate.sources).sort(), ['full', 'product', 'tools'])
  assert.throws(() => writeBuildReceipt(root, before, environment), /发生变化/u)
  const receipt = writeBuildReceipt(root, candidate, environment)
  assert.equal(receipt.format_version, 3)
  assert.equal(receipt.sources.full.source.snapshot.clean, false)
  assert.deepEqual(receipt.files, productionFiles(path.join(root, 'dist')))
  assert.deepEqual(JSON.parse(readFileSync(path.join(root, 'dist', receiptPath), 'utf8')), receipt)
  assert.deepEqual(verifyBuildReceipt(root, environment), receipt)
  assert.throws(() => writeBuildReceipt(root, candidate, environment), /EEXIST/u)
})

test('工具源码变化不改变产品摘要，完整来源和工具摘要仍会变化', (t) => {
  const root = fixture(t)
  const before = sourceDomains(captureSourceInventory(root))
  writeFileSync(path.join(root, 'scripts/tool.mjs'), 'export const tool = false\n')
  const after = sourceDomains(captureSourceInventory(root))
  assert.equal(after.product.frontend.sha256, before.product.frontend.sha256)
  assert.notEqual(after.tools.sha256, before.tools.sha256)
  assert.notEqual(after.full.source.worktree_fingerprint, before.full.source.worktree_fingerprint)
})

test('中英文说明文档变化只更新完整来源，不伪造产品或工具重建', (t) => {
  const root = fixture(t)
  for (const name of ['README.en.md', 'ARCHITECTURE.en.md', 'CHANGELOG.en.md']) {
    writeFileSync(path.join(root, name), '# English guide\n')
  }
  const before = sourceDomains(captureSourceInventory(root))
  for (const name of ['README.en.md', 'ARCHITECTURE.en.md', 'CHANGELOG.en.md']) {
    writeFileSync(path.join(root, name), '# Updated English guide\n')
  }
  const after = sourceDomains(captureSourceInventory(root))
  assert.deepEqual(after.product, before.product)
  assert.deepEqual(after.tools, before.tools)
  assert.notEqual(after.full.source.worktree_fingerprint, before.full.source.worktree_fingerprint)
})

test('公开配置文件、构建参数和工具链变化都不能复用收据', (t) => {
  const root = fixture(t)
  const environment = {
    ...buildEnvironment(root),
    VITE_lowercase_input: 'PRIVATE-LEGACY-SENTINEL',
  }
  const before = buildSourceSnapshot(root, environment)
  assert.equal(before.build.configuration.environment, 'dev')
  assert.doesNotMatch(JSON.stringify(before.build), /PRIVATE-LEGACY-SENTINEL|VITE_lowercase_input/u)
  const selected = path.join(root, 'config/app.toml')
  const original = readFileSync(selected)
  writeFileSync(
    selected,
    [
      'environment = "dev"',
      'api_origin = ""',
      '[server]',
      'host = "localhost"',
      'port = 6001',
      'proxy_target = "http://localhost:8080"',
      '',
    ].join('\n'),
  )
  assert.throws(() => writeBuildReceipt(root, before, environment), /有效构建配置/u)
  writeFileSync(selected, original)
  const receipt = writeBuildReceipt(root, before, environment)
  const receiptFile = path.join(root, 'dist', receiptPath)
  const changed = {
    ...receipt,
    build: { ...receipt.build, command: [...receipt.build.command, '--debug'] },
  }
  writeFileSync(receiptFile, JSON.stringify(changed))
  assert.throws(() => verifyBuildReceipt(root, environment), /收据无效/u)
  writeFileSync(receiptFile, JSON.stringify(receipt))
  assert.throws(
    () => verifyBuildReceipt(root, { ...environment, npm_config_user_agent: 'pnpm/10.0.0 node/?' }),
    /Corepack pnpm/u,
  )
  const withoutObservedPnpm: NodeJS.ProcessEnv = { ...environment }
  delete withoutObservedPnpm.npm_config_user_agent
  assert.throws(() => verifyBuildReceipt(root, withoutObservedPnpm), /Corepack pnpm/u)
  const fakePnpm = path.join(root, '.local-tests/fake-pnpm.mjs')
  mkdirSync(path.dirname(fakePnpm), { recursive: true })
  writeFileSync(fakePnpm, fixtureProgram('restore-build-wrong-pnpm', 'mjs'))
  assert.throws(
    () => verifyBuildReceipt(root, { ...environment, npm_execpath: fakePnpm }),
    /实际 pnpm 版本/u,
  )
})

test('preview 按保存的 app.toml 核对文件而不要求当前 shell 重现选择，仍核对产物', (t) => {
  const root = fixture(t)
  const environment = buildEnvironment(root)
  writeFileSync(
    path.join(root, 'config/app.toml'),
    [
      'environment = "test"',
      'api_origin = ""',
      '[server]',
      'host = "localhost"',
      'port = 5173',
      'proxy_target = "http://localhost:8080"',
      '',
    ].join('\n'),
  )
  const builtWith = { ...environment, VITE_BUILD_LABEL: 'candidate' }
  const before = buildSourceSnapshot(root, builtWith)
  assert.equal(before.build.configuration.environment, 'test')
  const receipt = writeBuildReceipt(root, before, builtWith)
  assert.deepEqual(
    verifyBuildReceipt(root, { ...environment, VITE_BUILD_LABEL: 'other-shell' }),
    receipt,
  )
  writeFileSync(path.join(root, 'dist/app.js'), 'console.log(43)')
  assert.throws(() => verifyBuildReceipt(root, environment), /构建内容已发生变化/u)
})

test('缺少 manifest 和源码中途变动可被识别', (t) => {
  const root = fixture(t)
  const environment = buildEnvironment(root)
  assert.throws(() => verifyBuildReceipt(root, environment), /build --real/u)
  const before = buildSourceSnapshot(root, environment)
  writeFileSync(path.join(root, 'app.js'), 'export const answer = 43\n')
  assert.throws(() => writeBuildReceipt(root, before, environment), /发生变化/u)
  rmSync(path.join(root, 'dist/.vite/manifest.json'))
  assert.throws(() => productionFiles(path.join(root, 'dist')), /manifest/u)
})

test('完整 dist 清单全局排序并保留 Unicode 路径', (t) => {
  const root = fixture(t)
  mkdirSync(path.join(root, 'dist/a'), { recursive: true })
  writeFileSync(path.join(root, 'dist/a/😀.js'), 'emoji')
  writeFileSync(path.join(root, 'dist/a.txt'), 'sibling')
  const paths = productionFiles(path.join(root, 'dist')).map((item) => item.path)
  const sorted = [...paths].sort((left, right) =>
    Buffer.compare(Buffer.from(left), Buffer.from(right)),
  )
  assert.deepEqual(paths, sorted)
})

test('当前工具可以为声明的精确干净外部工作树签发同格式收据', (t) => {
  for (const [loader, toolConfig, identity] of [
    ['application-config.mjs', 'frontend-tool-config.mjs', 'build-identity.mjs'],
    ['application-config.ts', 'frontend-tool-config.ts', 'build-identity.ts'],
    ['application-config.ts', 'frontend-tool-config.mjs', 'build-identity.ts'],
  ]) {
    const root = fixture(t, { loader, toolConfig, identity })
    const environment = buildEnvironment(root)
    const head = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    let builds = 0
    const receipt = buildExternalReceipt(root, head, {
      environment,
      observeToolchain: () => ({
        node: process.version,
        pnpm: { pinned: '11.20.0', observed: '11.20.0' },
        vite: '7.1.7',
      }),
      executeBuild: () => {
        builds += 1
        writeFileSync(
          path.join(root, 'dist/build-identity.json'),
          JSON.stringify({ frontend_commit: head }),
        )
      },
    })
    assert.equal(builds, 1)
    assert.equal(receipt.format_version, 3)
    assert.equal(receipt.sources.full.source.snapshot.head, head)
    assert.equal(receipt.sources.full.source.snapshot.clean, true)
    for (const file of [loader, toolConfig, identity]) {
      assert.ok(receipt.sources.tools.files.includes(`scripts/${file}`))
      assert.ok(receipt.sources.product.frontend.files.includes(`scripts/${file}`))
    }
    assert.deepEqual(verifyBuildReceipt(root, environment), receipt)
  }
})

test('外部构建在写产物前拒绝错误 SHA、脏源码和已有收据', (t) => {
  const root = fixture(t)
  const environment = buildEnvironment(root)
  const head = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  let builds = 0
  const options = {
    environment,
    executeBuild: () => (builds += 1),
    observeToolchain: () => ({
      node: process.version,
      pnpm: { pinned: '11.20.0', observed: '11.20.0' },
      vite: '7.1.7',
    }),
  }
  assert.throws(() => buildExternalReceipt(root, 'a'.repeat(40), options), /精确干净/u)
  writeFileSync(path.join(root, 'untracked.js'), 'dirty')
  assert.throws(() => buildExternalReceipt(root, head, options), /精确干净/u)
  rmSync(path.join(root, 'untracked.js'))
  writeFileSync(path.join(root, 'dist', receiptPath), '{}')
  assert.throws(() => buildExternalReceipt(root, head, options), /拒绝覆盖/u)
  assert.equal(builds, 0)
})

test('实际配置在创建报告目录前拒绝非法环境与本地 preview 收据', (t) => {
  const configFile = fileURLToPath(new URL('../../playwright.real.config.ts', import.meta.url))
  const helper = fileURLToPath(new URL('./real-preview-entry-fixture.ts', import.meta.url))
  const local = fileURLToPath(new URL('../../.local-tests/node-unit/', import.meta.url))
  mkdirSync(local, { recursive: true })
  for (const scenario of [
    { serverMode: 'preview', environmentError: true, error: 'invalid environment' },
    { serverMode: 'preview', receiptError: 'invalid', error: 'invalid receipt' },
    { serverMode: 'preview' },
    { serverMode: 'dev' },
    { serverMode: 'preview', baseURL: 'http://127.0.0.1:6299' },
  ]) {
    const root = mkdtempSync(path.join(local, 'real-preview-entry-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const before = readdirSync(root, { recursive: true })
    assert.deepEqual(before, [])
    const observed: PreviewObservation = JSON.parse(
      execFileSync(process.execPath, [helper, configFile, root], {
        cwd: root,
        input: JSON.stringify(scenario),
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30_000,
      }),
    )
    const ports = observed.trace.map((entry) => entry.port)
    const localPreview = scenario.serverMode === 'preview' && !scenario.baseURL
    const early = scenario.environmentError ? ['environment'] : ['environment', 'receipt']
    if (scenario.error) {
      assert.equal(observed.error, `fixture: ${scenario.error}`)
      assert.equal(observed.config, undefined)
      assert.deepEqual(ports, early)
      assert.deepEqual(readdirSync(root, { recursive: true }), before)
      assert.deepEqual(observed.directories, { report: false, results: false })
    } else {
      assert.equal(observed.error, undefined)
      assert.deepEqual(ports, [
        'environment',
        ...(localPreview ? ['receipt'] : []),
        'selection',
        'defineConfig',
      ])
      const config = observed.config
      assert.ok(config)
      const baseURL = scenario.baseURL ?? 'http://127.0.0.1:5199'
      assert.equal(config.use.baseURL, baseURL)
      assert.equal(
        config.outputDir,
        `.local-tests/playwright-real/results/core/${scenario.serverMode}/entry-fixture`,
      )
      assert.deepEqual(observed.trace.find((entry) => entry.port === 'selection')?.args, [
        null,
        'core',
        baseURL,
        null,
      ])
      if (localPreview)
        assert.deepEqual(observed.trace.find((entry) => entry.port === 'receipt')?.args, [
          path.dirname(configFile) + path.sep,
        ])
      if (scenario.baseURL) assert.equal(config.webServer, undefined)
      else {
        assert.ok(config.webServer)
        assert.equal(
          config.webServer.command,
          `node scripts/run-real-browser-server.ts ${scenario.serverMode} 5199`,
        )
        assert.equal(config.webServer.url, `${baseURL}/login`)
        assert.equal(config.webServer.reuseExistingServer, false)
      }
      const report = config.reporter.find(([name]) => name === 'html')?.[1]?.outputFolder
      assert.equal(report, config.outputDir.replace('/results/', '/report/'))
      const expected = new Set()
      for (const directory of [report, config.outputDir]) {
        let current = directory
        while (current !== '.') {
          expected.add(path.normalize(current))
          current = path.dirname(current)
        }
      }
      assert.deepEqual(readdirSync(root, { recursive: true }).sort(), [...expected].sort())
      assert.deepEqual(observed.directories, { report: true, results: true })
    }
    for (const entry of observed.trace)
      assert.deepEqual(entry.directories, {
        report: entry.port === 'defineConfig',
        results: entry.port === 'defineConfig',
      })
  }
})
