import { isDeepStrictEqual } from 'node:util'
import { expect, type Page } from '@playwright/test'
import { isolatedOrigin } from '../browser-real/network'
import { act, isolatedName } from '../browser-real/support'

const resourcePath = '/api/v1/business/order/order'

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('业务夹具响应不是对象')
  return Object.fromEntries(Object.entries(value))
}

async function requestContext(page: Page) {
  // 业务样本通过正式 API 准备；迁移、取消和清理由平台页面的真实操作完成。
  // 只复用本次页面的请求头，不读取或改写客户端 Token，不记录凭据。
  const response = await act(page, 'GET', '/api/v1/system/posts', () => page.goto('/system/post'))
  const origin = isolatedOrigin(page.url())
  expect(new URL(response.url()).origin).toBe(origin)
  const observed = await response.request().allHeaders()
  const headers = Object.fromEntries(
    Object.entries(observed).filter(([name]) =>
      ['authorization', 'x-tenant-id', 'x-forwarded-for', 'accept-language'].includes(name),
    ),
  )
  if (!headers.authorization || !/^tenant-[a-f0-9]{8}$/u.test(headers['x-tenant-id'] || ''))
    throw new Error('业务样本缺少本次隔离租户的权威请求上下文')
  return { origin, headers }
}

export async function createOrders(page: Page): Promise<string[]> {
  const { origin, headers } = await requestContext(page)
  const names = Array.from({ length: 3 }, () => isolatedName('迁移业务'))
  for (const code of names) {
    const response = await page.request.post(`${origin}${resourcePath}`, {
      headers,
      data: { code },
      maxRedirects: 0,
    })
    expect(response.status()).toBe(200)
    const body = record(await response.json())
    expect(body.code).toBe(200)
    await response.dispose()
  }
  await verifyOrders(page, names)
  return names
}

async function orderRows(page: Page, names: string[], owner?: { origin: string; tenant: string }) {
  const { origin, headers } = await requestContext(page)
  const tenant = headers['x-tenant-id']
  if (owner && (owner.origin !== origin || owner.tenant !== tenant))
    throw new Error('业务订单来源或租户已变化')
  const response = await page.request.get(`${origin}${resourcePath}`, { headers, maxRedirects: 0 })
  try {
    expect(response.status()).toBe(200)
    const body = record(await response.json())
    if (body.code !== 200) throw new Error('读取业务订单失败')
    const data = record(body.data)
    const remaining = new Set(names)
    if (
      names.length !== 3 ||
      remaining.size !== names.length ||
      data.total !== names.length ||
      !Array.isArray(data.items) ||
      data.items.length !== names.length
    )
      throw new Error('业务订单清单不完整或存在额外成员')
    const rows = new Map<string, Record<string, unknown>>()
    for (const item of data.items) {
      const row = record(item)
      if (
        row.tenant_id !== tenant ||
        typeof row.code !== 'string' ||
        !remaining.delete(row.code) ||
        typeof row.id !== 'string' ||
        !/^[1-9][0-9]*$/u.test(row.id) ||
        rows.has(row.id) ||
        typeof row.created_at !== 'string' ||
        !row.created_at.trim() ||
        typeof row.updated_at !== 'string' ||
        !row.updated_at.trim()
      )
        throw new Error('业务订单归属、编码、主键或时间字段无效')
      rows.set(row.id, row)
    }
    return { origin, tenant, headers, rows }
  } finally {
    await response.dispose()
  }
}

export async function verifyOrders(page: Page, names: string[]): Promise<void> {
  await orderRows(page, names)
}

export async function verifyAndDeleteOrders(page: Page, names: string[]): Promise<void> {
  const first = await orderRows(page, names)
  const { origin, headers, rows } = await orderRows(page, names, first)
  // 按主键核对完整行，允许列表换序。整批一致后才使用首次确认的主键清理。
  if (!isDeepStrictEqual(first.rows, rows)) throw new Error('业务订单行已变化，拒绝清理')
  for (const id of first.rows.keys()) {
    const response = await page.request.delete(`${origin}${resourcePath}/${id}`, {
      headers,
      maxRedirects: 0,
    })
    expect(response.status()).toBe(200)
    await response.dispose()
  }
  const response = await page.request.get(`${origin}${resourcePath}`, { headers, maxRedirects: 0 })
  expect(record(record(await response.json()).data).total).toBe(0)
  await response.dispose()
}
