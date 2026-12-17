import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { createConnection } from 'node:net'
import type { Duplex, Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'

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

function exchange(input: Buffer) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input)
  const value: unknown = JSON.parse(text)
  if (!value || typeof value !== 'object') return
  const { attempt, pid, binding, token, secret } = value as Record<string, unknown>
  if (
    typeof attempt !== 'string' ||
    !uuid.test(attempt) ||
    typeof pid !== 'number' ||
    !Number.isSafeInteger(pid) ||
    pid < 1 ||
    !hex(binding) ||
    !hex(token) ||
    !hex(secret) ||
    text !== JSON.stringify({ attempt, pid, binding, token, secret }) + '\n'
  )
    return
  const challenge = randomBytes(32).toString('hex')
  const key = Buffer.from(secret, 'hex')
  const frame = (kind: 'request' | 'verified') => {
    const mac = createHmac('sha256', key)
      .update([kind, attempt, pid, binding, token, challenge].join('\n'), 'utf8')
      .digest('hex')
    return Buffer.from(JSON.stringify({ attempt, pid, binding, token, challenge, mac }) + '\n')
  }
  try {
    return {
      pipe: '\\\\.\\pipe\\ryframe-restore-' + attempt,
      request: frame('request'),
      expected: frame('verified'),
    }
  } finally {
    key.fill(0)
  }
}

function authenticate(
  { pipe, request, expected }: NonNullable<ReturnType<typeof exchange>>,
  connect: Connect,
): Promise<boolean> {
  if (request.length > maximum || expected.length > maximum) return Promise.resolve(false)
  return new Promise((resolve) => {
    const socket = connect(pipe)
    let settled = false
    let accepted = false
    const response = Buffer.alloc(expected.length)
    let size = 0
    let timer = setTimeout(fail, 5000)
    function finish(valid: boolean) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(valid)
    }
    function fail() {
      finish(false)
    }
    function deadline() {
      clearTimeout(timer)
      timer = setTimeout(fail, ioTimeout)
    }
    function receive(chunk: unknown) {
      if (!Buffer.isBuffer(chunk) || size + chunk.length > expected.length) return fail()
      size += chunk.copy(response, size)
      if (!chunk.includes(10)) return
      if (size !== expected.length || !timingSafeEqual(response, expected)) return fail()
      accepted = true
      // 同一轮已排队的额外字节也必须拒绝，不等待服务端关闭管道。
      setImmediate(() => finish(true))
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

/** 一次性子进程。终端只接收固定结果，未核验的管道响应和异常不回传。 */
export async function restoreWindowClient(input: Readable, connect: Connect) {
  try {
    const bytes = await readInput(input)
    let challenge: ReturnType<typeof exchange>
    try {
      challenge = exchange(bytes)
    } finally {
      bytes.fill(0)
    }
    if (challenge && (await authenticate(challenge, connect)))
      return { code: 0, stdout: 'verified\n', stderr: '' } as const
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
