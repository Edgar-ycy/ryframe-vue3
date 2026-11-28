import { readFileSync, writeFileSync } from 'node:fs'

// 独立目标入口只核对派生进程；真实 Vite 打包由 application-vite-isolation 场景覆盖。
if (process.argv[2] !== 'build') throw new Error('目标入口只接受 build')
const identity: { frontend_commit: string } = JSON.parse(
  readFileSync('.local-tests/build/source.json', 'utf8'),
)
writeFileSync(
  'dist/build-identity.json',
  JSON.stringify({ frontend_commit: identity.frontend_commit }),
)
writeFileSync(
  '.local-tests/target-dispatch.json',
  JSON.stringify({ entry: __filename, cwd: process.cwd(), environment: process.env.APP_ENV }),
)
