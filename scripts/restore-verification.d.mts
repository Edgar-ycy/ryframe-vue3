import type { ExecFileSyncOptionsWithStringEncoding } from 'node:child_process'
import type { Buffer } from 'node:buffer'
import type { BoundWorkerTool } from './worker-tool.mjs'

type Command = (
  program: string,
  args: string[],
  options: ExecFileSyncOptionsWithStringEncoding,
) => string

export function evidenceDirectory(value: unknown, label: string): string
export function evidenceFile(value: unknown, label: string): { path: string; bytes: Buffer }
export function verifiedCheckout(
  directory: string,
  sha: string,
  label?: string,
  execute?: Command,
): string
export function verifyRuntime(
  input: {
    receipt: string
    bindings: string
    targetPlan: string
    backend: string
    frontend: string
    baseURL: string
    tool: BoundWorkerTool
  },
  execute?: Command,
  environment?: NodeJS.ProcessEnv,
): string
