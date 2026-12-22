import assert from 'node:assert/strict'
import path from 'node:path'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import type * as TypeScript from 'typescript'

import type { renderResourceAssets } from '../../../resource-render/index.ts'
import type { FixtureField, FixtureResource } from './builders.ts'

type Asset = ReturnType<typeof renderResourceAssets>[number]
type Values = Record<string, unknown>
type RuntimeModule = { exports: Record<string, unknown> }
type RequireModule = (specifier: string) => unknown
type ParsedSourceFile = TypeScript.SourceFile & {
  parseDiagnostics: readonly TypeScript.Diagnostic[]
}
type ModuleStatement = TypeScript.Statement & { moduleSpecifier?: TypeScript.Expression }
type EvaluateModule = (
  require: RequireModule,
  module: RuntimeModule,
  exports: RuntimeModule['exports'],
) => void

type Descriptor = {
  key: string
  placeholder?: string
  kind?: string
  disabledOnEdit?: boolean
  editOnly?: boolean
  display?: string
  positiveValue?: unknown
  options?: readonly { value: unknown }[]
  requiredMessage?: string
}

type FixturePresentation = {
  columns: readonly Descriptor[]
  queryFields: readonly Descriptor[]
  formFields: readonly Descriptor[]
  resource: {
    storage?: FixtureResource['storage']
    recordId(record: Values): string
    messages: { deleteConfirm(record: Values): string }
    emptyForm(): Values
    editForm(record: Values): Values
    createInput(form: Values): Values
    updateInput(form: Values): Values
  }
}

type CreatePresentation = (
  translate: (zh: string, en: string) => string,
  formatDate: (value: unknown) => string,
) => FixturePresentation

const frontend = fileURLToPath(new URL('../../../../', import.meta.url))
const require = createRequire(path.join(frontend, 'package.json'))
const ts = require('typescript') as typeof TypeScript

export const lines = (source: string) => source.replace(/\n$/, '').split('\n').length

export function importsExist(assets: readonly Asset[]) {
  const files = new Map(assets.map((asset) => [asset.path, asset.content] as const))
  let checked = 0
  for (const [file, source] of files) {
    if (!file.endsWith('.ts')) continue
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true) as ParsedSourceFile
    assert.equal(tree.parseDiagnostics.length, 0, `${file} 语法错误`)
    for (const statement of tree.statements) {
      const specifier = (statement as ModuleStatement).moduleSpecifier
      if (!specifier || !ts.isStringLiteral(specifier)) continue
      const target = specifier.text
      // 只校验相对 TS 模块；Vue 页面及 @/、package 等外部入口由对应门禁处理。
      if (!target.startsWith('.') || target.endsWith('.vue')) continue
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), target))
      assert.ok(
        [resolved, `${resolved}.ts`, `${resolved}/index.ts`].some((name) => files.has(name)),
        `${file} 引用缺失 ${target}`,
      )
      checked += 1
    }
  }
  return checked
}

// 只替换离线出站端口；所有字段聚合、表单转换及 options 函数执行生成的 TS 源码。
export function execute(resource: FixtureResource, assets: readonly Asset[], english = false) {
  const prefix = `src/generated/resources/${resource.name}/`
  const files = new Map(assets.map((asset) => [asset.path, asset.content] as const))
  const modules = new Map<string, RuntimeModule>()
  const ports = {
    '@/components/business/flat-crud': { defineFlatCrudResource: (value: unknown) => value },
    '@/shared/http/types': { emptyPageResponse: () => ({ items: [], total: 0 }) },
    '@/api/generated/operations/system': Object.fromEntries(
      Object.values(resource.api.operations).map((name) => [
        name,
        () => {
          throw new Error('离线测试不调用传输端口')
        },
      ]),
    ),
  }
  function load(file: string): RuntimeModule['exports'] {
    if (modules.has(file)) return modules.get(file)!.exports
    const source = files.get(file)
    assert.equal(typeof source, 'string', `缺少运行时模块 ${file}`)
    const module: RuntimeModule = { exports: {} }
    modules.set(file, module)
    const code = ts.transpileModule(source!, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText
    const localRequire: RequireModule = (specifier) => {
      if (Object.hasOwn(ports, specifier)) return ports[specifier as keyof typeof ports]
      assert.ok(specifier.startsWith('.'), `未登记外部端口 ${specifier}`)
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier))
      return load(files.has(`${target}.ts`) ? `${target}.ts` : `${target}/index.ts`)
    }
    const evaluate = vm.runInNewContext(
      `(function(require, module, exports) { ${code}\n})`,
      {},
      { filename: file },
    ) as EvaluateModule
    evaluate(localRequire, module, module.exports)
    return module.exports
  }
  const factory = load(`${prefix}fields.ts`)[
    `create${resource.pascal_name}Presentation`
  ] as CreatePresentation
  return factory(
    (zh, en) => (english ? en : zh),
    (value) => `日期:${value}`,
  )
}

export function descriptors(presentation: FixturePresentation, resource: FixtureResource) {
  const selections = {
    columns: (field: FixtureField) => field.usage.list,
    queryFields: (field: FixtureField) => field.usage.filter && field.widget !== 'hidden',
    formFields: (field: FixtureField) => field.usage.create || field.usage.update,
  }
  const selectedFields = Object.entries(selections) as [
    keyof typeof selections,
    (field: FixtureField) => boolean,
  ][]
  for (const [name, selected] of selectedFields) {
    const expected = resource.fields.filter(selected).map((field) => field.name)
    const actual = Array.from(presentation[name], (field) => field.key)
    assert.deepEqual(actual, expected, name)
    assert.equal(new Set(actual).size, actual.length, `${name} 字段重复`)
  }
  const form = presentation.resource.emptyForm()
  assert.deepEqual(
    Object.keys(form),
    resource.fields.filter(selections.formFields).map((f) => f.name),
  )
  for (const action of ['create', 'update'] as const) {
    assert.deepEqual(
      Object.keys(presentation.resource[`${action}Input`](form)),
      resource.fields.filter((field) => field.usage[action]).map((field) => field.name),
    )
  }
}
