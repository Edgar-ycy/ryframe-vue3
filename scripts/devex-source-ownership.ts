import { renderResourceAssets } from './resource-render/index.ts'
import { parseJson } from './resource-render/json.ts'

export const ownershipPath = 'src/api/generated/ownership.json'
const ownershipGenerators = [
  'scripts/generate-api-artifacts.mjs',
  'scripts/generate-api-artifacts.ts',
]
const sharedOpenapi = new Set([
  'src/shared/config/apiPrefix.generated.json',
  'src/shared/markdown/noticePolicy.generated.json',
  'src/shared/security/passwordPolicy.generated.json',
])
const declarationPlugins = new Map<string, readonly [string, string]>([
  ['src/auto-imports.d.ts', ['AutoImport', 'unplugin-auto-import']],
  ['src/components.d.ts', ['Components', 'unplugin-vue-components']],
])
export const typescript = /\.(?:tsx?|mts|cts)$/i

type OwnershipInput = { version?: unknown; generator?: unknown; files?: unknown }

export function validateOpenapiOwnership(input: unknown, tracked: ReadonlySet<string>) {
  const value = input as OwnershipInput | null | undefined
  const generators = ownershipGenerators.filter((file) => tracked.has(file))
  if (
    !value ||
    Object.keys(value).sort().join() !== 'files,generator,version' ||
    value.version !== 1 ||
    generators.length !== 1 ||
    value.generator !== generators[0] ||
    !Array.isArray(value.files) ||
    !value.files.includes(ownershipPath) ||
    new Set(value.files).size !== value.files.length ||
    !value.files.every(
      (file: unknown) =>
        typeof file === 'string' &&
        tracked.has(file) &&
        ((file.startsWith('src/api/generated/') && typescript.test(file)) ||
          file === ownershipPath ||
          sharedOpenapi.has(file)),
    )
  ) {
    throw new Error(`OpenAPI 归属清单无效：${ownershipPath}`)
  }
  return { generator: generators[0], files: value.files as string[] }
}

export function viteDeclarations(config: string) {
  const text = config.replace(/\r\n|\r/gu, '\n')
  const lines = new Set(text.split('\n'))
  const blocks = [...text.matchAll(/^([ ]+)(AutoImport|Components)\(\{\n([\s\S]*?)^\1\}\),?$/gmu)]
  return new Map(
    [...declarationPlugins].filter(([file, [plugin, module]]) => {
      const imported = `import ${plugin} from '${module}/vite'`
      return (
        lines.has(imported) &&
        blocks.some(
          ([, , name, fields]) =>
            name === plugin && fields.split('\n').some((line) => line.trim() === `dts: '${file}',`),
        )
      )
    }),
  )
}

export function generatedResources(tracked: ReadonlySet<string>, read: (path: string) => string) {
  type Resources = Parameters<typeof renderResourceAssets>[0]
  const resources: unknown[] = []
  const generated = new Map<string, string>()
  // 只采用同一检出中受控的资源 IR。分组路径和聚合顺序均由实际渲染器确定。
  for (const file of tracked) {
    const name = /^scripts\/tests\/fixtures\/resource-render\/([a-z][a-z0-9_]*)\.json$/u.exec(
      file,
    )?.[1]
    if (!name || !tracked.has(`src/generated/resources/${name}/index.ts`)) continue
    const input = parseJson(read(file))
    if (
      !input ||
      typeof input !== 'object' ||
      Array.isArray(input) ||
      input.schema_version !== 1 ||
      input.profile !== 'flat_crud' ||
      input.name !== name ||
      input.source_path !== `catalog/resources/${name}.toml` ||
      typeof input.source_hash !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(input.source_hash)
    )
      continue
    resources.push(input)
  }
  if (resources.length) {
    for (const asset of renderResourceAssets(resources as Resources, '1.3.0', {
      aggregate: true,
    })) {
      generated.set(asset.path, asset.content)
    }
  }
  return generated
}
