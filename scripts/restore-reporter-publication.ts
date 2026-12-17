import { lstatSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { evidenceDirectory } from './restore-verification.ts'

export function proofPaths(restoreId: string) {
  const root = evidenceDirectory(path.resolve('.local-tests/playwright-real'), '恢复证明输出目录')
  const prefix = path.join(root, `restore-${restoreId}`)
  return {
    proof: `${prefix}.json`,
    runtime: `${prefix}-runtime.json`,
    tests: `${prefix}-tests.json`,
  }
}

export function requireUnusedProofPaths(paths: ReturnType<typeof proofPaths>) {
  for (const file of Object.values(paths)) {
    try {
      lstatSync(file)
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue
      throw error
    }
    throw new Error('恢复证明输出必须使用全新的演练 ID')
  }
}

export function publishProof(
  paths: ReturnType<typeof proofPaths>,
  proof: Readonly<Record<string, unknown>>,
  runtimeBytes: Uint8Array,
  testsBytes: Uint8Array,
) {
  const files = [
    { path: paths.runtime, bytes: runtimeBytes },
    { path: paths.tests, bytes: testsBytes },
    { path: paths.proof, bytes: Buffer.from(JSON.stringify(proof, null, 2) + '\n') },
  ]
  requireUnusedProofPaths(paths)
  const created: string[] = []
  try {
    for (const file of files) {
      writeFileSync(file.path, file.bytes, { flag: 'wx' })
      created.push(file.path)
    }
  } catch (error) {
    for (const file of created.reverse()) unlinkSync(file)
    throw error
  }
}
