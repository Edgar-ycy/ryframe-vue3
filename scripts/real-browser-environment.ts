import { isAbsolute, resolve } from 'node:path'
import {
  localCredentialEndpoint,
  readBrokerCredentials,
  type CredentialExecutor,
} from './real-browser-credential-broker.ts'
import { loadToolInputs, toolObject } from './tool-inputs.ts'
import { readBrowserControl } from './browser-control.ts'
import { isResourceScopeId } from './resource-scope.ts'

type BrowserInput = Record<string, unknown>
type Binding = ReturnType<typeof validateRealBrowserEnvironment>
export type WorkerTool = ReturnType<typeof validateWorkerTool>
export type RealBrowserEnvironment = { -readonly [Key in keyof Binding]: Binding[Key] }

function required(environment: BrowserInput, name: string) {
  const value = environment[name]
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`真实浏览器环境缺少 ${name}`)
  }
  return value
}

function positiveInteger(environment: BrowserInput, name: string, maximum: number) {
  const raw = environment[name]
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1)
    throw new Error(`${name} 必须是正整数`)
  if (raw > maximum) throw new Error(`${name} 超出有效范围`)
  return raw
}

function choice<Value extends string>(
  environment: BrowserInput,
  name: string,
  fallback: Value,
  choices: readonly Value[],
) {
  const raw = environment[name]
  const selected = choices.find((value) => value === (raw === undefined ? fallback : raw))
  if (selected === undefined) throw new Error(`${name} 必须为 ${choices.join(' 或 ')}`)
  return selected
}

function absolutePath(environment: BrowserInput, name: string) {
  const value = required(environment, name)
  if (value !== value.trim() || /[\r\n\0]/u.test(value) || !isAbsolute(value)) {
    throw new Error(`${name} 必须是明确的绝对路径`)
  }
  return value
}

function commitSha(environment: BrowserInput, name: string) {
  const value = required(environment, name)
  if (!/^[a-f0-9]{40}$/u.test(value)) throw new Error(`${name} 必须是完整小写提交 SHA`)
  return value
}

function localBaseUrl(value: string) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error('baseURL 必须是本机 HTTP 原点')
  }
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', '[::1]'].includes(url.hostname) ||
    !url.port ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error('baseURL 必须是带明确端口的本机 HTTP 原点')
  }
  return url.origin
}

function restoreEnvironment(value: unknown) {
  const fields = [
    'bindings',
    'runtimeReceipt',
    'targetPlan',
    'coordinatorDir',
    'coordinatorSha',
    'verifierDir',
    'verifierSha',
    'runnerSha',
  ] as const
  const environment = toolObject(value, fields, 'real_browser.restore')
  const configured = fields.filter((name) => environment[name] !== undefined)
  if (configured.length === 0) throw new Error('恢复浏览器环境缺少完整绑定')
  if (configured.length !== fields.length)
    throw new Error(
      '恢复浏览器环境必须同时登记 bindings、target plan、运行收据、协调器及其 SHA、核验器及其 SHA 和 runner SHA',
    )
  for (const name of ['coordinatorDir', 'verifierDir']) {
    if (
      absolutePath(environment, name)
        .split(/[\\/]/u)
        .some((part) => part === '.' || part === '..')
    )
      throw new Error(`${name} 必须是规范绝对目录`)
  }
  return Object.freeze(
    Object.fromEntries(
      fields.map((name) => [
        name,
        ['runnerSha', 'verifierSha', 'coordinatorSha'].includes(name)
          ? commitSha(environment, name)
          : absolutePath(environment, name),
      ]),
    ) as Record<(typeof fields)[number], string>,
  )
}

/** Worker 工具来源与业务后端分别登记；固定文件描述不得回退到业务目录。 */
export function validateWorkerTool(value: unknown) {
  const tool = toolObject(value, ['root', 'binding'], '真实浏览器 Worker 工具')
  const binding = toolObject(
    tool.binding,
    ['path', 'bytes', 'sha256'],
    '真实浏览器 Worker 工具绑定',
  )
  const root = absolutePath(tool, 'root')
  const bindingPath = absolutePath(binding, 'path')
  if (
    [root, bindingPath].some((file) => file.split(/[\\/]/u).includes('..')) ||
    resolve(bindingPath) !== resolve(root, '.local-tests/frontend-origin-tool.json')
  )
    throw new Error('Worker 工具绑定必须位于来源根的 .local-tests/frontend-origin-tool.json')
  const bytes = positiveInteger(binding, 'bytes', 4 * 1024 * 1024)
  if (typeof binding.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(binding.sha256))
    throw new Error('Worker 工具绑定 sha256 必须为完整小写十六进制摘要')
  return Object.freeze({
    root,
    binding: Object.freeze({ path: bindingPath, bytes, sha256: binding.sha256 }),
  })
}

/** 在创建报告目录和服务前验证真实环境，只返回不含凭据的运行绑定。 */
export function validateRealBrowserEnvironment(value: unknown) {
  const environment = toolObject(
    value,
    [
      'scopeId',
      'tenantId',
      'username',
      'password',
      'credentialEndpoint',
      'workerTool',
      'backendDir',
      'runtimeDir',
      'requestCapacity',
      'requestWindowSeconds',
      'loginCapacity',
      'loginWindowSeconds',
      'loginBudgetState',
      'port',
      'serverMode',
      'fixture',
      'runId',
      'baseURL',
      'restore',
      'channel',
      'gateEndpoint',
      'previewResponseAudit',
      'captchaCode',
      'restorePasswords',
    ],
    'real_browser',
  )
  const scopeId = environment.scopeId
  if (!isResourceScopeId(scopeId)) {
    throw new Error('真实浏览器环境必须绑定明确的隔离 scope')
  }
  const tenantId = required(environment, 'tenantId').trim()
  const username = required(environment, 'username').trim()
  if (environment.captchaCode !== undefined && typeof environment.captchaCode !== 'string')
    throw new Error('captchaCode 必须为字符串')
  if (
    environment.restorePasswords !== undefined &&
    (!environment.restorePasswords ||
      typeof environment.restorePasswords !== 'object' ||
      Array.isArray(environment.restorePasswords) ||
      Object.values(environment.restorePasswords).some(
        (value) => typeof value !== 'string' || !value.trim(),
      ))
  )
    throw new Error('restorePasswords 必须为租户 ID 到非空密码的映射')
  const fixture = choice(environment, 'fixture', 'core', ['core', 'business'])
  if (fixture === 'business') {
    if (environment.password !== undefined || environment.restorePasswords !== undefined)
      throw new Error('业务浏览器凭据不得写入工具配置')
    localCredentialEndpoint(required(environment, 'credentialEndpoint'))
  } else {
    required(environment, 'password')
    if (environment.credentialEndpoint !== undefined)
      throw new Error('普通浏览器配置不得使用业务夹具凭据端点')
  }
  const runId = environment.runId
  if (
    runId !== undefined &&
    (typeof runId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(runId))
  ) {
    throw new Error('runId 必须是长度不超过 64 的小写字母、数字或连字符')
  }
  if (fixture === 'business' && !runId) {
    throw new Error('业务浏览器环境必须绑定全新的 runId')
  }
  const binding = {
    scopeId,
    tenantId,
    username,
    workerTool: validateWorkerTool(environment.workerTool),
    backendDir: absolutePath(environment, 'backendDir'),
    runtimeDir: absolutePath(environment, 'runtimeDir'),
    requestCapacity: positiveInteger(environment, 'requestCapacity', 2 ** 32 - 1),
    requestWindowSeconds: positiveInteger(environment, 'requestWindowSeconds', 86_400),
    loginCapacity: positiveInteger(environment, 'loginCapacity', 10_000),
    loginWindowSeconds: positiveInteger(environment, 'loginWindowSeconds', 86_400),
    loginBudgetState: absolutePath(environment, 'loginBudgetState'),
    port: environment.port === undefined ? 4174 : positiveInteger(environment, 'port', 65_535),
    serverMode: choice(environment, 'serverMode', 'dev', ['dev', 'preview']),
    fixture,
    runId,
    baseURL:
      environment.baseURL === undefined
        ? undefined
        : localBaseUrl(required(environment, 'baseURL')),
    restore:
      environment.restore === undefined ? undefined : restoreEnvironment(environment.restore),
    channel: browserChannel(environment.channel),
    gateEndpoint: optionalAbsolutePath(environment, 'gateEndpoint'),
    previewResponseAudit: optionalAbsolutePath(environment, 'previewResponseAudit'),
  }
  if (binding.restore && resolve(binding.restore.verifierDir) !== resolve(binding.workerTool.root))
    throw new Error('恢复核验源码目录与 Worker 工具来源根不同')
  return Object.freeze(binding) as Readonly<typeof binding & { credentialEndpoint?: string }>
}

export function browserChannel(value: unknown) {
  if (value === undefined) return process.env.CI ? undefined : 'chrome'
  if (value === 'chromium') return undefined
  const channel = [
    'chrome',
    'chrome-beta',
    'chrome-dev',
    'chrome-canary',
    'msedge',
    'msedge-beta',
    'msedge-dev',
    'msedge-canary',
  ].find((allowed) => allowed === value)
  if (!channel) throw new Error('channel 必须是受支持的浏览器通道或 chromium')
  return channel
}

function optionalAbsolutePath(environment: BrowserInput, name: string) {
  return environment[name] === undefined ? undefined : absolutePath(environment, name)
}

export function loadRealBrowserInput(root = process.cwd()): BrowserInput {
  const input = loadToolInputs(root).value.real_browser as BrowserInput | undefined
  const control = readBrowserControl(root)
  if (control && !control.real) throw new Error('浏览器控制文件模式不匹配')
  return { ...input, ...control?.overrides }
}

export function loadRealBrowserEnvironment(root = process.cwd()) {
  return validateRealBrowserEnvironment(loadRealBrowserInput(root))
}

export function realBrowserCredentials(
  root = process.cwd(),
  execute?: CredentialExecutor,
): { tenantId: string; username: string; password: string; captchaCode?: string } {
  const input = loadRealBrowserInput(root)
  const binding = validateRealBrowserEnvironment(input)
  const password =
    binding.fixture === 'business'
      ? readBrokerCredentials(input.credentialEndpoint as string, execute).password
      : (input.password as string)
  return {
    tenantId: binding.tenantId,
    username: binding.username,
    password,
    captchaCode: input.captchaCode as string | undefined,
  }
}

export function restorePassword(tenantId: string, root = process.cwd()) {
  const passwords = loadRealBrowserInput(root).restorePasswords as BrowserInput | undefined
  const value = passwords?.[tenantId]
  if (typeof value !== 'string' || !value.trim()) throw new Error('恢复租户缺少文件密码配置')
  return value
}
