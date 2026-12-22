import type { Page } from '@playwright/test'
import { describe, expect, it, vi } from 'vitest'
import { verifyAndDeleteOrders } from '../browser-business/business-support'

vi.mock('../browser-real/support', () => ({
  act: (page: { observed: () => unknown }) => page.observed(),
  isolatedName: vi.fn(),
}))

const names = ['sample-a', 'sample-b', 'sample-c']
const otherTenant = 'tenant-1234abcd'
const endpoint = '/api/v1/business/order/order'

function sample() {
  const tenant = 'tenant-aabbccdd'
  return {
    origin: 'http://127.0.0.1:4174',
    tenant,
    code: 200,
    total: 3,
    rows: names.map((code, index) => ({
      id: '900719925474099' + (index + 3),
      code,
      tenant_id: tenant,
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:01Z',
    })),
  }
}

type Sample = ReturnType<typeof sample>

function scenario(first: Sample, second: Sample) {
  const reads = [first, second]
  let current = first
  function reply(body: unknown) {
    return { status: () => 200, json: async () => body, dispose: vi.fn() }
  }
  const remove = vi.fn<(url: string, options: unknown) => Promise<ReturnType<typeof reply>>>(
    async () => reply({ code: 200 }),
  )
  const page = {
    observed() {
      const next = reads.shift()
      if (!next) throw new Error('意外重复读取订单上下文')
      current = next
      return {
        url: () => current.origin + '/api/v1/system/posts',
        request: () => ({
          allHeaders: async () => ({
            authorization: current === first ? 'first' : 'renewed',
            'x-tenant-id': current.tenant,
          }),
        }),
      }
    },
    url: () => current.origin + '/system/post',
    request: {
      get: vi.fn(async () =>
        reply({
          code: current.code,
          data: remove.mock.calls.length
            ? { total: 0, items: [] }
            : { total: current.total, items: current.rows },
        }),
      ),
      delete: remove,
    },
  }
  return { run: () => verifyAndDeleteOrders(page as unknown as Page, names), remove }
}

describe('业务迁移订单清理', () => {
  it('允许行重新排序和同租户令牌续期，且只按首次确认的主键各删除一次', async () => {
    const first = sample()
    const second = sample()
    second.rows.reverse()
    const { run, remove } = scenario(first, second)
    await run()
    expect(remove).toHaveBeenCalledTimes(3)
    for (const row of first.rows) {
      expect(remove).toHaveBeenCalledWith(first.origin + endpoint + '/' + row.id, {
        headers: { authorization: 'renewed', 'x-tenant-id': first.tenant },
        maxRedirects: 0,
      })
    }
  })

  const last = (fields: Record<string, unknown>) => (s: Sample) => Object.assign(s.rows[2], fields)
  const changes: [string, (s: Sample) => void][] = [
    ['错租户行', last({ tenant_id: otherTenant })],
    ['重复主键', (s) => last({ id: s.rows[0].id })(s)],
    ['重复编码', (s) => last({ code: s.rows[0].code })(s)],
    ['额外成员', (s) => s.rows.push({ ...s.rows[2], id: '42', code: 'extra' })],
    ['缺失成员', (s) => s.rows.pop()],
    ['主键类型错误', last({ id: 7 })],
    ['非规范主键', last({ id: '01' })],
    ['接口错误', (s) => Object.assign(s, { code: 500 })],
    ['错误总数', (s) => Object.assign(s, { total: 4 })],
    ['缺少创建时间', last({ created_at: '' })],
  ]
  it.each(changes)('两次读取均需独立拒绝%s，整批零删除', async (_label, change) => {
    for (const index of [0, 1]) {
      const reads = [sample(), sample()] as const
      change(reads[index])
      const { run, remove } = scenario(...reads)
      await expect(run()).rejects.toThrow()
      expect(remove).not.toHaveBeenCalled()
    }
  })

  const drift: [string, (s: Sample) => void][] = [
    ['新来源', (s) => Object.assign(s, { origin: 'http://127.0.0.1:4175' })],
    [
      '租户与请求头共同切换',
      (s) => {
        s.tenant = otherTenant
        for (const row of s.rows) row.tenant_id = otherTenant
      },
    ],
    ['替换主键', last({ id: '42' })],
    [
      '主键与业务编码错配',
      (s) => {
        s.rows[1].code = names[2]
        s.rows[2].code = names[1]
      },
    ],
    ['行时间变化', last({ updated_at: '2026-12-01T00:01:00Z' })],
    ['新增字段', last({ revision: 3 })],
  ]
  it.each(drift)('二次读取出现%s时不删除任何记录', async (_label, change) => {
    const second = sample()
    change(second)
    const { run, remove } = scenario(sample(), second)
    await expect(run()).rejects.toThrow()
    expect(remove).not.toHaveBeenCalled()
  })
})
