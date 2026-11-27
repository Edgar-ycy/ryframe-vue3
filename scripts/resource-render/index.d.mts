import type { renderFields } from './fields.ts'
import type { renderTransport } from './transport.ts'

type Resource = Parameters<typeof renderFields>[0] & Parameters<typeof renderTransport>[0]

interface ResourceAsset {
  resource: string
  root: 'frontend'
  path: string
  content: string
}

export function renderResourceAssets(
  resources: readonly Resource[],
  generatorVersion: unknown,
  options?: { aggregate?: unknown },
): ResourceAsset[]
