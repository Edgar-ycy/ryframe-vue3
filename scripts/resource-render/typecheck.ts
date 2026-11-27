import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import type * as TypeScript from 'typescript'

import type { renderFields } from './fields.ts'
import type { renderTransport } from './transport.ts'
import { verifyContract } from './typecheck/contract.ts'

type Resource = Parameters<typeof renderFields>[0] & Parameters<typeof renderTransport>[0]
type Field = Resource['fields'][number]
type Values = Record<string, unknown>
type RuntimeModule = { exports: Record<string, unknown> }
type RequireModule = (specifier: string) => RuntimeModule['exports']
type EvaluateModule = (
  require: RequireModule,
  module: RuntimeModule,
  exports: RuntimeModule['exports'],
) => void

type Descriptor = {
  key: string
  label: string
  kind?: string
  placeholder?: string
  options?: readonly { label: string; value: unknown }[]
  positiveValue?: unknown
  format?: (value: string) => string
  disabledOnEdit?: boolean
  editOnly?: boolean
  invalidMessage?: string
}

type Presentation = {
  columns: readonly Descriptor[]
  formFields: readonly Descriptor[]
  queryFields: readonly Descriptor[]
  permissions: { list: string; create: string; update: string; remove: string }
  labels: { title: string }
  resource: {
    emptyForm(): Values
    editForm(record: Values): Values
    createInput(form: Values): Values
    updateInput(form: Values): Values
    initialQuery(): Values
    recordId(record: Values): string
    messages: { deleteConfirm(record: Values): string }
  }
}

type CreatePresentation = (
  translate: (zh: string, en: string) => string,
  formatDate: (value: string) => string,
) => Presentation

const [frontend, root] = process.argv.slice(2)
const require = createRequire(path.join(frontend, 'package.json'))
const ts = require('typescript') as typeof TypeScript
const resource = JSON.parse(fs.readFileSync(path.join(root, 'resource.json'), 'utf8')) as Resource
const { fields, pascal_name: pascal, name, api, revision_field: revisionField } = resource
const generated = `src/generated/resources/${name}`
verifyContract({ frontend, root, ts, fields, pascal, api, generated, revisionField })
// 执行相同 TS 源码，核验聚合没有遗漏、重复、乱序或改变值类型。
const modules = new Map<string, RuntimeModule>()
function load(file: string): RuntimeModule['exports'] {
  if (modules.has(file)) return modules.get(file)!.exports
  const module: RuntimeModule = { exports: {} }
  modules.set(file, module)
  const source = fs.readFileSync(file, 'utf8')
  const code = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  const localRequire: RequireModule = (specifier) => {
    const target = specifier.startsWith('@/')
      ? path.join(root, 'src', specifier.slice(2))
      : path.resolve(path.dirname(file), specifier)
    return load(fs.existsSync(`${target}.ts`) ? `${target}.ts` : path.join(target, 'index.ts'))
  }
  const evaluate = vm.runInThisContext(`(function(require, module, exports) { ${code}\n})`, {
    filename: file,
  }) as EvaluateModule
  evaluate(localRequire, module, module.exports)
  return module.exports
}
const factory = load(path.join(root, generated, 'fields.ts'))[
  `create${pascal}Presentation`
] as CreatePresentation
const zh = factory(
  (zh) => zh,
  (value) => `日期:${value}`,
)
const en = factory(
  (_zh, en) => en,
  (value) => `Date:${value}`,
)
const formFields = fields.filter((field) => field.usage.create || field.usage.update)
const queryFields = fields.filter((field) => field.usage.filter && field.widget !== 'hidden')
assert.deepEqual(
  Array.from(zh.columns, (field) => field.key),
  fields.filter((field) => field.usage.list).map((field) => field.name),
)
assert.deepEqual(
  Array.from(zh.formFields, (field) => field.key),
  formFields.map((field) => field.name),
)
assert.deepEqual(
  Array.from(zh.queryFields, (field) => field.key),
  queryFields.map((field) => field.name),
)
const form = zh.resource.emptyForm()
assert.deepEqual(
  Object.keys(form),
  formFields.map((field) => field.name),
)
assert.deepEqual(
  Object.keys(zh.resource.createInput(form)),
  fields.filter((field) => field.usage.create).map((field) => field.name),
)
const sampleRecordValue = (field: Field) => {
  if (field.nullable) return null
  if (field.wire_type === 'string') return '12345678901234567890.125000'
  if (field.value_type === 'bool') return true
  if (field.value_type === 'date') return '2026-10-18'
  if (field.value_type === 'date_time') return '2026-10-18T08:30:00.000Z'
  if (field.value_type === 'json') return { key: 'value', count: 2 }
  if (['string'].includes(field.value_type)) return 'text'
  return 1
}
const recordValues: Values = Object.fromEntries(
  fields.map((field) => [field.name, sampleRecordValue(field)] as const),
)
const revision = '18446744073709551615'
if (revisionField) recordValues.revision = revision
const editForm = zh.resource.editForm(recordValues)
const updateForm = revisionField ? { ...form, revision } : form
const updateKeys = fields.filter((field) => field.usage.update).map((field) => field.name)
if (revisionField) {
  updateKeys.push('expected_revision')
  assert.equal(editForm.revision, revision)
  assert.equal(zh.resource.updateInput(editForm).expected_revision, revision)
  assert.throws(() => zh.resource.updateInput(form), /无法确认记录版本/u)
}
assert.deepEqual(Object.keys(zh.resource.updateInput(updateForm)), updateKeys)
for (const field of formFields) {
  if (['date', 'date_time'].includes(field.value_type)) {
    const present = field.value_type === 'date' ? '2026-10-18' : '2026-10-18T08:30:00.000Z'
    if (field.nullable) assert.equal(form[field.name], null)
    for (const action of ['create', 'update'] as const) {
      if (!field.usage[action]) continue
      const convert = zh.resource[`${action}Input`]
      const input = action === 'update' ? updateForm : form
      assert.equal(convert({ ...input, [field.name]: present })[field.name], present)
      assert.equal(
        convert({ ...input, [field.name]: '' })[field.name],
        field.nullable ? null : field.usage[`${action}_optional`] ? undefined : '',
      )
      if (field.nullable || field.usage[`${action}_optional`])
        assert.equal(
          convert({ ...input, [field.name]: null })[field.name],
          field.nullable ? null : undefined,
        )
    }
  }
  if (field.value_type === 'json') {
    const recordValue = recordValues[field.name]
    assert.equal(
      editForm[field.name],
      recordValue === null ? '' : JSON.stringify(recordValue, null, 2),
    )
  } else {
    assert.equal(editForm[field.name], recordValues[field.name])
  }
}
for (const field of queryFields.filter((field) => field.value_type === 'string'))
  assert.equal(zh.resource.initialQuery()[field.name], '')
for (const field of fields) {
  const column = zh.columns.find((column) => column.key === field.name)
  const english = en.columns.find((column) => column.key === field.name)
  if (column) {
    assert.equal(column.label, field.labels.zh_cn)
    assert.equal(english!.label, field.labels.en)
    if (Object.keys(field.enum_values).length) {
      const entries = Object.entries(field.enum_values).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      )
      assert.deepEqual(
        Array.from(column.options!, (option) => option.label),
        entries.map(([, label]) => label.zh_cn),
      )
      const enumValue = (key: string) =>
        field.wire_type === 'string'
          ? key
          : field.value_type === 'bool'
            ? key === 'true'
            : Number(key)
      assert.deepEqual(
        Array.from(column.options!, (option) => option.value),
        entries.map(([key]) => enumValue(key)),
      )
      assert.equal(column.positiveValue, enumValue(entries.at(-1)![0]))
    } else if (field.value_type === 'date_time') assert.equal(column.format!('2026'), '日期:2026')
  }
  if (!(field.usage.create || field.usage.update)) continue
  const control = zh.formFields.find((control) => control.key === field.name)!
  const englishControl = en.formFields.find((control) => control.key === field.name)!
  assert.equal(control.label, field.labels.zh_cn)
  assert.equal(englishControl.label, field.labels.en)
  if (['text', 'textarea', 'date', 'date_time', 'json'].includes(field.widget)) {
    assert.equal(control.placeholder, `请输入${field.labels.zh_cn}`)
    assert.equal(englishControl.placeholder, `Enter ${field.labels.en}`)
  }
  assert.equal(control.disabledOnEdit === true, field.usage.create && !field.usage.update)
  assert.equal(control.editOnly === true, field.usage.update && !field.usage.create)
  const expectedKind =
    field.value_type === 'bool'
      ? 'switch'
      : field.value_type === 'date'
        ? 'date'
        : field.value_type === 'date_time'
          ? 'date_time'
          : field.value_type === 'json'
            ? 'json'
            : Object.keys(field.enum_values).length
              ? 'radio'
              : field.widget === 'number'
                ? 'number'
                : field.widget === 'textarea'
                  ? 'textarea'
                  : 'text'
  assert.equal(control.kind, expectedKind)
  if (field.value_type === 'json') {
    assert.equal(control.invalidMessage, '请输入有效的 JSON')
    const conversion = recordValues[field.name]
    for (const action of ['create', 'update'] as const) {
      if (!field.usage[action]) continue
      const converted = zh.resource[`${action}Input`](editForm)
      assert.deepEqual(converted[field.name], conversion)
    }
  }
  if (['decimal', 'i64', 'u64'].includes(field.value_type) && field.wire_type === 'string') {
    assert.equal(form[field.name], '')
    for (const action of ['create', 'update'] as const) {
      if (!field.usage[action]) continue
      const convert = zh.resource[`${action}Input`]
      const input = action === 'update' ? updateForm : form
      const precise = { ...input, [field.name]: '18446744073709551615.125000' }
      assert.equal(convert(precise)[field.name], precise[field.name])
      assert.equal(
        convert(input)[field.name],
        field.nullable ? null : field.usage[`${action}_optional`] ? undefined : '',
      )
    }
  }
}
for (const field of queryFields) {
  const zhQuery = zh.queryFields.find((control) => control.key === field.name)!
  const enQuery = en.queryFields.find((control) => control.key === field.name)!
  assert.equal(zhQuery.label, field.labels.zh_cn)
  assert.equal(enQuery.label, field.labels.en)
  assert.equal(zhQuery.placeholder, `请输入或选择${field.labels.zh_cn}`)
  assert.equal(enQuery.placeholder, `Enter or select ${field.labels.en}`)
}
const importLikeField = fields.find((field) => field.labels.zh_cn === "hello from '../path")
if (importLikeField) {
  const column = zh.columns.find((column) => column.key === importLikeField.name)
  assert.deepEqual(
    Buffer.from(column!.label, 'utf8'),
    Buffer.from(importLikeField.labels.zh_cn, 'utf8'),
  )
}
assert.deepEqual(
  { ...zh.permissions },
  {
    list: resource.access.permissions.list,
    create: resource.access.permissions.create,
    update: resource.access.permissions.update,
    remove: resource.access.permissions.delete,
  },
)
assert.equal(zh.labels.title, resource.labels.zh_cn)
assert.equal(en.labels.title, resource.labels.en)
assert.equal(zh.resource.recordId(recordValues), String(recordValues.id))
const visibleString = (field: Field) =>
  field.value_type === 'string' && (field.usage.read || field.usage.list)
const label =
  fields.find((field) => field.name === 'name' && visibleString(field)) ??
  fields.find(visibleString)
assert.ok(
  zh.resource.messages
    .deleteConfirm(recordValues)
    .includes(String(recordValues[label?.name ?? 'id'])),
)
console.log(`TypeScript 严格类型及运行时验证通过：${formFields.length} 个表单字段`)
