import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { createConnection } from 'node:net'
import type { Duplex, Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'

import { parseJson } from './resource-render/json.ts'

const maximum = 4096
const ioTimeout = 10_000
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const hex = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value)
const refused = { code: 1, stdout: '', stderr: '恢复核验窗口认证失败\n' } as const

type Connect = (pipe: string) => Duplex

function readInput(input: Readable): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const buffer = Buffer.alloc(maximum)
    let size = 0
    const timer = setTimeout(fail, ioTimeout)
    function fail() {
      clearTimeout(timer)
      reject(new Error('恢复窗口输入无效'))
      input.destroy()
    }
    input.on('error', fail)
    input.once('close', () => {
      if (!input.readableEnded) fail()
    })
    input.once('end', () => {
      clearTimeout(timer)
      resolve(buffer.subarray(0, size))
    })
    input.on('data', (chunk: unknown) => {
      if (!Buffer.isBuffer(chunk) || size + chunk.length > maximum) return fail()
      size += chunk.copy(buffer, size)
    })
  })
}

function decode(bytes: Buffer) {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
}

function validTarget(action: unknown, job: unknown) {
  return action === 'authority'
    ? job === ''
    : (action === 'snapshot' || action === 'verify-deleted') &&
        typeof job === 'string' &&
        /^[1-9][0-9]{0,18}$/u.test(job) &&
        BigInt(job) <= 9_223_372_036_854_775_807n
}

function exchange(input: Buffer) {
  const text = decode(input)
  const value: unknown = JSON.parse(text)
  if (!value || typeof value !== 'object') return
  const { attempt, pid, binding, token, secret, action, job } = value as Record<string, unknown>
  const target = action !== undefined || job !== undefined
  if (
    typeof attempt !== 'string' ||
    !uuid.test(attempt) ||
    typeof pid !== 'number' ||
    !Number.isSafeInteger(pid) ||
    pid < 1 ||
    pid > 4294967295 ||
    !hex(binding) ||
    !hex(token) ||
    !hex(secret) ||
    secret === '0'.repeat(64) ||
    (target && !validTarget(action, job)) ||
    text !== JSON.stringify({ attempt, pid, binding, token, secret, action, job }) + '\n'
  )
    return

  const challenge = randomBytes(32).toString('hex')
  const key = Buffer.from(secret, 'hex')
  const fields = { attempt, pid, binding, token, challenge, action, job }
  const parts = [attempt, pid, binding, token, challenge, ...(target ? [action, job] : [])]
  const sign = (direction: string, suffix: string[] = []) =>
    createHmac('sha256', key)
      .update([direction, ...parts, ...suffix].join('\n'))
      .digest('hex')
  const frame = (mac: string, result?: string) =>
    Buffer.from(JSON.stringify({ ...fields, result, mac }) + '\n')
  const limit = action === 'authority' ? 1024 * 1024 : 64 * 1024
  return {
    pipe: '\\\\.\\pipe\\ryframe-restore-' + attempt,
    request: frame(sign(target ? 'target' : 'request')),
    timeout: target ? (action === 'authority' ? 300_000 : 45_000) : undefined,
    // 外层 JSON 对原始 JSON 的引号和反斜线再转义。原始结果仍按命令的字节上限核对。
    capacity: target ? limit * 2 + maximum : frame(sign('verified')).length,
    clear: () => key.fill(0),
    verify(bytes: Buffer) {
      let expected: Buffer
      let output = 'verified\n'
      if (target) {
        const response: unknown = JSON.parse(decode(bytes))
        if (!response || typeof response !== 'object' || !('result' in response)) return
        const result = response.result
        if (
          typeof result !== 'string' ||
          /[\n\r]/u.test(result) ||
          Buffer.byteLength(result) > limit ||
          Buffer.from(result).toString('utf8') !== result
        )
          return
        const digest = createHash('sha256').update(result).digest('hex')
        expected = frame(sign('result', [digest]), result)
        output = result
      } else expected = frame(sign('verified'))
      if (bytes.length !== expected.length || !timingSafeEqual(bytes, expected)) return
      if (target) {
        const document = parseJson(output)
        if (!document || typeof document !== 'object' || Array.isArray(document)) return
      }
      return output
    },
  }
}

function authenticate(
  session: NonNullable<ReturnType<typeof exchange>>,
  connect: Connect,
): Promise<string | undefined> {
  const { pipe, request, capacity, timeout } = session
  if (request.length > maximum) return Promise.resolve(undefined)
  return new Promise((resolve) => {
    const socket = connect(pipe)
    let settled = false
    let accepted: string | undefined
    const response = Buffer.alloc(capacity)
    let size = 0
    let timer = setTimeout(fail, 5000)
    const overall = timeout ? setTimeout(fail, timeout) : undefined
    function finish(result?: string) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(overall)
      socket.destroy()
      resolve(result)
    }
    function fail() {
      finish()
    }
    function deadline() {
      clearTimeout(timer)
      if (!timeout) timer = setTimeout(fail, ioTimeout)
    }
    function receive(chunk: unknown) {
      if (settled) return
      if (accepted || !Buffer.isBuffer(chunk) || size + chunk.length > capacity) return fail()
      size += chunk.copy(response, size)
      if (!chunk.includes(10)) return
      try {
        accepted = session.verify(response.subarray(0, size))
      } catch {
        return fail()
      }
      if (!accepted) return fail()
      // 同一轮已排队的额外字节也必须拒绝，不等待服务端关闭管道。
      setImmediate(() => finish(accepted))
    }
    socket.on('error', fail)
    socket.once('close', () => finish(accepted))
    socket.once('end', () => finish(accepted))
    socket.once('connect', () => {
      if (settled) return
      deadline()
      try {
        socket.write(request, (error) => {
          if (settled) return
          if (error) return fail()
          deadline()
          socket.on('data', receive)
        })
      } catch {
        fail()
      }
    })
  })
}

/** 一次性子进程。仅通过受管 stdout 返回认证完成的结果，失败不回显响应或异常。 */
export async function restoreWindowClient(input: Readable, connect: Connect) {
  try {
    const bytes = await readInput(input)
    let challenge: ReturnType<typeof exchange>
    try {
      challenge = exchange(bytes)
    } finally {
      bytes.fill(0)
    }
    if (!challenge) return refused
    try {
      const stdout = await authenticate(challenge, connect)
      if (stdout) return { code: 0, stdout, stderr: '' } as const
    } finally {
      challenge.clear()
    }
  } catch {
    return refused
  }
  return refused
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const result =
    process.platform === 'win32' && process.argv.length === 2
      ? await restoreWindowClient(process.stdin, (pipe) => createConnection({ path: pipe }))
      : refused
  process.exitCode = result.code
  const stream = result.code === 0 ? process.stdout : process.stderr
  stream.once('error', () => {
    process.exitCode = 1
  })
  stream.write(result.code === 0 ? result.stdout : result.stderr)
}
