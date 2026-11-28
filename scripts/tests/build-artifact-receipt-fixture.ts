import path from 'node:path'
import { canonicalDigest, type SourceInventory } from '../build-source-inventory.ts'
import type { productionFiles } from '../restore-build.ts'

type BackendRole = 'api' | 'worker'
export type FixtureBuildFile = ReturnType<typeof productionFiles>[number]

const emptyGroup = () => ({ sha256: canonicalDigest([]), files: [] })

function inventory(head: string): SourceInventory {
  return {
    source: {
      snapshot: { head, patch_sha256: 'd'.repeat(64), files: [], clean: true },
      worktree_fingerprint: `sha256:${'1'.repeat(64)}`,
    },
    files: [],
    guard: { head, index_sha256: '2'.repeat(64), modes_sha256: '3'.repeat(64) },
  }
}

const backendBuildJobs = '1'

function backendCommand(role: BackendRole) {
  const [feature, name] = role === 'api' ? ['bin-api', 'ryframe'] : ['bin-worker', 'ryframe-worker']
  return [
    'cargo',
    'build',
    '--locked',
    '-p',
    'ryframe',
    '--no-default-features',
    '--features',
    feature,
    '--bin',
    name,
    '--jobs',
    backendBuildJobs,
    '--message-format=json',
  ]
}

export function backendBuild(head: string, artifact: ReturnType<typeof artifactFactory>) {
  return {
    format_version: 2,
    kind: 'restore-backend-build',
    sources: {
      product: { api: emptyGroup(), worker: emptyGroup() },
      tools: emptyGroup(),
      full: inventory(head),
    },
    build: {
      commands: { api: backendCommand('api'), worker: backendCommand('worker') },
      profile: 'dev',
      target: 'x86_64-pc-windows-msvc',
      jobs: backendBuildJobs,
      toolchain: { cargo: 'cargo 1.91.0', rustc: 'rustc 1.91.0\nhost: x86_64-pc-windows-msvc' },
      environment: { variables: [], sha256: canonicalDigest([]) },
    },
    artifacts: {
      api: artifact('api', '3'.repeat(64)),
      worker: artifact('worker', '4'.repeat(64)),
    },
  }
}

export function frontendBuild(head: string, files: FixtureBuildFile[]) {
  return {
    format_version: 3,
    kind: 'restore-frontend-build',
    sources: {
      product: { frontend: emptyGroup() },
      tools: emptyGroup(),
      full: inventory(head),
    },
    build: {
      command: ['vite', 'build'],
      mode: 'production',
      target: 'vite-default',
      toolchain: {
        node: 'v24.0.0',
        pnpm: { pinned: '11.20.0', observed: '11.20.0' },
        vite: '7.1.7',
      },
      configuration: {
        environment: 'test',
        directory: 'config',
        files: [{ path: 'config/app.test.toml', sha256: '6'.repeat(64) }],
        tools: [],
      },
      identity: {
        frontend_commit: head,
        source_file: { path: '.local-tests/build/source.json', sha256: '7'.repeat(64) },
      },
    },
    files,
  }
}

export function artifactFactory(directory = process.cwd()) {
  return (role: BackendRole, digest: string) => ({
    executable: path.resolve(directory, `${role}.exe`),
    command: backendCommand(role),
    bytes: 1,
    sha256: digest,
  })
}
