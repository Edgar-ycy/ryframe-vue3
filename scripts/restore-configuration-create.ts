// 供恢复主控首次生成私有 core preview 配置。命令不接收密码，不调用业务或浏览器。
import { lstatSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { checkApplicationPath } from './application-config-paths.ts'
import { parseApplicationToml } from './application-config-toml.ts'
import { loginBinding, validateLedger } from './browser-login-budget-model.ts'
import { exactObject, sha256 } from './build-source-inventory.ts'
import {
  checkRestoreConfiguration,
  configurationLineage,
  verifyDigest,
} from './restore-configuration-check.ts'
import {
  absolute,
  contains,
  directory,
  fields,
  parse,
  privateOwner,
  publishPrivate,
  requireInput,
  RestoreInputs,
  unused,
} from './restore-configuration-files.ts'
import { restoreIdentities } from './restore-configuration-identity.ts'
import { registeredDocumentDescriptor, restoreProofBindings } from './restore-proof-bindings.ts'
import { inspectRestoreRuntimeReceipt, restoreRuntimeBinding } from './restore-runtime-receipt.ts'
import { verifiedCheckout } from './restore-verification.ts'

const phases = {
  arguments: '仅接受 --input <登记文件> --tool <已验程序> --write',
  destination: '需要空闲的受保护 runner 目录和未使用的输出',
  evidence: '输入、运行收据或计划登记不一致',
  identity: '租户、激活凭据或审计绑定不一致',
  tool: '工具或精确源码登记不一致',
  rates: '目标 API 的原配置与限流字段不一致',
  check: '恢复配置预检失败',
  publish: '输入发生变化或发布未确认，保留现场核对',
}

function text(value: unknown): string {
  requireInput(typeof value === 'string' && value.trim() === value && value !== '')
  return value
}

function declared(bytes: Buffer) {
  const config = parse(bytes)
  exactObject(
    config,
    [
      'format_version',
      'kind',
      'runnerRoot',
      'runnerSha',
      'coordinatorDir',
      'coordinatorSha',
      'verifierDir',
      'verifierSha',
      'toolBinding',
      'bindings',
      'runtimeReceipt',
      'targetPlan',
      'activationAudit',
      'runtimeDir',
      'loginBudgetState',
    ],
    '恢复配置登记',
  )
  requireInput(config.format_version === 1 && config.kind === 'restore-browser-configuration')
  return config
}

function rateLimits(
  files: RestoreInputs,
  request: Record<string, unknown>,
  store: string,
  backend: string,
) {
  const api = fields(fields(fields(request.environment).configurations).api)
  const folder = directory(api.directory)
  requireInput(contains(store, folder) || contains(path.join(backend, '.local-tests'), folder))
  const registered = fields(api.files)
  const limits: Record<string, unknown> = {}
  const rules: Record<string, unknown> = {}
  if (Object.keys(registered).join(',') !== 'app.toml') {
    throw new Error('API 配置必须只绑定 config/app.toml')
  }
  for (const name of ['app.toml']) {
    const file = fields(registered[name])
    exactObject(file, ['bytes', 'sha256'], 'API 配置')
    const bytes = files.bytes({ ...file, path: path.join(folder, name) }, folder)
    const table = parseApplicationToml(
      new TextDecoder('utf-8', { fatal: true }).decode(bytes),
      'API 配置',
    )
    if (table.rate_limit === undefined) continue
    const current = fields(table.rate_limit)
    Object.assign(limits, current)
    if (current.api_limits !== undefined) Object.assign(rules, fields(current.api_limits))
  }
  requireInput(limits.enabled !== false)
  // 与 xtask/src/rate_limit/config.rs 的默认值及秒单位一致。
  return {
    requestCapacity: limits.capacity ?? 100,
    requestWindowSeconds: limits.window_secs ?? 60,
    loginCapacity: rules['POST /api/v1/auth/login'] ?? 5,
    loginWindowSeconds: limits.api_window_secs ?? 60,
  }
}

function derive(files: RestoreInputs, config: ReturnType<typeof declared>, tool: string) {
  const store = path.join(directory(config.coordinatorDir), '.local-tests')
  const bindings = registeredDocumentDescriptor(config.bindings, '数据绑定')
  const target = registeredDocumentDescriptor(config.targetPlan, '目标')
  const receipt = registeredDocumentDescriptor(config.runtimeReceipt, '运行')
  const bindingsBytes = files.bytes(bindings, store)
  const targetPlanBytes = files.bytes(target, store)
  const bytes = files.bytes(receipt, store)
  parse(bindingsBytes)
  const { manifest, record } = restoreProofBindings(bindingsBytes)
  const plan = parse(targetPlanBytes)
  requireInput(plan.format_version === 2 && plan.target_side === 'candidate')
  const baseURL = text(fields(parse(bytes).endpoints).frontend)
  const expected = restoreRuntimeBinding({
    manifest,
    record,
    targetPlanBytes,
    frontendEndpoint: baseURL,
  })
  const { receipt: runtime } = inspectRestoreRuntimeReceipt({ bytes, bindingsBytes, expected })
  const paths = fields(runtime.paths)
  const launch = text(paths.launch)
  requireInput(
    paths.bindings === bindings.path &&
      contains(store, launch) &&
      launch === path.join(text(paths.runtime_dir), 'runtime-launch.json'),
  )
  const launchBytes = files.read(launch)
  requireInput(sha256(launchBytes) === fields(runtime.digests).launch)
  const request = fields(parse(launchBytes).request)
  requireInput(
    request.format_version === 2 &&
      request.kind === 'restore-runtime-launch-request' &&
      request.runtime_directory === paths.runtime_dir &&
      isDeepStrictEqual(request.authority, expected.authority) &&
      fields(request.paths).bindings === bindings.path &&
      fields(request.digests).bindings === bindings.sha256,
  )
  const tools = fields(request.tools)
  const server = registeredDocumentDescriptor(tools.frontend_server, '站点工具')
  requireInput(
    server.path === tool &&
      lstatSync(tool).size === server.bytes &&
      tools.coordinator_root === config.coordinatorDir &&
      tools.coordinator_head === config.coordinatorSha,
  )
  const verifier = directory(config.verifierDir)
  const binding = registeredDocumentDescriptor(config.toolBinding, '工具')
  const origin = files.json(
    binding,
    verifier,
    path.join(verifier, '.local-tests', 'frontend-origin-tool.json'),
  )
  requireInput(
    fields(origin.executable).path === tool && fields(origin.executable).sha256 === server.sha256,
  )
  const runtimeDir = directory(config.runtimeDir)
  absolute(config.loginBudgetState)
  requireInput(
    contains(store, runtimeDir) &&
      contains(store, config.loginBudgetState) &&
      ![target.path, receipt.path, bindings.path, launch].includes(config.loginBudgetState),
  )
  const source = configurationLineage({ manifest, backup: plan.backup_receipt }, store)
  return {
    toolDigest: server.sha256,
    store,
    source,
    request,
    baseURL,
    scopeId: record.plan.scope_id,
    backendDir: directory(paths.backend_execution_root),
    runtimeDir,
    loginBudgetState: config.loginBudgetState,
    workerTool: { root: verifier, binding },
    restore: {
      bindings: bindings.path,
      runtimeReceipt: receipt.path,
      targetPlan: target.path,
      coordinatorDir: text(config.coordinatorDir),
      coordinatorSha: text(config.coordinatorSha),
      verifierDir: verifier,
      verifierSha: text(config.verifierSha),
      runnerSha: text(config.runnerSha),
    },
  }
}

const checks = { owner: privateOwner, checkout: verifiedCheckout }

export function createRestoreConfiguration(root: string, args: readonly string[], verify = checks) {
  let stage: keyof typeof phases = 'arguments'
  try {
    const [inputFlag, input, toolFlag, tool, write] = args
    requireInput(
      args.length === 5 && inputFlag === '--input' && toolFlag === '--tool' && write === '--write',
    )
    absolute(tool)
    absolute(input)
    checkApplicationPath(tool, { label: '主控工具' })
    const parent = directory(path.join(root, '.local-tests'))
    requireInput(path.dirname(input) === parent && path.extname(input) === '.json')
    stage = 'destination'
    unused(parent)
    stage = 'evidence'
    const files = new RestoreInputs()
    const config = declared(files.read(input))
    requireInput(config.runnerRoot === root)
    const { request, store, source, toolDigest, ...binding } = derive(files, config, tool)
    stage = 'tool'
    const checkSource = () => {
      verify.checkout(root, binding.restore.runnerSha)
      verify.checkout(binding.restore.coordinatorDir, binding.restore.coordinatorSha)
      verify.checkout(binding.restore.verifierDir, binding.restore.verifierSha)
    }
    checkSource()
    const verified = verifyDigest(tool, toolDigest, true)
    const readOwner = () => {
      checkApplicationPath(tool, { label: '主控工具' })
      const current = lstatSync(tool, { bigint: true })
      requireInput(
        verified.ino > 0n &&
          current.ino === verified.ino &&
          current.dev === verified.dev &&
          current.mtimeNs === verified.mtimeNs &&
          current.ctimeNs === verified.ctimeNs &&
          current.size === verified.size,
      )
      return verify.owner(parent, tool)
    }
    stage = 'destination'
    const owner = readOwner()
    stage = 'rates'
    const limits = rateLimits(files, request, store, binding.backendDir)
    const budget = loginBinding({
      scope: text(binding.scopeId),
      capacity: Number(limits.loginCapacity),
      windowMs: Number(limits.loginWindowSeconds) * 1000,
    })
    const checkBudget = () => {
      const file = binding.loginBudgetState
      requireInput(!lstatSync(file + '.lock', { throwIfNoEntry: false }))
      if (!checkApplicationPath(file, { optional: true, label: '登录预算' })) return false
      const bytes = files.read(file)
      requireInput(bytes.length <= 256 * 1024)
      validateLedger(parse(bytes), budget, Date.now())
      return true
    }
    const ledger = checkBudget()
    stage = 'identity'
    const credentials = restoreIdentities(files, source, store, config.activationAudit)
    stage = 'check'
    const real_browser = {
      ...binding,
      ...limits,
      ...credentials,
      fixture: 'core',
      serverMode: 'preview',
    }
    const bytes = Buffer.from(JSON.stringify({ real_browser }) + '\n')
    const count = checkRestoreConfiguration(
      root,
      () => fields(parse(bytes).real_browser),
      () => {},
    )
    stage = 'publish'
    const unchanged = () => {
      requireInput(owner === readOwner() && ledger === checkBudget())
      checkSource()
      files.verify()
    }
    unchanged()
    publishPrivate(parent, bytes, unchanged)
    requireInput(owner === readOwner())
    return count
  } catch {
    throw new Error('恢复配置生成失败，' + phases[stage])
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const tenants = createRestoreConfiguration(process.cwd(), process.argv.slice(2))
    console.log(JSON.stringify({ tenants }))
  } catch (error) {
    console.error(error instanceof Error ? error.message : '恢复配置生成失败')
    process.exitCode = 1
  }
}
