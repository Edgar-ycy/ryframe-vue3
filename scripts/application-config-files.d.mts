import type { Buffer } from 'node:buffer'

export function readManagedJson(
  root: string,
  relative: string,
  label: string,
): { value: unknown; bytes: Buffer; source: { path: string; sha256: string } } | null
