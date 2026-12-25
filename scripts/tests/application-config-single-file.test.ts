import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { loadApplicationConfig } from '../application-config.ts'

const root = process.cwd()
const fixtureRoot = path.join(root, '.local-tests', 'single-config-tests')

function fixture(source?: string) {
  fs.mkdirSync(fixtureRoot, { recursive: true })
  const directory = fs.mkdtempSync(path.join(fixtureRoot, 'case-'))
  fs.mkdirSync(path.join(directory, 'config'))
  if (source !== undefined) fs.writeFileSync(path.join(directory, 'config/app.toml'), source)
  return directory
}

test('仓库只读取 config/app.toml 并能直接运行开发配置', () => {
  const config = loadApplicationConfig(root)
  assert.equal(config.environment, 'dev')
  assert.equal(config.publicConfig.apiOrigin, '')
  assert.equal(config.server.proxyTarget, 'http://localhost:8080')
  assert.deepEqual(config.files.map((file) => file.path), ['config/app.toml'])
})

test('运行模式来自文件且 APP_ENV 不参与选择', () => {
  const directory = fixture(
    "environment='prod'\napi_origin='https://api.example.com'\n[server]\nhost='localhost'\nport=5173\nproxy_target='https://api.example.com'\n",
  )
  const previous = process.env.APP_ENV
  process.env.APP_ENV = 'dev'
  try {
    const config = loadApplicationConfig(directory, { directory: 'config' })
    assert.equal(config.environment, 'prod')
    assert.equal(config.files.length, 1)
  } finally {
    if (previous === undefined) delete process.env.APP_ENV
    else process.env.APP_ENV = previous
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('缺少 app.toml、未知字段或错误运行模式均拒绝', () => {
  const missing = fixture()
  assert.throws(
    () => loadApplicationConfig(missing, { directory: 'config' }),
    /IO ENOENT/u,
  )
  fs.rmSync(missing, { recursive: true, force: true })
  for (const source of [
    "environment='dev'\napi_origin=''\nsecret='private-marker'\n[server]\nhost='localhost'\nport=5173\nproxy_target='http://localhost:8080'\n",
    "environment='production'\napi_origin=''\n[server]\nhost='localhost'\nport=5173\nproxy_target='http://localhost:8080'\n",
  ]) {
    const directory = fixture(source)
    assert.throws(
      () => loadApplicationConfig(directory, { directory: 'config' }),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /environment|未知字段/u)
        assert.doesNotMatch(error.message, /private-marker/u)
        return true
      },
    )
    fs.rmSync(directory, { recursive: true, force: true })
  }
})
