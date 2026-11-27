import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { requestCredentials } from '../browser-credential-client.ts'

type Transport = NonNullable<Parameters<typeof requestCredentials>[1]>
type Response = Parameters<Parameters<Transport>[2]>[0]
type Request = ReturnType<Transport>

function transport(status: number, body: string): Transport {
  return (_url, options, callback) => {
    const headers = options.headers
    assert.ok(headers && 'accept' in headers)
    assert.equal(headers.accept, 'application/json')
    const setEncoding: (encoding: BufferEncoding) => void = () => undefined
    const response = Object.assign(new EventEmitter(), { statusCode: status, setEncoding })
    const events = new EventEmitter()
    const setTimeout: (delay: number, listener?: () => void) => void = () => undefined
    const request = Object.assign(events, {
      setTimeout,
      destroy: (error?: Error): unknown => events.emit('error', error),
    })
    const responsePort: Pick<typeof response, 'statusCode' | 'setEncoding' | 'on'> = response
    const requestPort: Pick<typeof request, 'setTimeout' | 'on' | 'destroy'> = request
    queueMicrotask(() => {
      callback(responsePort as Response)
      response.emit('data', body)
      response.emit('end')
    })
    return requestPort as Request
  }
}

test('凭据客户端只读取回环代理的有界密码对象', async () => {
  assert.deepEqual(
    await requestCredentials(
      'http://127.0.0.1:49152/v1/credentials',
      transport(200, '{"password":"PRIVATE-SENTINEL"}'),
    ),
    { password: 'PRIVATE-SENTINEL' },
  )
})

test('凭据客户端拒绝远端、错误路径、失败状态和无效响应', async () => {
  for (const endpoint of [
    'https://127.0.0.1:443/v1/credentials',
    'http://example.test:80/v1/credentials',
    'http://127.0.0.1:8080/other',
  ]) {
    assert.throws(() => requestCredentials(endpoint), /地址无效/u)
  }
  await assert.rejects(
    requestCredentials(
      'http://127.0.0.1:49152/v1/credentials',
      transport(503, '{"password":"PRIVATE-SENTINEL"}'),
    ),
    /拒绝请求/u,
  )
  await assert.rejects(
    requestCredentials('http://127.0.0.1:49152/v1/credentials', transport(200, '{"password":""}')),
    /响应无效/u,
  )
})
