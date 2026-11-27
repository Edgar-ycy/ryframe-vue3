import type { BuildIdentity } from './build-identity.mjs'
import type { sourceDomains } from './build-source-domains.ts'
import type { FrontendConfiguration } from './frontend-tool-config.mjs'

type BuildToolchain = {
  node: string
  pnpm: { pinned: string; observed: string }
  vite: string
}

type BuildContext = {
  command: ['vite', 'build']
  mode: 'production'
  target: 'vite-default'
  toolchain: BuildToolchain
  configuration: FrontendConfiguration['configuration']
  identity: BuildIdentity
}

export type ToolchainObserver = (root: string, environment: NodeJS.ProcessEnv) => BuildToolchain
export type BuildSourceSnapshot = {
  sources: ReturnType<typeof sourceDomains>
  build: BuildContext
}

export function buildSourceSnapshot(
  root: string,
  environment?: NodeJS.ProcessEnv,
  observeToolchain?: ToolchainObserver,
  selectedEnvironment?: string,
): BuildSourceSnapshot
export function observedToolchain(root: string, environment?: NodeJS.ProcessEnv): BuildToolchain
export function observedExternalToolchain(root: string): BuildToolchain
export function validateBuildContext(value: unknown): BuildContext
