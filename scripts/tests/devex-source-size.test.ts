import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { renderResourceAssets } from '../resource-render/index.ts'
import { wideOrder } from './fixtures/resource-render/order-ir.ts'

const cli = fileURLToPath(new URL('../devex-source-size.ts', import.meta.url))
const repository = path.resolve(import.meta.dirname, '../..')
const ownership = 'src/api/generated/ownership.json'
const legacyGenerator = 'scripts/generate-api-artifacts.mjs'
const currentGenerator = 'scripts/generate-api-artifacts.ts'
interface SourceSizeReport {
  groups: Record<string, { files: number; max_lines: number }>
  excluded: Record<string, number>
  violations: { path: string; lines: number; limit: number }[]
}

const lines = (count: number, newline = '\n') => `line${newline}`.repeat(count)

function fixture(
  t: TestContext,
  files: Record<string, string>,
  owned: string[] = [],
  generator = currentGenerator,
) {
  const parent = path.join(repository, '.local-tests')
  mkdirSync(parent, { recursive: true })
  const directory = mkdtempSync(path.join(parent, 'devex-source-size-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const root = path.join(directory, 'frontend')
  mkdirSync(root)
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', root, ...args], { windowsHide: true })
  const write = (file: string, source: string) => {
    const destination = path.join(root, file)
    mkdirSync(path.dirname(destination), { recursive: true })
    writeFileSync(destination, source)
  }
  const manifest = (...files: string[]) =>
    write(
      ownership,
      JSON.stringify({
        version: 1,
        generator,
        files: [ownership, ...files],
      }),
    )
  git('init', '-q')
  git('config', 'core.autocrlf', 'false')
  write(generator, 'export {}\n')
  manifest(...owned)
  for (const [file, source] of Object.entries(files)) write(file, source)
  git('add', '--', '.')
  const run = (selected = root) =>
    spawnSync(process.execPath, [cli, '--root', selected], { encoding: 'utf8', windowsHide: true })
  return { directory, root, git, write, manifest, run }
}

test('当前上限包含等号，工作树实际字节按 LF、CRLF、CR 计算', (t) => {
  const f = fixture(t, {
    'src/view.vue': lines(1200, '\r\n'),
    'src/model.d.ts': lines(1000, '\r'),
    'src/styles/main.scss': lines(1000),
    'scripts/dev.config.mts': '',
    'scripts/compat.cts': 'line',
    'src/window.tsx': 'line',
    'scripts/helper.mjs': lines(501),
    'README.md': lines(150),
    '.github/template.md': lines(900),
  })
  execFileSync('git', ['-C', repository, 'check-ignore', '-q', '--', f.directory], {
    windowsHide: true,
  })
  f.write('local.vue', lines(1201))
  const accepted = f.run()
  assert.equal(accepted.status, 0, accepted.stderr)
  const { groups } = JSON.parse(accepted.stdout) as SourceSizeReport
  assert.deepEqual(
    Object.values(groups).map(({ files, max_lines }) => [files, max_lines]),
    [
      [1, 1200],
      [5, 1000],
      [1, 1000],
      [1, 501],
      [1, 150],
    ],
  )

  f.write('src/view.vue', lines(1200, '\r\n') + 'last')
  f.write('src/model.d.ts', lines(1001, '\r'))
  f.write('src/styles/main.scss', lines(1001))
  const rejected = f.run()
  assert.equal(rejected.status, 1)
  assert.deepEqual((JSON.parse(rejected.stdout) as SourceSizeReport).violations, [
    { path: 'src/model.d.ts', lines: 1001, limit: 1000 },
    { path: 'src/styles/main.scss', lines: 1001, limit: 1000 },
    { path: 'src/view.vue', lines: 1201, limit: 1200 },
  ])
})

test('按职责分级提示，测试、工具和组合函数使用独立上限', (t) => {
  const f = fixture(t, {
    'src/i18n/catalog/core/zh-CN.ts': `export const messages = {\n${Array.from({ length: 1100 }, (_, i) => `key${i}: "词条",`).join('\n')}\n} as const`,
    'src/users.ts': lines(400),
    'src/composables/useForm.ts': lines(600),
    'scripts/build.ts': lines(1200),
    'scripts/tests/build.test.ts': lines(1800),
  })
  const passed = f.run()
  assert.equal(passed.status, 0, passed.stderr)
  assert.match(passed.stderr, /提示：src\/users\.ts/u)
  assert.match(passed.stderr, /强警告：src\/composables/u)
  assert.doesNotMatch(passed.stderr, /zh-CN/u)
  f.write('src/i18n/catalog/core/zh-CN.ts', `export function load() {\n${lines(1100)}\n}`)
  f.write('src/composables/useForm.ts', lines(601))
  f.write('scripts/build.ts', lines(1201))
  f.write('scripts/tests/build.test.ts', lines(1801))
  const failed = f.run()
  assert.equal(failed.status, 1)
  assert.deepEqual(
    (JSON.parse(failed.stdout) as SourceSizeReport).violations.map((row) => row.limit),
    [1200, 1800, 600, 1000],
  )
})

test('只有本文件已核验的词条常量可以复用，外部绑定和载入逻辑仍计数', (t) => {
  const file = 'src/i18n/catalog/example.ts'
  const entries =
    'export const messages = {\n' +
    Array.from({ length: 1000 }, (_, i) => `key${i}: "词条",`).join('\n') +
    '\n} as const\n'
  const f = fixture(t, { [file]: entries + 'export const messageCatalog = messages' })
  const pure = f.run()
  assert.equal(pure.status, 0, pure.stderr)
  for (const suffix of [
    'export const load = fetch',
    "import { translate } from './other'\nexport const catalog = { translate: translate }",
    'export const active = { [load()]: "动态" }',
  ]) {
    f.write(file, entries + suffix)
    const result = f.run()
    assert.equal(result.status, 1, result.stderr)
    assert.equal((JSON.parse(result.stdout) as SourceSizeReport).violations[0].path, file)
  }
})

test('按同名 IR 重生成并核对宽资源所有分组、页面和聚合，手写改动不豁免', (t) => {
  const resource = {
    ...wideOrder(1000),
    source_path: 'catalog/resources/order.toml',
    source_hash: 'a'.repeat(64),
  }
  const assets = renderResourceAssets([resource], '1.3.0', { aggregate: true })
  const group = assets.find((asset) => asset.path.endsWith('/columns/group-0-0.ts'))
  assert.ok(group)
  const f = fixture(t, {
    'scripts/tests/fixtures/resource-render/order.json': JSON.stringify(resource),
    ...Object.fromEntries(assets.map((asset) => [asset.path, asset.content])),
  })
  const verified = f.run()
  assert.equal(verified.status, 0, verified.stderr)
  const report = JSON.parse(verified.stdout) as SourceSizeReport
  assert.equal(report.excluded.resource_typescript, assets.length - 1)
  assert.equal(report.excluded.resource_vue, 1)
  f.write(group.path, group.content + lines(1001))
  const changed = f.run()
  assert.equal(changed.status, 1, changed.stderr)
  assert.deepEqual(
    (JSON.parse(changed.stdout) as SourceSizeReport).violations.map((row) => row.path),
    [group.path],
  )
})

test('只排除有登记和生成证据的实际资产', (t) => {
  const openapiHeader = '/**\n * 此文件由 OpenAPI 契约自动生成。\n */\n'
  const pluginHeader = '// Generated by unplugin-auto-import\n'
  const ryframeHeader = '// @generated by RyFrame 1.3.0\n'
  const f = fixture(
    t,
    {
      'vite.config.ts': [
        "import AutoImport from 'unplugin-auto-import/vite'",
        'const plugins = [',
        '  AutoImport({',
        "    dts: 'src/auto-imports.d.ts',",
        '  }),',
        ']',
      ].join('\n'),
      'src/auto-imports.d.ts': pluginHeader + lines(1010),
      'src/components.d.ts': '// Generated by unplugin-vue-components\n' + lines(1010),
      'src/api/generated/schema/core.ts': openapiHeader + lines(1010),
      'src/api/generated/schema/manual.ts': openapiHeader + lines(1010),
      'src/generated/resources/index.ts': ryframeHeader + lines(1010),
      'src/generated/resources/post/page.vue':
        '<!-- @generated by RyFrame 1.3.0 | resource: post | source: catalog/resources/post.toml -->\n' +
        lines(1210),
      'src/generated/resources/post/api.ts':
        ryframeHeader +
        '// resource: notice\n// source: catalog/resources/notice.toml\n' +
        lines(1010),
      'src/generated/resources/post/extra.ts':
        ryframeHeader + '// resource: post\n// source: catalog/resources/post.toml\n' + lines(1010),
    },
    ['src/api/generated/schema/core.ts'],
  )
  const result = f.run()
  assert.equal(result.status, 1)
  const report = JSON.parse(result.stdout) as SourceSizeReport
  assert.deepEqual(report.excluded, {
    openapi_typescript: 1,
    vite_typescript: 1,
    resource_typescript: 0,
    resource_vue: 0,
  })
  assert.deepEqual(
    report.violations.map((row) => row.path),
    [
      'src/api/generated/schema/manual.ts',
      'src/components.d.ts',
      'src/generated/resources/index.ts',
      'src/generated/resources/post/api.ts',
      'src/generated/resources/post/extra.ts',
      'src/generated/resources/post/page.vue',
    ],
  )

  f.manifest('src/api/generated/schema/not-registered.ts')
  const invalid = f.run()
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /OpenAPI 归属清单无效/u)
})

test('拒绝非 Git 根、越界参数及指向其他目录的源码路径', (t) => {
  const f = fixture(t, { 'src/model/data.ts': 'line' })
  assert.match(f.run(path.join(f.root, 'src')).stderr, /实际的前端 Git 根/u)
  assert.match(f.run(`${f.root}${path.sep}..${path.sep}frontend`).stderr, /无效路径分量/u)
  const outside = path.join(f.directory, 'outside')
  mkdirSync(outside)
  writeFileSync(path.join(outside, 'data.ts'), 'external')
  const source = path.join(f.root, 'src/model')
  rmSync(source, { recursive: true })
  symlinkSync(outside, source, process.platform === 'win32' ? 'junction' : 'dir')
  const result = f.run()
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /源码路径必须是原位置的普通目录：src\/model\/data\.ts/u)
})

test('OpenAPI 归属必须与冻结或当前索引中的唯一生成入口一致', (t) => {
  const f = fixture(t, {}, [], legacyGenerator)
  const baseline = f.run()
  assert.equal(baseline.status, 0, baseline.stderr)
  f.write(
    ownership,
    JSON.stringify({ version: 1, generator: currentGenerator, files: [ownership] }),
  )
  assert.match(f.run().stderr, /OpenAPI 归属清单无效/u)
  f.manifest()
  f.write(currentGenerator, 'export {}\n')
  f.git('add', '--', currentGenerator)
  assert.match(f.run().stderr, /OpenAPI 归属清单无效/u)
  f.git('rm', '--cached', '--', currentGenerator)
  const filename = path.join(f.root, legacyGenerator)
  rmSync(filename)
  mkdirSync(filename)
  assert.match(f.run().stderr, /源码路径必须是原位置的普通文件/u)
})
