import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import test from 'node:test'
import { datasetDigest, restoreDatasetEvidence } from '../restore-dataset-record.ts'
import { verifyRestoredDataset, type RestoreDatasetVerification } from '../restore-dataset.ts'
import { toolProcessEnvironment } from '../tool-inputs.ts'
import { fixture } from './restore-dataset-fixture.ts'

type DatasetFixture = ReturnType<typeof fixture>

function existingReceipt(item: DatasetFixture): RestoreDatasetVerification {
  return {
    format_version: 1,
    kind: 'restore-target-existing-verification',
    status: 'target_existing_data_verified',
    scope_id: item.authority.target.scope_id,
    source_scope_id: item.lineage.scopes.origin_tenant_scope_id,
    actions: { business: 'read_only', objects: 'read_only', session: 'login_logout' },
    restore_success: false,
    tenants: 11,
    posts: 33,
    files: 256,
  }
}

const coordinatorSha = 'e'.repeat(40)
const verifierSha = 'f'.repeat(40)
const acceptCheckout = (directory: string) => directory

function existingInput(item: DatasetFixture, authority = restoreDatasetEvidence(item.authority)) {
  return {
    authority,
    coordinatorRoot: item.coordinatorRoot,
    coordinatorSha,
    verifierRoot: item.verifierRoot,
    verifierSha,
    tool: item.input.tool,
  }
}

test('恢复已有数据仅调用一次登记工具，并将冻结权威完整交给登记协调器', () => {
  const item = fixture()
  const verified = restoreDatasetEvidence(item.authority)
  const receipt = existingReceipt(item)
  const checkouts: [directory: string, sha: string, label: string][] = []
  let calls = 0
  const result = verifyRestoredDataset(existingInput(item, verified), {
    checkout: (...args) => {
      checkouts.push(args)
      return args[0]
    },
    execute: (program, args, options) => {
      calls++
      item.toolChecks.push('execute')
      assert.equal(program, item.input.tool.executable)
      assert.deepEqual(args, ['__restore-dataset-verify-existing'])
      assert.equal(options.cwd, item.coordinatorRoot)
      assert.deepEqual(options.env, toolProcessEnvironment())
      assert.equal(options.encoding, 'utf8')
      assert.equal(options.windowsHide, true)
      assert.equal(options.stdio, 'pipe')
      assert.equal(options.timeout, 20 * 60_000)
      assert.equal(options.maxBuffer, 1024 * 1024)
      const input = JSON.parse(options.input as string)
      assert.deepEqual(input, {
        format_version: 1,
        kind: 'ryframe-restore-dataset-verification',
        write: true,
        authority: verified.authority,
      })
      assert.equal(input.authority.execution_backend, item.value.paths.backendExecutionRoot)
      assert.notEqual(input.authority.execution_backend, item.value.paths.backendProductRoot)
      return '运行工具\n' + JSON.stringify(receipt) + '\n'
    },
  })
  assert.equal(calls, 1)
  assert.deepEqual(item.toolChecks, ['verify', 'execute', 'verify'])
  assert.deepEqual(checkouts, [
    [item.coordinatorRoot, coordinatorSha, '恢复证明协调后端'],
    [item.verifierRoot, verifierSha, '恢复证明核验源码'],
    [item.coordinatorRoot, coordinatorSha, '恢复证明协调后端'],
    [item.verifierRoot, verifierSha, '恢复证明核验源码'],
  ])
  assert.deepEqual(result, receipt)
  assert.equal(Object.isFrozen(result.actions), true)
})

test('已有数据核验拒绝未绑定的血缘及不完整的登记样本', () => {
  const item = fixture()
  const input = existingInput(item)
  const execute = () => assert.fail('不得调用登记工具')
  const changed = { ...input, authority: structuredClone(input.authority) }
  changed.authority.lineage.scale.post_samples = 1
  assert.throws(
    () => verifyRestoredDataset(changed, { execute, checkout: acceptCheckout }),
    /冻结内容不一致/u,
  )

  const lineage = { ...item.lineage, scale: { ...item.lineage.scale, business_objects: 255 } }
  const bytes = Buffer.from(JSON.stringify(lineage))
  writeFileSync(item.authority.dataset_lineage.path, bytes)
  const incomplete = {
    ...item.authority,
    dataset_lineage: {
      ...item.authority.dataset_lineage,
      bytes: bytes.byteLength,
      sha256: datasetDigest(bytes),
    },
  }
  assert.throws(
    () =>
      verifyRestoredDataset(existingInput(item, restoreDatasetEvidence(incomplete)), {
        execute,
        checkout: acceptCheckout,
      }),
    /没有登记完整/u,
  )
})

test('已有数据成功收据必须精确匹配冻结身份、操作和全部样本', () => {
  const item = fixture()
  const input = existingInput(item)
  const receipt = existingReceipt(item)
  for (const change of [
    { format_version: 2 },
    { kind: 'other' },
    { status: 'other' },
    { scope_id: 'other-target' },
    { source_scope_id: 'other-source' },
    { actions: { ...receipt.actions, session: 'read_only' } },
    { restore_success: true },
    { tenants: 10 },
    { posts: 34 },
    { files: 255 },
    { unknown: 'unregistered' },
  ]) {
    let calls = 0
    assert.throws(
      () =>
        verifyRestoredDataset(input, {
          checkout: acceptCheckout,
          execute: () => {
            calls++
            return JSON.stringify({ ...receipt, ...change })
          },
        }),
      /禁止自动重放.*收据与冻结身份/u,
    )
    assert.equal(calls, 1)
  }
})

test('子进程退出成功但缺少有效收据时禁止重放并隐藏输出', () => {
  const item = fixture()
  for (const output of ['', 'private-payload']) {
    let calls = 0
    assert.throws(
      () =>
        verifyRestoredDataset(existingInput(item), {
          checkout: acceptCheckout,
          execute: () => {
            calls++
            return output
          },
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /登录或注销可能已发生.*禁止自动重放.*收据/u)
        assert.doesNotMatch(error.message, /private-payload/u)
        assert.equal(error.cause, undefined)
        return true
      },
    )
    assert.equal(calls, 1)
  }
})

test('已有数据子进程失败不泄露原始输出，也不重试', () => {
  const item = fixture()
  const input = existingInput(item)
  let calls = 0
  const execute = () => {
    calls++
    throw Object.assign(new Error('模拟凭据正文'), { stderr: '模拟凭据正文' })
  }
  assert.throws(
    () => verifyRestoredDataset(input, { execute, checkout: acceptCheckout }),
    (error) =>
      error instanceof Error &&
      /禁止自动重放/u.test(error.message) &&
      !error.message.includes('模拟凭据正文') &&
      error.cause === undefined,
  )
  assert.equal(calls, 1)
})

test('已有数据失败仅按完整单行协议报告固定阶段与终检，不泄露异常或重放', () => {
  const input = existingInput(fixture())
  const generic = '恢复已有数据核验失败。登录或注销可能已发生，请保留失败现场，禁止自动重放。'
  function check(failure: unknown, suffix = '') {
    let calls = 0
    assert.throws(
      () =>
        verifyRestoredDataset(input, {
          checkout: acceptCheckout,
          execute: () => {
            calls++
            throw failure
          },
        }),
      (error) =>
        error instanceof Error &&
        error.message === generic + suffix &&
        error.cause === undefined &&
        !error.stack?.includes('模拟凭据正文'),
    )
    assert.equal(calls, 1)
  }

  for (const [token, suffix] of [
    ['input none\n', '输入校验。'],
    ['lock lock\r\n', '控制锁。控制锁终检失败。'],
    ['authority live\n', '数据权威核验。现场终检失败。'],
    ['lineage none\n', '数据血缘核验。'],
    ['live live+lock\r\n', '现场核验。现场终检和控制锁终检均失败。'],
    ['receipt none\n', '收据核验。'],
    ['output none\n', '结果输出。'],
  ]) {
    const stderr = 'RYFRAME_RESTORE_DATASET_V1 ' + token
    check(Object.assign(new Error('模拟凭据正文'), { stderr }), '失败阶段为' + suffix)
  }

  const valid = 'RYFRAME_RESTORE_DATASET_V1 live none\n'
  for (const stderr of [
    valid.trimEnd(),
    valid + '\n',
    valid + valid,
    '模拟凭据正文\n' + valid,
    valid + '模拟凭据正文',
    valid.replace('V1', 'V2'),
    valid.replace('live', 'unknown'),
    valid.replace('none', 'lock+live'),
    valid.replace('live', 'ｌｉｖｅ'),
    valid.replace(' none', '  none'),
    Buffer.from(valid),
    { toString: () => valid },
  ]) {
    check({ stderr })
  }
  check(null)
  check(valid)
  check({ stdout: valid })
  check(Object.create({ stderr: valid }))
  check({
    get stderr() {
      throw new Error('模拟凭据正文')
    },
  })
})

test('恢复已有数据拒绝错绑工具根及核验期间任一源码漂移', () => {
  const item = fixture()
  const wrongTool = {
    ...existingInput(item),
    tool: { ...item.input.tool, root: item.coordinatorRoot },
  }
  assert.throws(
    () =>
      verifyRestoredDataset(wrongTool, {
        checkout: acceptCheckout,
        execute: () => assert.fail('错根时不得启动核验'),
      }),
    /Worker 工具来源根不同/u,
  )
  for (const changedLabel of ['恢复证明协调后端', '恢复证明核验源码']) {
    let checks = 0
    assert.throws(
      () =>
        verifyRestoredDataset(existingInput(item), {
          checkout: (root, _sha, label) => {
            if (label === changedLabel && ++checks === 2) throw new Error(`${label}漂移`)
            return root
          },
          execute: () => JSON.stringify(existingReceipt(item)),
        }),
      /禁止自动重放.*漂移/u,
    )
  }
})
