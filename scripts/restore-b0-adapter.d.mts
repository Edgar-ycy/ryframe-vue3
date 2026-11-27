import type { InventoryFile } from './build-source-inventory.ts'

export const b0Adapter: Readonly<{
  contract: 'legacy-stable-readiness-b0-v1'
  backendProduct: string
  backendExecution: string
  frontend: string
  tree: string
  patch: string
  patchBytes: number
  patchSha256: string
  paths: readonly string[]
}>

export function b0AdapterEvidence(): {
  contract: typeof b0Adapter.contract
  base_backend_sha: string
  base_frontend_sha: string
  reference_adapter_sha: string
  adapter_tree: string
  reconstructed_tree: string
  adapter_paths: string[]
  patch: InventoryFile & { bytes: number }
}
