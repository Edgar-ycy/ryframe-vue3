import { EventEmitter } from 'node:events'
import type { Page, Request } from '@playwright/test'
import { expect, it, vi } from 'vitest'
import {
  expectCleanDiagnostics,
  httpDiagnostic,
  observeDiagnostics,
} from '../browser/support/diagnostics'

it('诊断保留 warning 类别、网络码、条数与失败状态，不显示 URL 或凭据', async () => {
  const events = Object.assign(new EventEmitter(), {
    waitForTimeout: vi.fn().mockResolvedValue(undefined),
  })
  const page = events as unknown as Page
  const diagnostics = observeDiagnostics(page)
  const warning =
    "WebSocket connection to 'ws://localhost/api/v1/ws?ticket=PRIVATE-TICKET&token=PRIVATE-TOKEN' " +
    'failed: WebSocket is closed before the connection is established.'
  events.emit('console', { type: () => 'warning', text: () => warning })
  events.emit(
    'pageerror',
    new Error('failed https://PRIVATE-USER:PRIVATE-PASSWORD@host/api#PRIVATE'),
  )
  events.emit('requestfailed', {
    method: () => 'GET',
    url: () => 'https://host/api/session?password=PRIVATE-PASSWORD',
    failure: () => ({ errorText: 'net::ERR_FAILED' }),
  })
  expect(diagnostics.console).toEqual(['warning'])
  expect(diagnostics.pageErrors).toEqual(['pageerror'])
  expect(diagnostics.requestFailures).toEqual(['GET: net::ERR_FAILED'])
  expect(JSON.stringify(diagnostics)).not.toContain('PRIVATE')
  await expect(expectCleanDiagnostics(page, diagnostics)).rejects.toThrow()
})

it('取消白名单仅豁免具体请求的 ERR_ABORTED，其他网络与 HTTP 失败仍保留', () => {
  const events = new EventEmitter()
  const registeredAbort = {
    method: () => 'GET',
    url: () => 'https://host/api/v1/system/messages',
    failure: () => ({ errorText: 'net::ERR_ABORTED' }),
  }
  const unregisteredAbort = { ...registeredAbort }
  const registeredFailure = {
    ...registeredAbort,
    failure: () => ({ errorText: 'net::ERR_FAILED' }),
  }
  const registered = new Set<Request>([
    registeredAbort as unknown as Request,
    registeredFailure as unknown as Request,
  ])
  const diagnostics = observeDiagnostics(events as unknown as Page, (request) =>
    registered.has(request),
  )
  events.emit('requestfailed', registeredAbort)
  events.emit('requestfailed', unregisteredAbort)
  events.emit('requestfailed', registeredFailure)
  for (const status of [429, 500]) {
    events.emit('response', {
      status: () => status,
      url: registeredAbort.url,
      request: () => registeredAbort,
    })
  }
  expect(diagnostics.requestFailures).toEqual(['GET: net::ERR_ABORTED', 'GET: net::ERR_FAILED'])
  expect(diagnostics.httpErrors).toEqual([
    httpDiagnostic(429, '/api/v1/system/messages'),
    httpDiagnostic(500, '/api/v1/system/messages'),
  ])
})

it('HTTP 诊断精确区分同状态不同路径及顺序，省略查询和片段', () => {
  const events = new EventEmitter()
  const diagnostics = observeDiagnostics(events as unknown as Page)
  const one = '/api/PRIVATE-A'
  const two = '/api/PRIVATE-B'
  for (const path of [one + '?token=PRIVATE', two, one + '#PRIVATE']) {
    events.emit('response', { status: () => 409, url: () => 'https://host' + path })
  }
  const a = httpDiagnostic(409, one)
  const b = httpDiagnostic(409, two)
  expect(a).toMatch(/^409 [0-9a-f]{64}$/u)
  expect(diagnostics.httpErrors).toEqual([a, b, a])
  expect(diagnostics.httpErrors).not.toEqual([a, a, a])
  expect(diagnostics.httpErrors).not.toEqual([b, a, a])
  expect(diagnostics.httpErrors).not.toContain(httpDiagnostic(403, one))
  expect(JSON.stringify(diagnostics)).not.toContain('PRIVATE')
})

it('任意正文、凭据、路径和伪造网络码不进入诊断数组或断言错误', async () => {
  const events = Object.assign(new EventEmitter(), {
    waitForTimeout: vi.fn().mockResolvedValue(undefined),
  })
  const page = events as unknown as Page
  const diagnostics = observeDiagnostics(page)
  const secret = [
    'Authorization: Bearer PRIVATE-TOKEN',
    'Cookie: session=PRIVATE-COOKIE',
    'Set-Cookie: refresh=PRIVATE-SESSION',
    '{"password":"PRIVATE-PASSWORD","response":{"data":"PRIVATE-BODY"}}',
  ].join('\r\n')
  for (const type of ['warning', 'error', 'error', 'info']) {
    events.emit('console', { type: () => type, text: () => secret })
  }
  events.emit('console', { type: () => 'error', text: () => 'Failed to load resource: ' + secret })
  events.emit('pageerror', new Error(secret))
  events.emit('pageerror', new Error(secret))
  for (const method of ['POST', 'GET PRIVATE']) {
    events.emit('requestfailed', {
      method: () => method,
      url: () => 'https://private.example/PRIVATE-PATH',
      failure: () => ({ errorText: 'net::ERR_ABORTED\n' + secret }),
    })
  }
  for (const [status, url] of [
    [401, 'https://host/api/v1/auth/refresh?token=PRIVATE'],
    [401, 'https://host/api/v1/auth/refresh/PRIVATE'],
    [401, 'PRIVATE malformed URL'],
    [403, 'https://host/api/v1/auth/refresh'],
    [500, 'https://host/PRIVATE?password=PRIVATE'],
  ] as const) {
    events.emit('response', { status: () => status, url: () => url })
  }
  expect(diagnostics.console).toEqual(['warning', 'error', 'error'])
  expect(diagnostics.pageErrors).toEqual(['pageerror', 'pageerror'])
  expect(diagnostics.requestFailures).toEqual(['POST: NETWORK_ERROR', 'UNKNOWN: NETWORK_ERROR'])
  expect(diagnostics.httpErrors).toEqual([
    httpDiagnostic(401, '/api/v1/auth/refresh/PRIVATE'),
    '401 invalid',
    httpDiagnostic(403, '/api/v1/auth/refresh'),
    httpDiagnostic(500, '/PRIVATE'),
  ])
  expect(JSON.stringify(diagnostics)).not.toContain('PRIVATE')
  const keys = ['console', 'pageErrors', 'httpErrors', 'requestFailures', 'unhandledApi'] as const
  for (const key of keys) {
    const isolated = observeDiagnostics(new EventEmitter() as unknown as Page)
    isolated[key].push(...(key === 'unhandledApi' ? ['GET /api?token=PRIVATE'] : diagnostics[key]))
    const result = expectCleanDiagnostics(page, isolated)
    await expect(result).rejects.toThrow()
    await expect(result).rejects.not.toThrow(/PRIVATE/u)
  }
})
