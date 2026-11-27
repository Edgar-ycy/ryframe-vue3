import { renderResourceAssets } from './index.mjs'
import { parseJson } from './json.ts'

type ResourceHeader = { schema_version: 1; profile: 'flat_crud' }
type RenderResource = Parameters<typeof renderResourceAssets>[0][number]
type BufferSource = Parameters<typeof Buffer.from>[0]

interface RenderRequest {
  format_version: 1
  generator_version: unknown
  aggregate: unknown
  resources: readonly ResourceHeader[]
}

export const maxInputBytes = 16 * 1024 * 1024
export const maxOutputBytes = 64 * 1024 * 1024

export function renderRequest(source: string): string {
  if (Buffer.byteLength(source, 'utf8') > maxInputBytes) throw new Error('输入超过 16 MiB')
  const input: unknown = parseJson(source)
  const keys = ['format_version', 'generator_version', 'aggregate', 'resources']
  if (
    !input ||
    Array.isArray(input) ||
    typeof input !== 'object' ||
    Object.keys(input).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(input, key))
  )
    throw new Error('请求字段不完整或包含未知字段')
  const request = input as Record<string, unknown>
  if (request.format_version !== 1) throw new Error('不支持的资源渲染协议版本；请同步前后端工具')
  if (!Array.isArray(request.resources)) throw new Error('resources 必须是资源数组')
  const resources: readonly unknown[] = request.resources
  for (const entry of resources) {
    const resource = entry as { schema_version?: unknown; profile?: unknown } | null
    if (resource?.schema_version !== 1 || resource.profile !== 'flat_crud') {
      throw new Error('仅支持 schema_version=1 的 flat_crud 资源；请先完成后端资源校验')
    }
  }
  const validated = input as RenderRequest
  // 完整资源模型由后端校验；本协议检查资源版本和模式，生成器选项由渲染器校验。
  const assets = renderResourceAssets(
    validated.resources as readonly (ResourceHeader & RenderResource)[],
    validated.generator_version,
    { aggregate: validated.aggregate },
  )
  const output =
    JSON.stringify({ format_version: 1, generator_version: validated.generator_version, assets }) +
    '\n'
  if (Buffer.byteLength(output, 'utf8') > maxOutputBytes)
    throw new Error('生成结果超过 64 MiB；请拆分业务批次')
  return output
}

export async function readRequest(
  stream: AsyncIterable<unknown> | Iterable<unknown>,
): Promise<string> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as BufferSource)
    bytes += buffer.length
    if (bytes > maxInputBytes) throw new Error('输入超过 16 MiB；未写入任何资产')
    chunks.push(buffer)
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
  } catch {
    throw new Error('输入不是有效 UTF-8；请通过标准输入传递资源 JSON')
  }
}
