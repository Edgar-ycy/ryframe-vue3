import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { Duplex, PassThrough, Readable } from 'node:stream'
import test from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { restoreWindowClient } from '../restore-window-client.ts'

const identity = {
  attempt: 'bc30f100-d1da-4ded-ad0d-00eb05528eff',
  pid: 42,
  binding: 'a1'.repeat(32),
  token: 'b2'.repeat(32),
}
const secret = 'c3'.repeat(32)
const line = (value: unknown) => Buffer.from(JSON.stringify(value) + '\n')
const input = line({ ...identity, secret })
const failure = { code: 1, stdout: '', stderr: '恢复核验窗口认证失败\n' }

type Fields = typeof identity & { challenge: string }

function signed(kind: string, fields: Fields) {
  const text = [kind, fields.attempt, fields.pid, fields.binding, fields.token, fields.challenge]
  const mac = createHmac('sha256', Buffer.from(secret, 'hex')).update(text.join('\n')).digest('hex')
  return { ...fields, mac }
}

type Reply = (request: Buffer, fields: Fields) => Buffer[]

function fixture(reply: Reply) {
  const calls: { pipe: string; socket: Duplex; requests: Buffer[] }[] = []
  const connect = (pipe: string) => {
    const requests: Buffer[] = []
    const socket = new Duplex({
      read() {},
      write(chunk: Buffer, _encoding, done) {
        requests.push(chunk)
        const request = JSON.parse(chunk.toString('utf8')) as Fields
        const parts = reply(chunk, { ...identity, challenge: request.challenge })
        done()
        for (const part of parts) socket.push(part)
      },
    })
    calls.push({ pipe, socket, requests })
    queueMicrotask(() => socket.emit('connect'))
    return socket
  }
  return { calls, connect }
}

test('严格绑定管道、身份与随机挑战，分片成功无需服务端关闭，旧响应不可重放', async () => {
  let previous: Buffer | undefined
  const { calls, connect } = fixture((_request, fields) => {
    previous ??= line(signed('verified', fields))
    return [previous.subarray(0, 10), previous.subarray(10)]
  })
  const result = await restoreWindowClient(
    Readable.from([input.subarray(0, 2), input.subarray(2)]),
    connect,
  )
  assert.deepEqual(result, { code: 0, stdout: 'verified\n', stderr: '' })
  assert.deepEqual(await restoreWindowClient(Readable.from([input]), connect), failure)
  assert.equal(calls.length, 2)
  const challenges = new Set<string>()
  for (const { pipe, requests, socket } of calls) {
    assert.equal(pipe, '\\\\.\\pipe\\ryframe-restore-' + identity.attempt)
    assert.equal(socket.destroyed, true)
    assert.equal(requests.length, 1)
    const [request] = requests
    const { challenge } = JSON.parse(request.toString('utf8')) as Fields
    assert.match(challenge, /^[a-f0-9]{64}$/u)
    assert.deepEqual(request, line(signed('request', { ...identity, challenge })))
    assert.equal(request.includes(secret), false)
    challenges.add(challenge)
  }
  assert.equal(challenges.size, 2)
})

test('畸形输入、重复字段、非唯一行或越界均在连接前拒绝', async () => {
  const { connect, calls } = fixture(() => [])
  const text = input.toString()
  const invalid = [
    Buffer.alloc(4097, 0x61),
    Buffer.from([0xff, 10]),
    Buffer.from(text.trimEnd()),
    Buffer.from(text.trimEnd() + '\r\n'),
    Buffer.from(text + text),
    Buffer.from(text.replace('"pid":42', '"pid":42,"pid":42')),
    Buffer.from(text.replace('"pid":42', '"pid":4.2e1')),
    line({ ...identity, secret, extra: 'PRIVATE' }),
    line({ secret, ...identity }),
    line({ ...identity, attempt: identity.attempt.toUpperCase(), secret }),
    line({ ...identity, attempt: identity.attempt.replace('-4', '-3'), secret }),
    line({ ...identity, attempt: identity.attempt.replace('-ad', '-fd'), secret }),
    line({ ...identity, attempt: '../PRIVATE', secret }),
    line({ ...identity, pid: 0, secret }),
    line({ ...identity, pid: -1, secret }),
    line({ ...identity, pid: 2 ** 53, secret }),
    line({ ...identity, pid: '42', secret }),
    line({ ...identity, token: identity.token.toUpperCase(), secret }),
    line({ ...identity, binding: identity.binding.slice(1), secret }),
    line({ ...identity, secret: 'z'.repeat(64) }),
  ]
  for (const bytes of invalid) {
    assert.deepEqual(await restoreWindowClient(Readable.from([bytes]), connect), failure)
  }
  assert.equal(calls.length, 0)
})

test('拒绝原请求回显、错误 MAC、重新签名的错身份、非规范字节和多行', async () => {
  const invalid: Reply[] = [
    (request) => [request],
    (_, fields) => [line({ ...fields, mac: secret })],
    (_, fields) => [line(signed('verified', { ...fields, pid: 43 }))],
    (_, fields) => [line(signed('verified', { ...fields, attempt: identity.attempt.slice(1) }))],
    (_, fields) => [line(signed('verified', { ...fields, token: identity.binding }))],
    (_, fields) => [line(signed('verified', { ...fields, binding: identity.token }))],
    (_, fields) => [line(signed('verified', { ...fields, challenge: identity.binding }))],
    (_, fields) => [line({ ...signed('verified', fields), extra: secret })],
    (_, fields) => [Buffer.from(' '), line(signed('verified', fields))],
    (_, fields) => [line(signed('verified', fields)), Buffer.from('PRIVATE\n')],
    (_, fields) => [Buffer.concat([line(signed('verified', fields)), Buffer.from('\n')])],
    () => [Buffer.alloc(4097, 0x61)],
    () => [Buffer.from('PRIVATE ' + secret + '\n')],
  ]
  for (const reply of invalid) {
    const { connect, calls } = fixture(reply)
    assert.deepEqual(await restoreWindowClient(Readable.from([input]), connect), failure)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].requests.length, 1)
    assert.equal(calls[0].socket.destroyed, true)
  }
})

test('断开、异常和未完成的响应都只给固定提示', async () => {
  const problem = new Error('PRIVATE ' + secret)
  const broken = new PassThrough()
  const rejected = restoreWindowClient(broken, () => assert.fail('输入异常不得连接'))
  broken.destroy(problem)
  assert.deepEqual(await rejected, failure)
  const thrown = await restoreWindowClient(Readable.from([input]), () => {
    throw problem
  })
  assert.deepEqual(thrown, failure)
  for (const fault of ['error', 'eof', 'write']) {
    const result = await restoreWindowClient(Readable.from([input]), () => {
      const socket = new Duplex({
        read() {},
        write(_chunk, _encoding, done) {
          if (fault === 'write') return done(problem)
          done()
          socket.push(Buffer.from('PRIVATE ' + secret))
          if (fault === 'error') socket.destroy(problem)
          else socket.push(null)
        },
      })
      queueMicrotask(() => socket.emit('connect'))
      return socket
    })
    assert.deepEqual(result, failure)
  }
})

test('标准输入、连接、写入和读取均有独立总时限且不重试', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const stage of ['input', 'connect', 'write', 'read']) {
    let connections = 0
    let writes = 0
    const data = stage === 'input' ? new PassThrough() : Readable.from([input])
    const result = restoreWindowClient(data, () => {
      connections++
      const socket = new Duplex({
        read() {},
        write(_chunk, _encoding, done) {
          writes++
          if (stage !== 'write') done()
        },
      })
      if (stage !== 'connect') queueMicrotask(() => socket.emit('connect'))
      return socket
    })
    await nextTurn()
    t.mock.timers.tick(stage === 'connect' ? 5000 : 10_000)
    assert.deepEqual(await result, failure)
    assert.equal(connections, stage === 'input' ? 0 : 1)
    assert.equal(writes, stage === 'write' || stage === 'read' ? 1 : 0)
  }
})
