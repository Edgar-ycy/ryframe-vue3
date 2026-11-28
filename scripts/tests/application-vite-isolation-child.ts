import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

const [root, viteModule] = process.argv.slice(2)
assert.ok(root && viteModule)
const { build, loadConfigFromFile }: typeof import('vite') = await import(viteModule)
assert.equal(typeof build, 'function')
assert.equal(typeof loadConfigFromFile, 'function')
const loaded = await loadConfigFromFile(
  { command: 'build', mode: 'production' },
  path.join(root, 'vite.config.ts'),
  root,
  'silent',
  undefined,
  'native',
)
assert.ok(loaded)
assert.equal(loaded.config.envDir, false)
assert.deepEqual(loaded.config.envPrefix, [])
const toolConfig = pathToFileURL(path.join(root, 'scripts/frontend-tool-config.ts')).href
const { loadFrontendConfiguration }: typeof import('../frontend-tool-config.ts') = await import(
  toolConfig
)
assert.equal(typeof loadFrontendConfiguration, 'function')
const selected = loadFrontendConfiguration(root)
assert.equal(selected.environment, 'test')
assert.equal(loaded.config.server?.port, 6403)
assert.equal(loaded.config.define?.__RYFRAME_PUBLIC_CONFIG__, JSON.stringify(selected.publicConfig))
const identity = loaded.config.plugins?.find(
  (plugin) =>
    plugin &&
    typeof plugin === 'object' &&
    'name' in plugin &&
    plugin.name === 'ryframe-build-identity',
)
assert.ok(identity)
await build({
  ...loaded.config,
  configFile: false,
  root,
  mode: 'production',
  logLevel: 'silent',
  plugins: [identity],
  publicDir: false,
  resolve: {},
  optimizeDeps: {},
  build: { outDir: 'dist', manifest: true, minify: false },
})
const dist = path.join(root, 'dist')
const text = fs
  .readdirSync(dist, { recursive: true, encoding: 'utf8' })
  .filter((name) => fs.statSync(path.join(dist, name)).isFile())
  .map((name) => fs.readFileSync(path.join(dist, name), 'utf8'))
  .join('\n')
assert.ok(!text.includes('PRIVATE-LEGACY-SENTINEL'))
assert.ok(!text.includes('VITE_APP_API_ORIGIN'))
assert.ok(text.includes('production'))
assert.ok(text.includes('apiOrigin'))
assert.ok(fs.existsSync(path.join(dist, 'build-identity.json')))
console.log(JSON.stringify({ environment: selected.environment, mode: 'production' }))
