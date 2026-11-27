import { randomUUID } from 'node:crypto'
import { loadToolInputs, toolObject } from './tool-inputs.mjs'
import { readBrowserControl } from './browser-control.mjs'
import { browserChannel } from './real-browser-environment.mjs'

export function loadSmokeBrowserConfiguration(root: string = process.cwd()) {
  const input = toolObject(
    loadToolInputs(root).value.browser_smoke ?? {},
    ['serverMode', 'channel'],
    'browser_smoke',
  )
  const control = readBrowserControl(root)
  if (control?.real) throw new Error('浏览器控制文件模式不匹配')
  const serverMode = control?.overrides.serverMode ?? input.serverMode ?? 'dev'
  if (serverMode !== 'dev' && serverMode !== 'preview')
    throw new Error('serverMode 必须为 dev 或 preview')
  return {
    serverMode,
    channel: browserChannel(input.channel),
    attempt: control?.attempt ?? randomUUID(),
  }
}
