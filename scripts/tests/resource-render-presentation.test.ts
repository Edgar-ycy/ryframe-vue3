import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import { renderResourceAssets } from '../resource-render/index.ts'
import { execute } from './fixtures/resource-render/boundary-runtime.ts'
import { resourceDefinition } from '../resource-render/resource.ts'
import { fixture, type FixtureResource } from './fixtures/resource-render/builders.ts'
import { order } from './fixtures/resource-render/order-ir.ts'

const post = JSON.parse(
  await readFile(new URL('./fixtures/resource-render/post.json', import.meta.url), 'utf8'),
) as FixtureResource

test('生成状态枚举及筛选使用字符串次序，必填提示不误加给开关', () => {
  const resource = structuredClone(post)
  const status = resource.fields.find((field) => field.name === 'status')!
  status.enum_values = { 2: { zh_cn: '二', en: 'Two' }, 10: { zh_cn: '十', en: 'Ten' } }
  status.usage.filter = true
  const code = resource.fields.find((field) => field.name === 'code')!
  const presentation = execute(resource, renderResourceAssets([resource], '1.3.0'))
  assert.equal(Object.hasOwn(presentation.resource, 'storage'), false)
  assert.equal(presentation.columns.find((field) => field.key === 'status')!.positiveValue, '2')
  assert.deepEqual(
    Array.from(
      presentation.queryFields.find((field) => field.key === 'status')!.options!,
      (option) => option.value,
    ),
    ['10', '2'],
  )
  assert.ok(presentation.formFields.find((field) => field.key === 'code')!.requiredMessage)
  code.widget = 'switch'
  const toggle = execute(resource, renderResourceAssets([resource], '1.3.0'))
  assert.equal(toggle.formFields.find((field) => field.key === 'code')!.requiredMessage, undefined)
})

test('资源映射保留联合主键及可读名称的选择', () => {
  const resource = { ...post, primary_key: ['tenant_id', 'order_id'], tenant_field: 'tenant_id' }
  const mappings = Object.fromEntries(
    ['query_defaults', 'empty_form', 'edit_form', 'create_input', 'update_input'].map((name) => [
      name,
      '',
    ]),
  ) as Record<keyof Parameters<typeof resourceDefinition>[1], string>
  const output = resourceDefinition(resource, mappings)
  assert(output.includes('recordId: record => String(record.order_id)'))
  assert(output.includes('`Delete ${String(record.name)}?`'))
  assert(!output.includes('{{'))
  const noLabels = { ...resource, fields: [] }
  assert(resourceDefinition(noLabels, mappings).includes('`Delete ${String(record.order_id)}?`'))
})

function minimalOrder() {
  const resource = order()
  const tenant = resource.fields.find((field) => field.name === 'tenant_id')!
  tenant.usage.read = false
  tenant.usage.list = true
  const id = resource.fields.find((field) => field.name === 'id')!
  const code = structuredClone(post.fields.find((field) => field.name === 'code')!)
  return {
    ...resource,
    fields: [tenant, id, code],
    indexes: [{ name: 'uk_order_code', fields: ['tenant_id', 'code'], unique: true }],
  }
}

function assertDeleteLabel(resource: FixtureResource, expected: string) {
  const row = {
    tenant_id: 'TENANT',
    id: '18446744073709551614',
    code: 'ORD-42',
    name: '名称',
    title: '标题',
    access_token: 'PRIVATE-FIELD',
  }
  const assets = renderResourceAssets([resource], '1.3.0')
  const zh = execute(resource, assets).resource
  const en = execute(resource, assets, true).resource
  assert.equal(zh.recordId(row), row.id)
  assert.equal(zh.messages.deleteConfirm(row), `确定删除 ${expected} 吗？`)
  assert.equal(en.messages.deleteConfirm(row), `Delete ${expected}?`)
}

test('订单删除确认显示租户内唯一编码，仅用非租户主键发起删除', () => {
  const resource = minimalOrder()
  assertDeleteLabel(resource, 'ORD-42')
  resource.indexes[0]!.fields = ['code']
  assertDeleteLabel(resource, 'ORD-42')
  assertDeleteLabel(post, '名称')
  assertDeleteLabel(fixture('notice'), '标题')
})

test('删除确认不以可见的令牌字段、隐藏编码或只在详情返回的字段作为标识', () => {
  const resource = minimalOrder()
  const code = resource.fields.find((field) => field.name === 'code')!
  // 不能由任意可读字符串推断业务名称，即便它在字段列表里排第一。
  resource.fields.unshift({ ...code, name: 'access_token', column: 'access_token' })
  assertDeleteLabel(resource, 'ORD-42')
  code.widget = 'hidden'
  assertDeleteLabel(resource, '18446744073709551614')
  code.widget = 'text'
  code.usage.list = false
  assertDeleteLabel(resource, '18446744073709551614')
  code.usage.list = true
  code.nullable = true
  assertDeleteLabel(resource, '18446744073709551614')
})

test('非唯一编码、多列共同唯一或自定义租户字段均回退到原主键', () => {
  const resource = minimalOrder()
  const index = resource.indexes[0]!
  index.unique = false
  assertDeleteLabel(resource, '18446744073709551614')
  index.unique = true
  index.fields.push('region')
  assertDeleteLabel(resource, '18446744073709551614')
  resource.tenant_field = 'code'
  resource.primary_key = ['code', 'id']
  index.fields = ['code']
  assertDeleteLabel(resource, '18446744073709551614')
})
