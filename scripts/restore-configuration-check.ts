// 恢复浏览器专用的本地预检。只比对登记的文件，不启动工具、接管控制器或签发证明。
import { createHash } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'
import { checkApplicationPath } from './application-config-paths.ts'
import { exactObject, hex, localSourceFile, sha256 } from './build-source-inventory.ts'
import {
  loadRealBrowserInput,
  validateRealBrowserEnvironment,
  type WorkerTool,
} from './real-browser-environment.ts'
import { parseJson } from './resource-render/json.ts'
import { samePath } from './restore-dataset-record.ts'
import { registeredDocumentDescriptor, restoreProofBindings } from './restore-proof-bindings.ts'
import { inspectRestoreRuntimeReceipt, restoreRuntimeBinding } from './restore-runtime-receipt.ts'
import { evidenceFile } from './restore-verification.ts'

const label = '恢复配置'
const stages = {
  arguments: '参数检查失败，仅接受零参数',
  control: '控制检查失败，已有控制文件或无法确认空闲',
  configuration: '配置检查失败，需完整的私有 core preview 及恢复和站点绑定',
  tool: '工具检查失败，来源、程序或登记摘要缺失或不符',
  runtime: '运行检查失败，数据、目标、站点或运行收据绑定不一致',
  lineage: '血缘检查失败，备份、来源停止或租户清单不一致',
  tenants: '租户检查失败，需逐项匹配全部 11 个租户的非空密码配置',
  final: '终检失败，输入文件或配置已改变',
}

function requireMatch(ok: unknown): asserts ok {
  if (!ok) throw new Error(label)
}

function object(value: unknown): Record<string, unknown> {
  requireMatch(value && typeof value === 'object' && !Array.isArray(value))
  return value as Record<string, unknown>
}

function local(file: unknown): asserts file is string {
  requireMatch(
    typeof file === 'string' &&
      path.isAbsolute(file) &&
      !/^[\\/]{2}|[\r\n\0]/u.test(file) &&
      !file.split(/[\\/]/u).includes('..') &&
      (process.platform !== 'win32' || /^[a-z]:[\\/][^:]+$/iu.test(file)),
  )
}

function inside(parent: string, file: string) {
  local(file)
  const child = path.relative(parent, file)
  requireMatch(child && !path.isAbsolute(child) && child.split(path.sep)[0] !== '..')
}

function idle(root: string) {
  const control = path.join(root, '.local-tests', 'browser-control.json')
  requireMatch(lstatSync(control, { throwIfNoEntry: false }) === undefined)
}

function inputs(raw: ReturnType<typeof loadRealBrowserInput>) {
  requireMatch(raw.fixture === undefined || raw.fixture === 'core')
  requireMatch(raw.serverMode === undefined || raw.serverMode === 'preview')
  const checked = validateRealBrowserEnvironment({ ...raw, fixture: 'core', serverMode: 'preview' })
  const { restore, baseURL } = checked
  requireMatch(restore && baseURL)
  local(restore.coordinatorDir)
  local(restore.verifierDir)
  const directory = path.join(restore.coordinatorDir, '.local-tests')
  inside(directory, checked.runtimeDir)
  checkApplicationPath(checked.runtimeDir, { directory: true, label })
  return { raw, checked, restore, baseURL, directory }
}

function document(bytes: Buffer) {
  return object(parseJson(new TextDecoder('utf8', { fatal: true }).decode(bytes)))
}

function boundFile(value: unknown, parent: string) {
  const expected = registeredDocumentDescriptor(value, label)
  inside(parent, expected.path)
  checkApplicationPath(expected.path, { label })
  const { bytes } = evidenceFile(expected.path, label)
  requireMatch(bytes.length === expected.bytes && sha256(bytes) === expected.sha256)
  return document(bytes)
}

// 工具文件来自私有配置。预检只读原件，不执行配置指定的程序。
// 正式入口仍由 bindWorkerTool 核验完整来源集合、编译根及本代原生令牌。
export function verifyDigest(file: string, expected: unknown, program = false) {
  local(file)
  requireMatch(hex(expected, 64))
  checkApplicationPath(file, { label })
  const handle = openSync(file, 'r')
  try {
    const before = fstatSync(handle, { bigint: true })
    requireMatch(before.isFile() && (!program || before.size > 0n))
    const hash = createHash('sha256')
    const block = Buffer.allocUnsafe(64 * 1024)
    let size = 0
    for (;;) {
      const count = readSync(handle, block)
      if (!count) break
      size += count
      hash.update(block.subarray(0, count))
    }
    const after = lstatSync(file, { bigint: true })
    requireMatch(
      hash.digest('hex') === expected &&
        BigInt(size) === before.size &&
        before.dev === after.dev &&
        before.ino === after.ino &&
        before.mtimeNs === after.mtimeNs &&
        before.ctimeNs === after.ctimeNs,
    )
    return after
  } finally {
    closeSync(handle)
  }
}

function verifyTool(tool: WorkerTool) {
  local(tool.root)
  const receipt = boundFile(tool.binding, tool.root)
  exactObject(receipt, ['format_version', 'kind', 'executable', 'sources'], label)
  requireMatch(receipt.kind === 'frontend-origin-tool' && receipt.format_version === 1)
  const executable = receipt.executable
  exactObject(executable, ['path', 'sha256'], label)
  local(executable.path)
  verifyDigest(executable.path, executable.sha256, true)
  const sources = receipt.sources
  requireMatch(Array.isArray(sources) && sources.length > 0)
  let previous = ''
  let policy = false
  for (const source of sources) {
    exactObject(source, ['path', 'sha256'], label)
    requireMatch(typeof source.path === 'string' && !/[:\0\r\n]/u.test(source.path))
    requireMatch(Buffer.compare(Buffer.from(previous), Buffer.from(source.path)) < 0)
    verifyDigest(localSourceFile(tool.root, source.path, label), source.sha256)
    if (source.path === 'xtask/source-inventory.json') policy = true
    previous = source.path
  }
  requireMatch(policy)
  return receipt
}

function runtime(input: ReturnType<typeof inputs>) {
  const { checked, restore, baseURL, directory } = input
  const read = (file: string) => {
    inside(directory, file)
    checkApplicationPath(file, { label })
    return evidenceFile(file, label).bytes
  }
  const bindingsBytes = read(restore.bindings)
  const targetPlanBytes = read(restore.targetPlan)
  const bytes = read(restore.runtimeReceipt)
  document(bindingsBytes)
  document(bytes)
  const { record, manifest } = restoreProofBindings(bindingsBytes)
  const expected = restoreRuntimeBinding({
    record,
    manifest,
    targetPlanBytes,
    frontendEndpoint: baseURL,
  })
  const { receipt } = inspectRestoreRuntimeReceipt({ bytes, bindingsBytes, expected })
  const paths = object(receipt.paths)
  requireMatch(
    checked.scopeId === record.plan.scope_id &&
      typeof paths.bindings === 'string' &&
      samePath(paths.bindings, restore.bindings) &&
      typeof paths.runtime_dir === 'string' &&
      !samePath(paths.runtime_dir, checked.runtimeDir),
  )
  return { manifest, backup: document(targetPlanBytes).backup_receipt }
}

export function configurationLineage(source: ReturnType<typeof runtime>, directory: string) {
  const read = (descriptor: unknown) => boundFile(descriptor, directory)
  const backup = read(source.backup)
  const result = object(backup.result)
  requireMatch(
    backup.command === 'backup' &&
      backup.status === 'completed' &&
      result.format_version === 2 &&
      result.kind === 'restore-reference-backup' &&
      isDeepStrictEqual(read(result.manifest), source.manifest) &&
      isDeepStrictEqual(object(result.source_export).source_generation, result.source_generation),
  )
  const stop = read(result.source_generation)
  const data = read(stop.dataset_lineage)
  const direct = stop.kind === 'restore-candidate-direct-source-stop'
  requireMatch(
    stop.status ===
      (direct ? 'candidate_direct_source_stopped' : 'seed_source_generation_published') &&
      data.format_version === 1 &&
      data.restore_qualified === false &&
      data.kind ===
        (direct
          ? 'restore-candidate-direct-dataset-lineage'
          : 'restore-source-derived-dataset-lineage') &&
      data.status === (direct ? 'candidate_direct_dataset_verified' : 'derived_dataset_verified') &&
      object(data.scale).tenants === 11,
  )
  const original = read(stop.source_runtime)
  requireMatch(
    original.status === 'source_runtime_verified' &&
      isDeepStrictEqual(original.dataset_lineage, stop.dataset_lineage),
  )
  if (direct)
    requireMatch(
      stop.format_version === 1 &&
        stop.restore_qualified === false &&
        stop.remote_writes === 0 &&
        original.format_version === 4 &&
        original.kind === 'restore-candidate-direct-source-runtime',
    )
  requireMatch(Array.isArray(data.tenants) && data.tenants.length === 11)
  const ids = data.tenants.map((tenant: unknown) => object(tenant).tenant_id)
  requireMatch(
    ids.every((id): id is string => typeof id === 'string' && id.trim() === id && id.length > 0),
  )
  requireMatch(new Set(ids).size === 11)
  return { ids, data, stop, original, direct }
}

// 预检读取已发布文件，首次生成在内存中核对待发布数据，两者共用相同的绑定约束。
export function checkRestoreConfiguration(
  root: string,
  load: () => ReturnType<typeof loadRealBrowserInput>,
  report: (stage: keyof typeof stages) => void,
) {
  local(root)
  report('control')
  idle(root)
  report('configuration')
  const input = inputs(load())
  report('tenants')
  const passwords = object(input.raw.restorePasswords)
  requireMatch(Object.keys(passwords).length === 11)
  report('runtime')
  const source = runtime(input)
  report('lineage')
  const { ids } = configurationLineage(source, input.directory)
  report('tenants')
  requireMatch(ids.includes(input.checked.tenantId))
  requireMatch(ids.every((id) => Object.hasOwn(passwords, id)))
  report('tool')
  const registered = verifyTool(input.checked.workerTool)
  report('final')
  const tool = input.checked.workerTool
  requireMatch(isDeepStrictEqual(boundFile(tool.binding, tool.root), registered))
  report('control')
  idle(root)
  report('final')
  requireMatch(isDeepStrictEqual(input, inputs(load())))
  report('control')
  idle(root)
  return ids.length
}

function main() {
  let stage: keyof typeof stages = 'arguments'
  try {
    requireMatch(process.argv.length === 2)
    const root = process.cwd()
    const tenants = checkRestoreConfiguration(
      root,
      () => loadRealBrowserInput(root),
      (value) => {
        stage = value
      },
    )
    console.log(JSON.stringify({ tenants }))
  } catch {
    console.error(stages[stage])
    process.exitCode = 1
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main()
