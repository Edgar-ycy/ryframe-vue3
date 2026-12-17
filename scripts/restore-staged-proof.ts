import { Buffer } from 'node:buffer'
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  writeFileSync,
  type BigIntStats,
} from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { checkApplicationPath } from './application-config-paths.ts'
import { sha256 } from './build-source-inventory.ts'
import type { RealBrowserEnvironment } from './real-browser-environment.ts'
import { parseJson } from './resource-render/json.ts'
import { buildRestoreEvidence } from './restore-proof.ts'
import {
  instant,
  registeredDocumentDescriptor,
  restoreProofBindings,
} from './restore-proof-bindings.ts'
import {
  proofPaths,
  publishProof,
  requireUnusedProofPaths,
} from './restore-reporter-publication.ts'
import { isRestoreIdentifier } from './restore-runtime-receipt.ts'
import { evidenceDirectory, evidenceFile } from './restore-verification.ts'
import { samePath } from './restore-verification-result.ts'

type Restore = NonNullable<RealBrowserEnvironment['restore']>
type Paths = ReturnType<typeof proofPaths>
type Tests = Pick<Parameters<typeof buildRestoreEvidence>[0], 'runs'> & {
  source_generation: unknown
  dataset_lineage: unknown
  frontend_url: string
  started_at: string
  completed_at: string
}

const privateName = /^private-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u
const captured = new Set<string>()
const label = '恢复证明暂存'
const encode = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n')

function guarded<T>(stage: string, action: () => T): T {
  try {
    return action()
  } catch {
    const error = new Error('恢复证明' + stage + '失败，保留私有现场，禁止自动重放')
    error.stack = 'Error: ' + error.message
    throw error
  }
}

function requireMatch(ok: boolean) {
  if (!ok) throw new Error(label)
}

function locations(directory: string, restoreId: string) {
  requireMatch(isRestoreIdentifier(restoreId))
  const outputs = proofPaths(restoreId)
  const parent = path.dirname(outputs.proof)
  requireMatch(path.isAbsolute(directory) && privateName.test(path.basename(directory)))
  requireMatch(samePath(path.dirname(directory), parent))
  const identities = [parent, directory].map((name) => {
    checkApplicationPath(name, { directory: true, label })
    const stat = lstatSync(name, { bigint: true })
    requireMatch(stat.isDirectory() && stat.ino !== 0n)
    return [stat.dev, stat.ino]
  })
  const staged = {
    runtime: path.join(directory, 'pending-runtime.json'),
    tests: path.join(directory, 'pending-tests.json'),
    proof: path.join(directory, 'pending-proof.json'),
  }
  requireUnusedProofPaths(outputs)
  return { staged, outputs, identities }
}

function identity(stat: BigIntStats) {
  requireMatch(stat.isFile() && stat.nlink === 1n && stat.ino !== 0n)
  requireMatch(stat.size > 0n && stat.size <= 16_777_216n)
  return [stat.dev, stat.ino, stat.size, stat.birthtimeNs, stat.mtimeNs, stat.ctimeNs]
}

function original(file: string) {
  checkApplicationPath(file, { label })
  const before = identity(lstatSync(file, { bigint: true }))
  const fd = openSync(file, 'r')
  try {
    const verify = () => {
      requireMatch(isDeepStrictEqual(before, identity(fstatSync(fd, { bigint: true }))))
      requireMatch(isDeepStrictEqual(before, identity(lstatSync(file, { bigint: true }))))
    }
    verify()
    const bytes = readFileSync(fd)
    requireMatch(BigInt(bytes.length) === before[2])
    verify()
    return { identity: before, bytes }
  } finally {
    closeSync(fd)
  }
}

// 封存启动前的原绑定，避免用报告目录编号或暂存件自行声明的 ID 选择正式路径。
export function prepareRestoreCapture(directory: string, restore: Restore) {
  const original = guarded('启动预检', () => {
    const binding = evidenceFile(restore.bindings, '原绑定收据')
    const id = restoreProofBindings(binding.bytes).record.plan.id
    const paths = locations(directory, id)
    requireUnusedProofPaths(paths.staged)
    return { binding, id, paths }
  })
  return () =>
    guarded('接收', () => {
      requireMatch(isDeepStrictEqual(original.paths, locations(directory, original.id)))
      requireMatch(
        isDeepStrictEqual(original.binding, evidenceFile(restore.bindings, '原绑定收据')),
      )
      return captureRestoreProof(directory, original.id, restore)
    })
}

// reporter 只写本轮私有目录。部分写入留作失败证据，不回滚或覆盖同名文件。
export function stageRestoreProof(
  directory: string,
  restoreId: string,
  proof: Readonly<Record<string, unknown>>,
  runtimeBytes: Uint8Array,
  testsBytes: Uint8Array,
): void {
  guarded('暂存', () => {
    const before = locations(directory, restoreId)
    requireUnusedProofPaths(before.staged)
    requireMatch(proof.restore_id === restoreId)
    requireMatch(proof.runtime_receipt_sha256 === sha256(runtimeBytes))
    requireMatch(proof.tests_receipt_sha256 === sha256(testsBytes))
    const write = (file: string, bytes: Uint8Array) => {
      requireMatch(bytes.byteLength > 0 && bytes.byteLength <= 16_777_216)
      writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 })
      requireMatch(original(file).bytes.equals(bytes))
    }
    write(before.staged.runtime, runtimeBytes)
    write(before.staged.tests, testsBytes)
    write(before.staged.proof, encode(proof))
    requireMatch(isDeepStrictEqual(before, locations(directory, restoreId)))
  })
}

// 只读取父进程原配置指定的外部文件，不按暂存件提供的路径打开文件。
function rebuild(restore: Restore, outputs: Paths, testsBytes: Buffer) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(testsBytes)
  const tests = parseJson(text) as unknown as Tests
  const runtime = evidenceFile(restore.runtimeReceipt, '原运行收据')
  const bindings = evidenceFile(restore.bindings, '原绑定收据')
  const target = evidenceFile(restore.targetPlan, '原目标计划')
  const evidence = buildRestoreEvidence({
    bindingsBytes: bindings.bytes,
    runtimeBytes: runtime.bytes,
    targetPlanBytes: target.bytes,
    verifiedRuntimeDigest: sha256(runtime.bytes),
    frontendEndpoint: tests.frontend_url,
    runtimeEvidencePath: outputs.runtime,
    targetPlanPath: target.path,
    sourceGeneration: registeredDocumentDescriptor(tests.source_generation, '来源 STOP 代次'),
    datasetLineage: registeredDocumentDescriptor(tests.dataset_lineage, '数据血缘'),
    runnerRoot: evidenceDirectory(process.cwd(), '恢复测试 runner'),
    runnerSha: restore.runnerSha,
    coordinatorRoot: evidenceDirectory(restore.coordinatorDir, '协调器'),
    coordinatorSha: restore.coordinatorSha,
    verifierRoot: evidenceDirectory(restore.verifierDir, '核验器'),
    verifierSha: restore.verifierSha,
    started: instant(tests.started_at, label),
    completed: instant(tests.completed_at, label),
    runs: tests.runs,
    status: 'passed',
  })
  return { evidence, runtime }
}

function inspect(directory: string, restoreId: string, restore: Restore) {
  const paths = locations(directory, restoreId)
  const proof = original(paths.staged.proof)
  const runtime = original(paths.staged.runtime)
  const tests = original(paths.staged.tests)
  const rebuilt = rebuild(restore, paths.outputs, tests.bytes)
  requireMatch(rebuilt.evidence.proof.restore_id === restoreId)
  requireMatch(runtime.bytes.equals(rebuilt.runtime.bytes))
  requireMatch(tests.bytes.equals(rebuilt.evidence.testsBytes))
  requireMatch(proof.bytes.equals(encode(rebuilt.evidence.proof)))
  requireMatch(isDeepStrictEqual(paths, locations(directory, restoreId)))
  return { paths, proof, runtime, tests, value: rebuilt.evidence.proof }
}

/** 进程正常退出后捕获。只有父控制器的所有终检通过，才调用返回的一次性发布函数。 */
export function captureRestoreProof(
  directory: string,
  restoreId: string,
  restore: Restore,
): () => void {
  const first = guarded('接收', () => {
    const key = path.basename(directory)
    requireMatch(!captured.has(key))
    captured.add(key)
    return inspect(directory, restoreId, restore)
  })
  let used = false
  return () => {
    guarded('终检与发布', () => {
      requireMatch(!used)
      used = true
      const current = inspect(directory, restoreId, restore)
      requireMatch(isDeepStrictEqual(first, current))
      publishProof(current.paths.outputs, current.value, current.runtime.bytes, current.tests.bytes)
    })
  }
}
