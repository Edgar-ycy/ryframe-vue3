import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export type CredentialExecutor = typeof execFileSync

export function localCredentialEndpoint(value: string) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error('credentialEndpoint 必须是本机凭据代理地址')
  }
  if (
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    !url.port ||
    url.pathname !== '/v1/credentials' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error('credentialEndpoint 必须是本机凭据代理地址')
  return url.href
}

export function readBrokerCredentials(
  endpoint: string,
  execute: CredentialExecutor = execFileSync,
) {
  const script = fileURLToPath(new URL('./browser-credential-client.ts', import.meta.url))
  let output
  try {
    output = execute(process.execPath, [script, localCredentialEndpoint(endpoint)], {
      encoding: 'utf8',
      maxBuffer: 4096,
      windowsHide: true,
    })
  } catch {
    throw new Error('无法从受管代理读取浏览器凭据')
  }
  let value: unknown
  try {
    value = JSON.parse(output)
  } catch {
    throw new Error('浏览器凭据代理返回无效结果')
  }
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).join(',') !== 'password' ||
    !('password' in value) ||
    typeof value.password !== 'string' ||
    !value.password
  )
    throw new Error('浏览器凭据代理返回无效结果')
  return Object.freeze(value as { password: string })
}
