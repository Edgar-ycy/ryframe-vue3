import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { fixture } from './application-config-fixture.ts'

const repository = fileURLToPath(new URL('../..', import.meta.url))
const childEntry = fileURLToPath(new URL('./application-vite-isolation-child.ts', import.meta.url))
const browserEntry = 'scripts/tests/vite-isolation-browser.ts'

test('实际 Vite define、产物与身份元信息隔离旧 VITE/env，APP_ENV 独立于 mode', (t) => {
  const { root, write } = fixture(t)
  write('config/app.toml', {
    environment: 'test',
    api_origin: '',
    server: { host: 'localhost', port: 6403, proxy_target: 'http://localhost:8080' },
  })
  for (const file of [
    'vite.config.ts',
    'scripts/frontend-tool-config.ts',
    'scripts/application-config.ts',
    'scripts/application-config-toml.ts',
    'scripts/application-config-paths.ts',
    'scripts/application-config-files.ts',
    'scripts/build-identity.ts',
    'scripts/resource-render/json.ts',
    'src/shared/config/apiEndpoint.ts',
    'src/shared/config/runtimeConfig.ts',
    'src/shared/config/apiPrefix.generated.json',
    browserEntry,
  ]) {
    const target = path.join(root, file)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.copyFileSync(path.join(repository, file), target)
  }
  fs.writeFileSync(
    path.join(root, 'index.html'),
    `<script type="module" src="/${browserEntry}"></script>`,
  )
  for (const file of ['.env', '.env.local', '.env.production', '.env.production.local']) {
    fs.writeFileSync(path.join(root, file), 'VITE_APP_API_ORIGIN=PRIVATE-LEGACY-SENTINEL\n')
  }
  // 在子进程隔离旧项目变量，不污染并行测试的进程全局环境。
  const result = spawnSync(process.execPath, [childEntry, root, import.meta.resolve('vite')], {
    cwd: root,
    env: {
      ...process.env,
      APP_ENV: 'test',
      VITE_APP_API_ORIGIN: 'PRIVATE-LEGACY-SENTINEL',
      VITE_APP_BUILD_COMMIT: 'PRIVATE-LEGACY-SENTINEL',
      VITE_PASSWORD: 'PRIVATE-LEGACY-SENTINEL',
    },
    encoding: 'utf8',
    windowsHide: true,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout.trim()), { environment: 'test', mode: 'production' })
})
