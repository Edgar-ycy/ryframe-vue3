import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { datasetDigest, restoreDatasetAuthority } from '../../scripts/restore-dataset-record.ts'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { bindWorkerTool } from '../../scripts/worker-tool.ts'
import { requestWindowArtifact } from '../../scripts/restore-window.ts'

import {
  inspectExportArtifact,
  parseArtifactInspection,
  verifyDownloadedExportContent,
} from '../browser-real/artifact-support'

vi.mock('../../scripts/worker-tool.ts', () => ({ bindWorkerTool: vi.fn() }))
vi.mock('../../scripts/restore-window.ts', () => ({
  bindRestoreWorkerTool: (input: typeof binding.workerTool) => bindWorkerTool(input),
  requestWindowArtifact: vi.fn(),
}))

const toolRoot = path.resolve('测试 空间/工具来源 N')
const executable = path.join(toolRoot, 'verified-tool.exe')
const verifyUnchanged = vi.fn()
const binding = {
  backendDir: path.resolve('测试 空间/backend P'),
  runtimeDir: path.resolve('测试 空间/.local-tests/runtime P'),
  workerTool: {
    root: toolRoot,
    binding: {
      path: path.join(toolRoot, '.local-tests', 'frontend-origin-tool.json'),
      bytes: 2,
      sha256: 'a'.repeat(64),
    },
  },
}
const receiptPath = path.join(binding.runtimeDir, '物理对象.json')
beforeEach(() => {
  verifyUnchanged.mockReset()
  vi.mocked(bindWorkerTool).mockReturnValue({
    root: binding.workerTool.root,
    executable,
    verifyUnchanged,
  })
})

describe('导出物理对象验收结果', () => {
  it.each([
    ['snapshot', 'present'],
    ['verify-deleted', 'deleted'],
  ] as const)('%s 执行绑定 N 程序并保留 P 参数和完整前后核验', async (operation, state) => {
    const execute = vi.fn(async () => {
      expect(bindWorkerTool).toHaveBeenCalledWith(binding.workerTool)
      expect(verifyUnchanged).not.toHaveBeenCalled()
      return JSON.stringify({ job_id: '42', state })
    })
    await expect(
      inspectExportArtifact(operation, '42', receiptPath, {
        binding,
        environment: { PATH: 'fixed-path', APP_ENV: 'prod', APP_PASSWORD: 'must-not-pass' },
        execute,
      }),
    ).resolves.toBe(state)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledWith({
      executable,
      arguments: [
        'check',
        'recovery',
        'fixture',
        'artifact',
        operation,
        '--runtime-dir',
        binding.runtimeDir,
        '--job-id',
        '42',
        '--receipt',
        receiptPath,
      ],
      options: {
        cwd: binding.backendDir,
        encoding: 'utf8',
        env: { PATH: 'fixed-path', APP_ENV: 'test' },
        maxBuffer: 64 * 1024,
        timeout: 45_000,
        windowsHide: true,
      },
    })
    expect(verifyUnchanged).toHaveBeenCalledTimes(1)
  })

  it('工具绑定缺失或漂移拒绝时不执行物理对象维护', async () => {
    const failure = new Error('Worker 正式工具绑定无效或漂移')
    vi.mocked(bindWorkerTool).mockImplementationOnce(() => {
      throw failure
    })
    const execute = vi.fn()
    await expect(
      inspectExportArtifact('snapshot', '42', receiptPath, { binding, execute }),
    ).rejects.toThrow('对象验收工具绑定失败，未执行命令')
    expect(execute).not.toHaveBeenCalled()
  })

  it.each(['snapshot', 'verify-deleted'] as const)(
    '%s 执行失败仍核验来源且不重放',
    async (operation) => {
      const failure = Object.assign(new Error('PRIVATE Cookie: session'), {
        killed: true,
        signal: 'PRIVATE',
        stdout: 'PRIVATE',
        stderr: 'PRIVATE',
      })
      const execute = vi.fn().mockRejectedValue(failure)
      const error: unknown = await inspectExportArtifact(operation, '42', receiptPath, {
        binding,
        execute,
      }).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(Error)
      if (!(error instanceof Error)) throw error
      expect(error.message).toContain(operation === 'snapshot' ? '对象快照' : '对象删除核验')
      expect(error.message).toMatch(/禁止自动重放.*超时或被终止/u)
      expect(error.message).not.toContain('PRIVATE')
      expect(error.cause).toBeUndefined()
      expect(error.stack).toBe(`Error: ${error.message}`)
      expect(Object.keys(error)).toEqual([])
      expect(verifyUnchanged).toHaveBeenCalledTimes(1)
      expect(execute).toHaveBeenCalledTimes(1)
    },
  )

  it('执行成功后来源漂移拒绝且不重放 snapshot', async () => {
    const drift = new Error('来源已漂移')
    verifyUnchanged.mockImplementationOnce(() => {
      throw drift
    })
    const execute = vi.fn().mockResolvedValue(JSON.stringify({ job_id: '42', state: 'present' }))
    await expect(
      inspectExportArtifact('snapshot', '42', receiptPath, { binding, execute }),
    ).rejects.toThrow(/工具来源核验失败.*禁止自动重放/u)
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('执行与来源核验双失败保留两个原因', async () => {
    const primary = Object.assign(new Error('PRIVATE password'), {
      code: 2,
      stdout: 'PRIVATE',
      stderr: 'PRIVATE',
    })
    const drift = new Error('PRIVATE path', { cause: 'PRIVATE token' })
    verifyUnchanged.mockImplementationOnce(() => {
      throw drift
    })
    const execute = vi.fn().mockRejectedValue(primary)
    const failure: unknown = await inspectExportArtifact('snapshot', '42', receiptPath, {
      binding,
      execute,
    }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(AggregateError)
    if (!(failure instanceof AggregateError)) throw failure
    expect(failure.errors).toHaveLength(2)
    expect(failure.message).toMatch(/快照未确认.*退出码 2.*来源核验失败/u)
    expect(failure.cause).toBe(failure.errors[1])
    for (const error of [failure, ...failure.errors]) {
      expect(error).toBeInstanceOf(Error)
      if (!(error instanceof Error)) throw error
      expect(error.message).not.toContain('PRIVATE')
      expect(error.stack).toBe(`${error.name}: ${error.message}`)
      expect(Object.keys(error)).toEqual([])
      if (error !== failure) expect(error.cause).toBeUndefined()
    }
    expect(verifyUnchanged).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('非法收据失败后仍核验来源', async () => {
    const execute = vi.fn().mockResolvedValue(JSON.stringify({ job_id: '43', state: 'present' }))
    await expect(
      inspectExportArtifact('snapshot', '42', receiptPath, { binding, execute }),
    ).rejects.toThrow('对象清理验收返回了无效结果')
    expect(verifyUnchanged).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['snapshot', 'present'],
    ['verify-deleted', 'pending'],
    ['verify-deleted', 'deleted'],
  ] as const)('接受 %s 操作的 %s 状态', (operation, state) => {
    const stdout = `Compiling xtask\n${JSON.stringify({ job_id: '42', state })}\n✓ 0.1s\n`
    expect(parseArtifactInspection(stdout, operation, '42')).toBe(state)
  })

  it.each([
    ['非 JSON', '{'],
    ['数组', JSON.stringify([{ job_id: '42', state: 'present' }])],
    ['额外字段', JSON.stringify({ job_id: '42', state: 'present', ignored: true })],
    ['错误任务', JSON.stringify({ job_id: '43', state: 'present' })],
  ])('拒绝%s结果', (_label, stdout) => {
    expect(() => parseArtifactInspection(stdout, 'snapshot', '42')).toThrow()
  })

  it.each([
    ['snapshot', 'pending'],
    ['snapshot', 'deleted'],
    ['verify-deleted', 'present'],
    ['verify-deleted', 'unknown'],
  ] as const)('拒绝 %s 操作的 %s 状态', (operation, state) => {
    const stdout = JSON.stringify({ job_id: '42', state })
    expect(() => parseArtifactInspection(stdout, operation, '42')).toThrow(
      '对象清理验收返回了与操作不一致的状态',
    )
  })
})

function restoreInputs(coordinatorDir: string) {
  const runtimeDir = path.join(coordinatorDir, '.local-tests', '导出收据')
  const descriptor = (text: string) => ({
    path: path.join(coordinatorDir, '.local-tests', text),
    bytes: Buffer.byteLength(text),
    sha256: datasetDigest(text),
  })
  const runtime = descriptor('runtime.json')
  const target = descriptor('target.json')
  const restore = {
    coordinatorDir,
    coordinatorSha: '1'.repeat(40),
    verifierDir: toolRoot,
    verifierSha: '2'.repeat(40),
    runnerSha: '3'.repeat(40),
    runtimeReceipt: runtime.path,
    targetPlan: target.path,
    bindings: descriptor('bindings.json').path,
  }
  const authority = restoreDatasetAuthority({
    format_version: 1,
    kind: 'restore-dataset-authority',
    runtime,
    target_plan: target,
    source_generation: descriptor('generation.json'),
    dataset_lineage: descriptor('lineage.json'),
    execution_backend: binding.backendDir,
    target: {
      scope_id: 'export-test',
      api_url: 'http://127.0.0.1:8080',
      frontend_url: 'http://127.0.0.1:5173',
    },
  })
  return { authority, binding: { ...binding, runtimeDir, restore } }
}

it('恢复对象命令使用协调根和冻结的两份原件，拒绝错配、越界及调用期间漂移', async () => {
  const root = mkdtempSync(path.join(realpathSync(tmpdir()), 'restore-artifact-'))
  try {
    const inputs = restoreInputs(root)
    const { runtimeDir, restore } = inputs.binding
    const receipt = path.join(runtimeDir, 'export-artifact-42.json')
    mkdirSync(runtimeDir, { recursive: true })
    writeFileSync(restore.runtimeReceipt, 'runtime.json')
    writeFileSync(restore.targetPlan, 'target.json')
    const execute = vi.fn()
    for (const operation of ['snapshot', 'verify-deleted'] as const) {
      const state = operation === 'snapshot' ? 'present' : 'deleted'
      execute.mockResolvedValueOnce(JSON.stringify({ job_id: '42', state }))
      await expect(
        inspectExportArtifact(operation, '42', receipt, { ...inputs, execute }),
      ).resolves.toBe(state)
      expect(execute).toHaveBeenLastCalledWith({
        executable,
        options: expect.objectContaining({ cwd: root }),
        arguments: [
          'check',
          'recovery',
          'fixture',
          'artifact',
          operation,
          '--runtime-dir',
          runtimeDir,
          '--job-id',
          '42',
          '--receipt',
          receipt,
          '--restore-runtime',
          restore.runtimeReceipt,
          '--target-plan',
          restore.targetPlan,
        ],
      })
    }
    const { authority } = inputs
    const attempt = (options: Parameters<typeof inspectExportArtifact>[3], file = receipt) =>
      inspectExportArtifact('snapshot', '42', file, { ...options, execute })
    await expect(attempt({ binding: inputs.binding })).rejects.toThrow('缺少')
    await expect(attempt({ binding, authority })).rejects.toThrow('缺少')
    await expect(attempt(inputs, receiptPath)).rejects.toThrow('独立目录')
    if (process.platform === 'win32') {
      for (const name of ['receipt.json', 'export-artifact-43.json', 'export-artifact-042.json'])
        await expect(attempt(inputs, path.join(runtimeDir, name))).rejects.toThrow('文件名')
    }
    for (const change of [
      { runtime: { ...authority.runtime, bytes: 1 } },
      { runtime: { ...authority.runtime, path: restore.targetPlan } },
      { target_plan: { ...authority.target_plan, sha256: '0'.repeat(64) } },
    ]) {
      await expect(attempt({ ...inputs, authority: { ...authority, ...change } })).rejects.toThrow(
        '不一致',
      )
    }
    expect(execute).toHaveBeenCalledTimes(2)
    execute.mockImplementationOnce(async () => {
      writeFileSync(restore.targetPlan, 'target.JSON')
      return '{"job_id":"42","state":"present"}'
    })
    await expect(attempt(inputs)).rejects.toThrow('不一致')
    expect(execute).toHaveBeenCalledTimes(3)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it.runIf(process.platform === 'win32')('恢复对象仅走本轮窗口，拒绝时不重发仍终检', async () => {
  const root = mkdtempSync(path.join(realpathSync(tmpdir()), 'window-artifact-'))
  try {
    const inputs = restoreInputs(root)
    const { runtimeDir, restore } = inputs.binding
    const receipt = path.join(runtimeDir, 'export-artifact-42.json')
    mkdirSync(runtimeDir, { recursive: true })
    writeFileSync(restore.runtimeReceipt, 'runtime.json')
    writeFileSync(restore.targetPlan, 'target.json')
    const request = vi.mocked(requestWindowArtifact).mockReset()
    for (const action of ['snapshot', 'verify-deleted'] as const) {
      const state = action === 'snapshot' ? 'present' : 'deleted'
      request.mockResolvedValueOnce(JSON.stringify({ job_id: '42', state }))
      await expect(inspectExportArtifact(action, '42', receipt, inputs)).resolves.toBe(state)
      expect(request).toHaveBeenLastCalledWith(
        expect.objectContaining({ verifyUnchanged }),
        {
          action,
          job: '42',
          directory: runtimeDir,
          receipt,
        },
        expect.any(Number),
      )
    }
    request.mockImplementationOnce(() => {
      throw new Error('PRIVATE')
    })
    await expect(inspectExportArtifact('snapshot', '42', receipt, inputs)).rejects.toThrow(
      '导出对象快照未确认',
    )
    expect(request).toHaveBeenCalledTimes(3)
    expect(verifyUnchanged).toHaveBeenCalledTimes(3)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it.runIf(process.platform !== 'win32')('非 Windows 恢复命令保留同目录自选收据路径', async () => {
  const root = mkdtempSync(path.join(realpathSync(tmpdir()), 'restore-cli-'))
  try {
    const inputs = restoreInputs(root)
    const { runtimeDir, restore } = inputs.binding
    const receipt = path.join(runtimeDir, 'existing-name.json')
    mkdirSync(runtimeDir, { recursive: true })
    writeFileSync(restore.runtimeReceipt, 'runtime.json')
    writeFileSync(restore.targetPlan, 'target.json')
    const execute = vi.fn().mockResolvedValue('{"job_id":"42","state":"present"}')
    await expect(
      inspectExportArtifact('snapshot', '42', receipt, { ...inputs, execute }),
    ).resolves.toBe('present')
    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute.mock.calls[0][0].arguments).toContain(receipt)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it.runIf(process.platform === 'win32')(
  '单次含准备与终检，删除轮询不重置时限，达到截止不交付结果',
  async () => {
    const root = mkdtempSync(path.join(realpathSync(tmpdir()), 'window-deadline-'))
    let now = 100
    let active = true
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    try {
      const inputs = restoreInputs(root)
      const { runtimeDir, restore } = inputs.binding
      const receipt = path.join(runtimeDir, 'export-artifact-42.json')
      mkdirSync(runtimeDir, { recursive: true })
      writeFileSync(restore.runtimeReceipt, 'runtime.json')
      writeFileSync(restore.targetPlan, 'target.json')
      const request = vi.mocked(requestWindowArtifact).mockReset()
      const accept = vi.fn()
      const inspect = (pollDeadline?: number) =>
        inspectExportArtifact(
          pollDeadline === undefined ? 'snapshot' : 'verify-deleted',
          '42',
          receipt,
          {
            ...inputs,
            pollDeadline,
            active: () => active,
          },
        ).then((state) => {
          if (state !== 'pending') accept(state)
        })

      vi.mocked(bindWorkerTool).mockClear()
      await expect(inspect(now)).rejects.toThrow('超时')
      expect(bindWorkerTool).not.toHaveBeenCalled()
      const tool = { root: toolRoot, executable, verifyUnchanged }
      vi.mocked(bindWorkerTool).mockImplementationOnce(() => {
        now += 45_000
        return tool
      })
      await expect(inspect()).rejects.toThrow('超时')
      vi.mocked(bindWorkerTool).mockImplementationOnce(() => {
        setTimeout(() => {
          active = false
        }, 0)
        return tool
      })
      await expect(inspect()).rejects.toThrow('超时')
      active = true
      expect(request).not.toHaveBeenCalled()

      const until = now + 45_000
      request.mockResolvedValueOnce('{"job_id":"42","state":"pending"}')
      await inspect(until)
      now = until - 2
      request.mockResolvedValueOnce('{"job_id":"42","state":"deleted"}')
      verifyUnchanged.mockImplementationOnce(() => {
        now = until
      })
      await expect(inspect(until)).rejects.toThrow('超时')
      expect(request.mock.calls.map((call) => call[2])).toEqual([until, until])
      await expect(inspect(until)).rejects.toThrow('超时')
      expect(request).toHaveBeenCalledTimes(2)

      for (const elapsed of [45_000, 45_001, 44_999]) {
        request.mockImplementationOnce(async () => {
          now += elapsed
          return '{"job_id":"42","state":"present"}'
        })
        if (elapsed < 45_000) await inspect()
        else await expect(inspect()).rejects.toThrow('超时')
      }
      request.mockResolvedValueOnce('{"job_id":"42","state":"present"}')
      verifyUnchanged.mockImplementationOnce(() => {
        setTimeout(() => {
          active = false
        }, 0)
      })
      await expect(inspect()).rejects.toThrow('超时')
      expect(accept.mock.calls).toEqual([['present']])
      expect(request).toHaveBeenCalledTimes(6)
    } finally {
      clock.mockRestore()
      rmSync(root, { recursive: true, force: true })
    }
  },
)

it('岗位导出在登录前拒绝恢复收据目录越界和任一原件漂移，普通模式不要求恢复目录', async () => {
  const root = mkdtempSync(path.join(realpathSync(tmpdir()), 'export-preflight-'))
  const { binding: restored, authority } = restoreInputs(root)
  const { runtimeDir, restore } = restored
  const login = vi.fn().mockRejectedValue(new Error('已进入登录'))
  const act = vi.fn()
  type Scenario = (input: { page: object }, info: { config: { metadata: object } }) => Promise<void>
  const register = vi.fn<(title: string, run: Scenario) => void>()
  const environment = vi.fn()
  vi.doMock('../browser-real/fixture', () => ({ test: register }))
  vi.doMock('@playwright/test', () => ({ expect }))
  vi.doMock('../browser-real/support', () => ({ act, login, isolatedName: () => 'fixture' }))
  vi.doMock('../browser/support/diagnostics', () => ({ observeDiagnostics: vi.fn() }))
  vi.doMock('../../scripts/real-browser-environment.ts', () => ({
    loadRealBrowserEnvironment: environment,
  }))
  try {
    await import('../browser-real/post-export.spec')
    expect(register).toHaveBeenCalledTimes(1)
    const run = register.mock.calls[0][1]
    const enter = (input: typeof binding, metadata: object) => {
      environment.mockReturnValue(input)
      return run({ page: {} }, { config: { metadata } })
    }
    const metadata = { restoreDatasetAuthority: authority }
    mkdirSync(runtimeDir, { recursive: true })
    writeFileSync(restore.runtimeReceipt, 'runtime.json')
    writeFileSync(restore.targetPlan, 'target.json')
    for (const invalid of [root, path.dirname(runtimeDir)]) {
      await expect(enter({ ...restored, runtimeDir: invalid }, metadata)).rejects.toThrow(
        '独立目录',
      )
    }
    for (const file of [restore.runtimeReceipt, restore.targetPlan]) {
      writeFileSync(file, path.basename(file).toUpperCase())
      await expect(enter(restored, metadata)).rejects.toThrow('不一致')
      writeFileSync(file, path.basename(file))
    }
    expect(login).not.toHaveBeenCalled()
    await expect(enter(restored, metadata)).rejects.toThrow('已进入登录')
    await expect(enter(binding, {})).rejects.toThrow('已进入登录')
    expect(login).toHaveBeenCalledTimes(2)
    expect(act).not.toHaveBeenCalled()
    expect(bindWorkerTool).not.toHaveBeenCalled()
  } finally {
    vi.doUnmock('../browser-real/fixture')
    vi.doUnmock('@playwright/test')
    vi.doUnmock('../browser-real/support')
    vi.doUnmock('../browser/support/diagnostics')
    vi.doUnmock('../../scripts/real-browser-environment.ts')
    rmSync(root, { recursive: true, force: true })
  }
})

describe('下载内容与物理对象收据', () => {
  const content = Buffer.from('verified export')
  const receipt = {
    scope_id: 'export-test',
    server_uuid: '12345678-1234-1234-1234-123456789abc',
    database: 'ryframe_export_test',
    job_id: '42',
    file_id: '43',
    key: 'jobs/42.xlsx',
    bucket: 'exports',
    sha256: createHash('sha256').update(content).digest('hex'),
    bytes: content.byteLength,
  }

  it('恢复下载必须匹配两份原件与目标 scope，普通模式拒绝恢复字段', () => {
    const { authority } = restoreInputs(toolRoot)
    const snapshot = {
      ...receipt,
      runtime_sha256: authority.runtime.sha256,
      target_plan_sha256: authority.target_plan.sha256,
    }
    const check = (value: unknown, bytes = content) =>
      verifyDownloadedExportContent(JSON.stringify(value), '42', bytes, authority)
    expect(() => check(snapshot)).not.toThrow()
    expect(() => check(snapshot, Buffer.from('corrupt'))).toThrow()
    for (const invalid of [
      receipt,
      { ...snapshot, scope_id: 'other-scope' },
      { ...snapshot, runtime_sha256: authority.target_plan.sha256 },
      { ...snapshot, target_plan_sha256: authority.runtime.sha256 },
      { ...snapshot, target_plan_sha256: undefined },
      { ...snapshot, extra: true },
    ]) {
      expect(() => check(invalid)).toThrow()
    }
    expect(() => verifyDownloadedExportContent(JSON.stringify(snapshot), '42', content)).toThrow()
  })

  it('接受与物理对象摘要一致的下载', () => {
    expect(() =>
      verifyDownloadedExportContent(JSON.stringify(receipt), '42', content),
    ).not.toThrow()
  })

  it.each([
    ['任务不匹配', { ...receipt, job_id: '44' }, content],
    ['字段多余', { ...receipt, ignored: true }, content],
    ['对象键越界', { ...receipt, key: '../outside.xlsx' }, content],
    ['摘要错误', receipt, Buffer.from('corrupt')],
  ])('拒绝%s', (_label, value, downloaded) => {
    expect(() => verifyDownloadedExportContent(JSON.stringify(value), '42', downloaded)).toThrow()
  })
})
