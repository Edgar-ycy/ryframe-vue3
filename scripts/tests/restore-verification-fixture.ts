import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { TestContext } from 'node:test'
import { sha256 } from '../build-source-inventory.ts'
import { restoreRuntimeBinding } from '../restore-runtime-receipt.ts'
import { evidenceFile } from '../restore-verification.ts'
import { restoreRuntimeFixture } from './build-receipt-fixture.ts'

export function fixture(
  t: TestContext,
  options: NonNullable<Parameters<typeof restoreRuntimeFixture>[0]> = {},
) {
  const local = path.resolve('.local-tests/node-unit')
  mkdirSync(local, { recursive: true })
  const root = mkdtempSync(path.join(local, 'restore verification-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const value = restoreRuntimeFixture({ directory: root, ...options })
  const coordinator = path.join(root, 'coordinator')
  for (const directory of [
    coordinator,
    value.paths.backendProductRoot,
    value.paths.backendExecutionRoot,
    value.paths.frontendRoot,
  ])
    mkdirSync(directory, { recursive: true })
  mkdirSync(path.join(coordinator, 'scripts'))
  const receipt = path.join(root, 'runtime.json')
  const targetPlanPath = path.join(root, 'target-plan.json')
  writeFileSync(value.paths.bindings, value.bindingsBytes)
  writeFileSync(receipt, value.runtimeBytes)
  writeFileSync(targetPlanPath, value.targetPlanBytes)
  const expected = restoreRuntimeBinding({
    record: value.binding.record,
    manifest: value.binding.manifest,
    targetPlanBytes: value.targetPlanBytes,
    frontendEndpoint: value.runtime.endpoints.frontend,
  })
  const toolChecks: string[] = []
  return {
    ...value,
    coordinator,
    expected,
    input: {
      receipt,
      bindings: value.paths.bindings,
      targetPlan: targetPlanPath,
      backend: coordinator,
      frontend: value.paths.frontendRoot,
      baseURL: value.runtime.endpoints.frontend,
      tool: {
        root: coordinator,
        executable: path.join(coordinator, 'registered-xtask'),
        verifyUnchanged: () => toolChecks.push('verify'),
      },
    },
    receipt,
    root,
    targetPlanPath,
    toolChecks,
  }
}

export function verificationOutput(value: ReturnType<typeof fixture>) {
  const runtimeDigest = sha256(evidenceFile(value.receipt, '收据').bytes)
  const bindingDigest = sha256(evidenceFile(value.paths.bindings, '绑定').bytes)
  const process = (role: 'api' | 'worker' | 'frontend') => {
    const identity = value.runtime.processes[role].identity
    const artifact = role === 'frontend' ? undefined : value.runtime.backend.artifacts[role]
    return {
      identity,
      process_receipt: {
        path: value.runtime.processes[role].receipt_path,
        sha256: value.runtime.processes[role].receipt_sha256,
      },
      executable: {
        path: identity.executable,
        bytes: artifact?.bytes ?? 10,
        sha256: artifact?.sha256 ?? '9'.repeat(64),
      },
    }
  }
  return {
    format_version: 1,
    kind: 'restore-runtime-verification',
    status: 'verified',
    runtime_receipt_sha256: runtimeDigest,
    bindings: { path: value.paths.bindings, sha256: bindingDigest },
    build_receipts: {
      backend: {
        path: value.runtime.paths.backend_build,
        sha256: value.runtime.digests.backend_build,
      },
      frontend: {
        path: value.runtime.paths.frontend_build,
        sha256: value.runtime.digests.frontend_build,
      },
      launch: {
        path: value.runtime.paths.launch,
        sha256: value.runtime.digests.launch,
      },
    },
    restore: value.runtime.restore,
    source: value.runtime.source,
    endpoints: value.runtime.endpoints,
    processes: {
      api: process('api'),
      worker: process('worker'),
      frontend: process('frontend'),
    },
    api_readiness: {
      status: 'ready',
      mysql: 'up',
      redis: 'up',
      object_storage: 'not_required',
    },
    frontend: {
      build_receipt_sha256: value.runtime.digests.frontend_build,
      files: value.frontendFiles,
    },
  }
}
