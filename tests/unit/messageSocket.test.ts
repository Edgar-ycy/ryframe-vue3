import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  buildMessageSocketUrl,
  MessageSocket,
  type MessageSocketLike,
} from '@/app/messages/socket/lifecycle'
import { HttpError } from '@/shared/http/client'

import { createSocket, deliveryFrame } from './messageSocketFixtures'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('消息连接生命周期', () => {
  it('连接后分发投递帧，停止时解除回调并关闭连接', async () => {
    const deliveries: string[] = []
    const states: string[] = []
    let closed: [number | undefined, string | undefined] | undefined
    const socket: MessageSocketLike = {
      readyState: 1,
      onopen: null,
      onclose: null,
      onerror: null,
      onmessage: null,
      close: (code, reason) => {
        closed = [code, reason]
      },
      send: vi.fn(),
    }
    const connection = new MessageSocket({
      requestTicket: async () => 'ticket-value',
      apiBaseUrl: '/api',
      origin: 'https://example.test',
      createSocket: (url) => {
        expect(url).toBe('wss://example.test/api/ws?ticket=ticket-value')
        return socket
      },
      onDelivery: (message) => deliveries.push(message.id),
      onStateChange: (state) => states.push(state),
    })

    connection.start()
    await vi.waitFor(() => expect(socket.onmessage).toBeTypeOf('function'))
    socket.onmessage?.({ data: JSON.stringify(deliveryFrame()) } as MessageEvent)
    expect(deliveries).toEqual(['10'])
    expect(states[0]).toBe('connecting')

    connection.stop()
    expect(socket.onmessage).toBeNull()
    expect(closed).toEqual([1000, '消息中心已停止'])
    expect(states.at(-1)).toBe('stopped')
  })

  it('地址构造会清理原查询参数并对票据编码', () => {
    expect(buildMessageSocketUrl('a b', 'http://api.test/base?old=1', 'http://fallback.test')).toBe(
      'ws://api.test/base/ws?ticket=a+b',
    )
    expect(buildMessageSocketUrl('secure', 'https://api.test/', 'http://fallback.test')).toBe(
      'wss://api.test/ws?ticket=secure',
    )
  })

  it('打开连接后发送心跳并分发上下文和协议错误', async () => {
    vi.useFakeTimers()
    const socket = createSocket(1)
    const contextChanged = vi.fn()
    const protocolError = vi.fn()
    const connection = new MessageSocket({
      requestTicket: async () => 'ticket',
      createSocket: () => socket,
      apiBaseUrl: '/api',
      origin: 'https://example.test',
      onDelivery: vi.fn(),
      onTenantContextChanged: contextChanged,
      onProtocolError: protocolError,
    })

    connection.start()
    await vi.waitFor(() => expect(socket.onopen).toBeTypeOf('function'))
    socket.onopen?.(new Event('open'))
    await vi.advanceTimersByTimeAsync(25_000)
    expect(socket.send).toHaveBeenCalledWith('{"v":1,"type":"ping"}')

    socket.onmessage?.({
      data: JSON.stringify({
        v: 1,
        type: 'tenant_context_changed',
        authorization_epoch: 1,
        runtime_epoch: '2',
        placement_generation: '3',
        business_data_state: 'active',
      }),
    } as MessageEvent)
    socket.onmessage?.({
      data: JSON.stringify({ v: 1, type: 'error', code: 'expired', message: '已过期' }),
    } as MessageEvent)
    socket.onmessage?.({ data: '{}' } as MessageEvent)

    expect(contextChanged).toHaveBeenCalledOnce()
    expect(protocolError).toHaveBeenCalledWith({ code: 'expired', message: '已过期' })
    connection.stop()
  })

  it('票据失败会按普通和降级策略调度重连', async () => {
    const callbacks: Array<() => void> = []
    const delays: number[] = []
    const states: string[] = []
    const requestTicket = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('network'))
      .mockRejectedValueOnce(
        new HttpError('不可用', {
          status: 503,
          realtimeStatus: 'unavailable',
          retryAfterSeconds: 2,
        }),
      )
    const connection = new MessageSocket({
      requestTicket,
      onDelivery: vi.fn(),
      onStateChange: (state) => states.push(state),
      random: () => 0.5,
      schedule: (callback, delay) => {
        callbacks.push(callback)
        delays.push(delay)
        return callbacks.length as unknown as ReturnType<typeof setTimeout>
      },
    })

    connection.start()
    await vi.waitFor(() => expect(callbacks).toHaveLength(1))
    expect(delays[0]).toBe(500)
    expect(states).toContain('retrying')

    callbacks.shift()?.()
    await vi.waitFor(() => expect(callbacks).toHaveLength(1))
    expect(delays[1]).toBe(2_000)
    expect(states).toContain('degraded')
    connection.stop()
  })

  it('连续升级后在 hello 前关闭会累积退避，仅当前连接的首个有效 hello 恢复就绪', async () => {
    vi.useFakeTimers()
    const first = createSocket(1)
    const second = createSocket(1)
    const third = createSocket(1)
    const sockets = [first, second, third]
    const delays: number[] = []
    const ready = vi.fn()
    const connection = new MessageSocket({
      requestTicket: async () => 'ticket',
      createSocket: () => sockets.shift()!,
      apiBaseUrl: '/api',
      origin: 'https://example.test',
      onDelivery: vi.fn(),
      onStateChange: (state) => {
        if (state === 'connected') ready()
      },
      random: () => 0.5,
      schedule: (callback, delay) => {
        delays.push(delay)
        return setTimeout(callback, delay)
      },
    })
    const hello = {
      v: 1,
      type: 'hello',
      connection_id: 'session',
      locale: 'zh-CN',
      heartbeat_secs: 25,
    }
    const received = (data: unknown) => ({ data: JSON.stringify(data) }) as MessageEvent
    connection.start()
    try {
      await vi.advanceTimersByTimeAsync(0)
      first.onopen?.(new Event('open'))
      const staleMessage = first.onmessage
      first.onclose?.({ code: 1008 } as CloseEvent)
      await vi.advanceTimersByTimeAsync(500)
      second.onopen?.(new Event('open'))
      staleMessage?.(received(hello))
      second.onmessage?.(received({ ...hello, heartbeat_secs: 0 }))
      second.onclose?.({ code: 1006 } as CloseEvent)
      expect(delays).toEqual([500, 1000])
      expect(ready).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1000)
      third.onopen?.(new Event('open'))
      expect(ready).not.toHaveBeenCalled()
      third.onmessage?.(received(hello))
      third.onmessage?.(received(hello))
      expect(ready).toHaveBeenCalledOnce()
      third.onclose?.({ code: 1006 } as CloseEvent)
      expect(delays).toEqual([500, 1000, 500])
    } finally {
      connection.stop()
    }
  })

  it('连接错误、关闭与停止都会保持单一重连计划', async () => {
    const socket = createSocket(1)
    const schedule = vi.fn(() => 7 as unknown as ReturnType<typeof setTimeout>)
    const clearSchedule = vi.fn()
    const connection = new MessageSocket({
      requestTicket: async () => 'ticket',
      createSocket: () => socket,
      apiBaseUrl: '/api',
      origin: 'https://example.test',
      onDelivery: vi.fn(),
      schedule,
      clearSchedule,
    })

    connection.start()
    await vi.waitFor(() => expect(socket.onerror).toBeTypeOf('function'))
    socket.onerror?.(new Event('error'))
    expect(socket.close).toHaveBeenCalledOnce()
    socket.onclose?.({} as CloseEvent)
    socket.onclose?.({} as CloseEvent)
    expect(schedule).toHaveBeenCalledOnce()

    connection.stop()
    expect(clearSchedule).toHaveBeenCalledWith(7)
  })

  it('已关闭连接的错误回调直接调度且不会重复安排', async () => {
    const socket = createSocket(2)
    const schedule = vi.fn(() => 8 as unknown as ReturnType<typeof setTimeout>)
    const connection = new MessageSocket({
      requestTicket: async () => 'ticket',
      createSocket: () => socket,
      apiBaseUrl: '/api',
      origin: 'https://example.test',
      onDelivery: vi.fn(),
      schedule,
    })

    connection.start()
    await vi.waitFor(() => expect(socket.onerror).toBeTypeOf('function'))
    socket.onerror?.(new Event('error'))
    socket.onerror?.(new Event('error'))
    expect(socket.close).not.toHaveBeenCalled()
    expect(schedule).toHaveBeenCalledOnce()
    connection.stop()
  })

  it('创建连接期间停止会解除业务并在打开后关闭已失效连接', async () => {
    const socket = createSocket()
    const connection = new MessageSocket({
      requestTicket: async () => 'ticket',
      createSocket: () => {
        connection.stop()
        return socket
      },
      apiBaseUrl: '/api',
      origin: 'https://example.test',
      onDelivery: vi.fn(),
    })

    connection.start()
    await vi.waitFor(() => expect(socket.onopen).toBeTypeOf('function'))
    expect(socket.close).not.toHaveBeenCalled()
    expect(socket.onmessage).toBeNull()
    Object.defineProperty(socket, 'readyState', { value: 1 })
    socket.onopen?.(new Event('open'))
    expect(socket.close).toHaveBeenCalledWith(1000, '已失效的消息连接')
    expect(socket.onopen).toBeNull()
  })

  it('停止后丢弃尚未返回的票据且不创建连接', async () => {
    let resolveTicket: ((ticket: string) => void) | undefined
    const socketFactory = vi.fn(() => createSocket())
    const connection = new MessageSocket({
      requestTicket: () =>
        new Promise((resolve) => {
          resolveTicket = resolve
        }),
      createSocket: socketFactory,
      onDelivery: vi.fn(),
    })

    connection.start()
    connection.start()
    connection.stop()
    resolveTicket?.('late-ticket')
    await Promise.resolve()
    expect(socketFactory).not.toHaveBeenCalled()
  })

  it('无浏览器环境时拒绝使用默认来源', () => {
    expect(() => buildMessageSocketUrl('ticket', '/api')).toThrow(
      '消息 WebSocket 只能在浏览器环境中创建',
    )
  })

  it('默认浏览器适配器使用当前来源创建原生连接', async () => {
    const socket = createSocket()
    const WebSocketConstructor = vi.fn(function () {
      return socket
    })
    vi.stubGlobal('window', { location: { origin: 'https://browser.test' } })
    vi.stubGlobal('WebSocket', WebSocketConstructor)
    const connection = new MessageSocket({
      requestTicket: async () => 'ticket',
      apiBaseUrl: '/api',
      onDelivery: vi.fn(),
    })

    connection.start()
    await vi.waitFor(() =>
      expect(WebSocketConstructor).toHaveBeenCalledWith('wss://browser.test/api/ws?ticket=ticket'),
    )
    connection.stop()
  })

  it('浏览器不支持 WebSocket 时进入重试状态', async () => {
    const schedule = vi.fn(() => 9 as unknown as ReturnType<typeof setTimeout>)
    vi.stubGlobal('window', { location: { origin: 'https://browser.test' } })
    vi.stubGlobal('WebSocket', undefined)
    const connection = new MessageSocket({
      requestTicket: async () => 'ticket',
      apiBaseUrl: '/api',
      onDelivery: vi.fn(),
      schedule,
    })

    connection.start()
    await vi.waitFor(() => expect(schedule).toHaveBeenCalledOnce())
    connection.stop()
  })
})
