import { createPinia, setActivePinia } from 'pinia'
import { nextTick, type EffectScope } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const lifecycle = vi.hoisted(() => ({
  activated: [] as Array<() => void>,
  deactivated: [] as Array<() => void>,
}))
const message = vi.hoisted(() => ({ success: vi.fn() }))
const confirm = vi.hoisted(() => vi.fn())
const reporter = vi.hoisted(() => vi.fn())
vi.mock('vue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vue')>()
  return {
    ...actual,
    onActivated: (callback: () => void) => lifecycle.activated.push(callback),
    onDeactivated: (callback: () => void) => lifecycle.deactivated.push(callback),
  }
})
vi.mock('element-plus', () => ({ ElMessage: message, ElMessageBox: { confirm } }))

import { useFlatCrudResource } from '@/components/business/flat-crud/useFlatCrudResource'
import { setApplicationLocale } from '@/i18n'
import { emptyPageResponse } from '@/shared/http/types'
import { HttpError } from '@/shared/http/client'
import {
  beginServerStatePageOperation,
  type ServerStatePageOperation,
} from '@/shared/query/pageOperationScope'
import {
  configureServerStateErrorReporter,
  deactivateServerStateScope,
  queryClient,
  serverStateQueryKey,
} from '@/shared/query/client'
import {
  activate,
  deferred,
  resource,
  runComposable,
  type RecordValue,
} from './flatCrudScopeFixtures'

describe('Post/Notice 平面资源会话范围', () => {
  const scopes: EffectScope[] = []

  beforeEach(() => {
    setActivePinia(createPinia())
    queryClient.clear()
    deactivateServerStateScope()
    activate('user-a', 'authorization-a')
    lifecycle.activated.length = 0
    lifecycle.deactivated.length = 0
    confirm.mockResolvedValue('confirm')
    setApplicationLocale('zh-CN', { persist: false })
    message.success.mockClear()
    reporter.mockClear()
    configureServerStateErrorReporter(reporter)
  })

  afterEach(() => {
    while (scopes.length > 0) scopes.pop()?.stop()
    queryClient.clear()
    deactivateServerStateScope()
    configureServerStateErrorReporter(undefined)
  })

  it.each(['posts', 'notices'])('%s 撤销读取权后新范围不发列表或详情请求', async (key) => {
    const current = resource(key)
    const composable = runComposable(() =>
      useFlatCrudResource(current.definition, current.readPermission),
    )
    scopes.push(composable.scope)
    await vi.waitFor(() => expect(current.adapter.list).toHaveBeenCalledOnce())
    await composable.result.edit({ id: 'old-record', name: '旧列表' })
    const listCalls = current.adapter.list.mock.calls.length
    const detailCalls = current.adapter.detail.mock.calls.length
    activate('user-a', 'read-revoked', [])
    await nextTick()
    expect(current.adapter.list).toHaveBeenCalledTimes(listCalls)
    expect(current.adapter.detail).toHaveBeenCalledTimes(detailCalls)
    expect(composable.result.dialogVisible.value).toBe(false)
    expect(composable.result.listQuery.data.value).toBeUndefined()
    expect(reporter).not.toHaveBeenCalled()
  })

  it.each(['posts', 'notices'])('%s 保留读取权的授权变化仍可在新范围重查', async (key) => {
    const current = resource(key)
    const composable = runComposable(() =>
      useFlatCrudResource(current.definition, current.readPermission),
    )
    scopes.push(composable.scope)
    await vi.waitFor(() => expect(current.adapter.list).toHaveBeenCalledOnce())
    activate('user-a', 'read-retained', [current.readPermission])
    await vi.waitFor(() => expect(current.adapter.list).toHaveBeenCalledTimes(2))
    expect(reporter).not.toHaveBeenCalled()
  })

  it.each([
    ['posts', '同租户 A→B', 'user-b', 'authorization-b'],
    ['notices', '同租户 A→B', 'user-b', 'authorization-b'],
    ['posts', '同主体授权 epoch 变化', 'user-a', 'authorization-b'],
    ['notices', '同主体授权 epoch 变化', 'user-a', 'authorization-b'],
  ])(
    '%s 在%s时同步清空旧编辑投影且延迟 submit 不发请求',
    async (key, _scenario, nextSubject, nextFingerprint) => {
      const current = resource(key)
      const composable = runComposable(() =>
        useFlatCrudResource(current.definition, current.readPermission),
      )
      scopes.push(composable.scope)
      await composable.result.edit({ id: 'old-record', name: '列表旧值' })
      const staleOperation: ServerStatePageOperation = beginServerStatePageOperation()

      expect(composable.result.dialogVisible.value).toBe(true)
      expect(composable.result.form.value.name).toBe('旧身份编辑值')
      activate(nextSubject, nextFingerprint)

      expect(composable.result.dialogVisible.value).toBe(false)
      expect(composable.result.editing.value).toBe(false)
      expect(composable.result.form.value).toEqual({ name: '' })
      await expect(composable.result.submit(staleOperation)).rejects.toMatchObject({
        kind: 'cancelled',
      })
      expect(current.adapter.create).not.toHaveBeenCalled()
      expect(current.adapter.update).not.toHaveBeenCalled()
      expect(message.success).not.toHaveBeenCalled()
    },
  )

  it.each(['posts', 'notices'])(
    '%s 在 KeepAlive 失活时同步清空旧编辑投影且延迟 submit 不发请求',
    async (key) => {
      const current = resource(key)
      const composable = runComposable(() =>
        useFlatCrudResource(current.definition, current.readPermission),
      )
      scopes.push(composable.scope)
      await composable.result.edit({ id: 'old-record', name: '列表旧值' })
      const staleOperation = beginServerStatePageOperation()

      expect(lifecycle.deactivated).toHaveLength(1)
      lifecycle.deactivated[0]!()

      expect(composable.result.dialogVisible.value).toBe(false)
      expect(composable.result.editing.value).toBe(false)
      expect(composable.result.form.value).toEqual({ name: '' })
      await expect(composable.result.submit(staleOperation)).rejects.toMatchObject({
        kind: 'cancelled',
      })
      expect(current.adapter.create).not.toHaveBeenCalled()
      expect(current.adapter.update).not.toHaveBeenCalled()
      expect(message.success).not.toHaveBeenCalled()
    },
  )

  it.each(['posts', 'notices'])('%s 写请求进行中失活时不提示、不失效且不刷新列表', async (key) => {
    const pendingCreate = deferred<void>()
    const current = resource(key)
    current.adapter.create.mockImplementation(() => pendingCreate.promise)
    const composable = runComposable(() =>
      useFlatCrudResource(current.definition, current.readPermission),
    )
    scopes.push(composable.scope)
    await vi.waitFor(() => expect(current.adapter.list).toHaveBeenCalledTimes(1))
    composable.result.add()
    composable.result.form.value = { name: '新记录' }

    const submitPromise = composable.result.submit(beginServerStatePageOperation())
    await vi.waitFor(() => expect(current.adapter.create).toHaveBeenCalledTimes(1))
    lifecycle.deactivated[0]!()
    const listCallsAfterDeactivation = current.adapter.list.mock.calls.length
    pendingCreate.resolve()

    await expect(submitPromise).rejects.toMatchObject({ kind: 'cancelled' })
    expect(current.adapter.list).toHaveBeenCalledTimes(listCallsAfterDeactivation)
    expect(composable.result.dialogVisible.value).toBe(false)
    expect(message.success).not.toHaveBeenCalled()
  })

  it('活跃页面 mutation 失败由统一 reporter 恰好提示一次', async () => {
    const current = resource('posts')
    current.adapter.create.mockRejectedValueOnce(new Error('save failed'))
    const composable = runComposable(() =>
      useFlatCrudResource(current.definition, current.readPermission),
    )
    scopes.push(composable.scope)
    composable.result.add()
    composable.result.form.value.name = '待重试草稿'

    await expect(composable.result.submit(beginServerStatePageOperation())).rejects.toMatchObject({
      message: 'save failed',
    })
    expect(reporter).toHaveBeenCalledTimes(1)
    expect(composable.result.dialogVisible.value).toBe(true)
    expect(composable.result.form.value.name).toBe('待重试草稿')
    expect(message.success).not.toHaveBeenCalled()
  })

  it('失活页面的非 cancelled mutation 失败转为 cancelled 且零提示', async () => {
    const pendingCreate = deferred<void>()
    const current = resource('posts')
    current.adapter.create.mockReturnValueOnce(pendingCreate.promise)
    const composable = runComposable(() =>
      useFlatCrudResource(current.definition, current.readPermission),
    )
    scopes.push(composable.scope)
    composable.result.add()
    const pending = composable.result.submit(beginServerStatePageOperation())
    await vi.waitFor(() => expect(current.adapter.create).toHaveBeenCalledOnce())
    lifecycle.deactivated[0]!()
    pendingCreate.reject(new Error('late failure'))

    await expect(pending).rejects.toMatchObject({ kind: 'cancelled' })
    expect(reporter).not.toHaveBeenCalled()
  })

  const row = { id: 'record-1', name: '原记录' }

  async function editorWithDelayedRefresh() {
    const current = resource('posts')
    const { result, scope } = runComposable(() =>
      useFlatCrudResource(current.definition, current.readPermission),
    )
    scopes.push(scope)
    await vi.waitFor(() => expect(result.canExport.value).toBe(true))
    const pending = deferred<ReturnType<typeof emptyPageResponse<RecordValue>>>()
    current.adapter.list.mockReturnValueOnce(pending.promise)
    return { result, pending, adapter: current.adapter, scope }
  }

  it.each(['create', 'update'] as const)(
    '%s 已写入即关闭原弹窗。刷新失败只报告一次，原确认不能再提交',
    async (action) => {
      const { result, pending, adapter } = await editorWithDelayedRefresh()
      if (action === 'create') result.add()
      else await result.edit(row)
      const operation = beginServerStatePageOperation()
      const submit = result.submit(operation).catch((error: unknown) => error)
      await vi.waitFor(() => expect(adapter.list).toHaveBeenCalledTimes(2))
      const visibleDuringRefresh = result.dialogVisible.value
      const acknowledged = message.success.mock.calls.length
      const failure = new HttpError('没有权限', { status: 403, request_id: 'refresh-id' })
      pending.reject(failure)
      const error = await submit
      const repeated = await result.submit(operation).catch((reason: unknown) => reason)
      expect(adapter[action]).toHaveBeenCalledOnce()
      expect(repeated).toMatchObject({ kind: 'cancelled' })
      expect(visibleDuringRefresh).toBe(false)
      expect(acknowledged).toBe(1)
      expect(message.success).toHaveBeenCalledExactlyOnceWith(
        action === 'create' ? '新增成功' : '更新成功',
      )
      expect(result.dialogVisible.value).toBe(false)
      expect(error).toBe(failure)
      expect(reporter).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message: expect.stringContaining('写入已成功'),
          cause: failure,
        }),
      )
    },
  )

  it('删除完成即确认，刷新等待期间不能再次删除，失败说明只需刷新列表', async () => {
    setApplicationLocale('en-US', { persist: false })
    const { result, pending, adapter } = await editorWithDelayedRefresh()
    const removing = result.remove(row).catch((error: unknown) => error)
    await vi.waitFor(() => expect(adapter.list).toHaveBeenCalledTimes(2))
    const acknowledged = message.success.mock.calls.length
    const busy = result.deletingKey.value
    await result.remove(row)
    pending.reject(new HttpError('Forbidden', { status: 403 }))
    const error = await removing
    expect(adapter.remove).toHaveBeenCalledOnce()
    expect(busy).toBe(row.id)
    expect(acknowledged).toBe(1)
    expect(message.success).toHaveBeenCalledExactlyOnceWith('删除成功')
    expect(result.deletingKey.value).toBeNull()
    expect(error).toMatchObject({ status: 403 })
    expect(reporter).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: expect.stringContaining('Refresh the list'),
        cause: error,
      }),
    )
  })

  it.each(['授权切换', '页面失活', '页面卸载', '重新编辑'])(
    '%s 后，写入后的迟到刷新失败不干扰新页面',
    async (change) => {
      const { result, pending, adapter, scope } = await editorWithDelayedRefresh()
      result.add()
      const submit = result.submit(beginServerStatePageOperation()).catch((error: unknown) => error)
      await vi.waitFor(() => expect(adapter.list).toHaveBeenCalledTimes(2))
      message.success.mockClear()
      if (change === '授权切换') activate('user-b', 'authorization-b')
      else if (change === '页面失活') lifecycle.deactivated[0]!()
      else if (change === '页面卸载') scope.stop()
      else {
        await result.edit(row)
        result.form.value = { name: '新草稿' }
      }
      pending.reject(new HttpError('旧请求', { status: 403 }))
      expect(await submit).toMatchObject({ kind: 'cancelled' })
      expect(reporter).not.toHaveBeenCalled()
      expect(message.success).not.toHaveBeenCalled()
      if (change === '重新编辑') {
        expect(result.dialogVisible.value).toBe(true)
        expect(result.form.value.name).toBe('新草稿')
      }
    },
  )

  it('首次列表失败仍由统一 reporter 恰好提示一次', async () => {
    const current = resource('posts')
    const failure = new HttpError('没有权限', { status: 403 })
    current.adapter.list.mockRejectedValueOnce(failure)
    const { scope } = runComposable(() =>
      useFlatCrudResource(current.definition, current.readPermission),
    )
    scopes.push(scope)
    await vi.waitFor(() => expect(reporter).toHaveBeenCalledExactlyOnceWith(failure))
    expect(current.adapter.list).toHaveBeenCalledOnce()
  })

  it('旧保存响应到达时不能关闭后来打开的弹窗', async () => {
    const current = resource('posts')
    const delayed = deferred<void>()
    current.adapter.create.mockReturnValueOnce(delayed.promise)
    const { result, scope } = runComposable(() =>
      useFlatCrudResource(current.definition, current.readPermission),
    )
    scopes.push(scope)
    result.add()
    const submit = result.submit(beginServerStatePageOperation())
    await vi.waitFor(() => expect(current.adapter.create).toHaveBeenCalledOnce())
    result.dialogVisible.value = false
    result.add()
    result.form.value = { name: '后来打开' }
    delayed.resolve()
    await expect(submit).rejects.toMatchObject({ kind: 'cancelled' })
    expect(result.dialogVisible.value).toBe(true)
    expect(result.form.value.name).toBe('后来打开')
    expect(message.success).not.toHaveBeenCalled()
    expect(reporter).not.toHaveBeenCalled()
  })

  it('已确认的操作不能写入后来打开的草稿。普通搜索仍显示本次请求的错误', async () => {
    const { result, pending, adapter } = await editorWithDelayedRefresh()
    result.add()
    const operation = beginServerStatePageOperation()
    const submitted = result.submit(operation)
    await vi.waitFor(() => expect(adapter.list).toHaveBeenCalledTimes(2))
    pending.resolve(emptyPageResponse({ page: 1, page_size: 10 }))
    await submitted
    result.add()
    result.form.value.name = '另一次编辑'
    await expect(result.submit(operation)).rejects.toMatchObject({ kind: 'cancelled' })
    expect(adapter.create).toHaveBeenCalledOnce()
    expect(result.dialogVisible.value).toBe(true)
    expect(result.form.value.name).toBe('另一次编辑')
    const failure = new HttpError('普通搜索失败', { status: 403 })
    adapter.list.mockRejectedValueOnce(failure)
    await expect(result.search()).rejects.toBe(failure)
    expect(reporter).toHaveBeenCalledExactlyOnceWith(failure)
  })

  it('取消删除、删除失败都释放行占用，用户重新确认后才允许提交', async () => {
    const current = resource('posts')
    const { result, scope } = runComposable(() =>
      useFlatCrudResource(current.definition, current.readPermission),
    )
    scopes.push(scope)
    await vi.waitFor(() => expect(result.canExport.value).toBe(true))
    confirm.mockRejectedValueOnce('cancel')
    await result.remove(row)
    expect(current.adapter.remove).not.toHaveBeenCalled()
    expect(result.deletingKey.value).toBeNull()
    const failure = new HttpError('删除失败', { status: 403 })
    current.adapter.remove.mockRejectedValueOnce(failure)
    await expect(result.remove(row)).rejects.toBe(failure)
    expect(result.deletingKey.value).toBeNull()
    expect(reporter).toHaveBeenCalledExactlyOnceWith(failure)
    expect(message.success).not.toHaveBeenCalled()
    await result.remove(row)
    expect(confirm).toHaveBeenCalledTimes(3)
    expect(current.adapter.remove).toHaveBeenCalledTimes(2)
    expect(message.success).toHaveBeenCalledExactlyOnceWith('删除成功')
  })

  it('成功写入会按完整 scope 失效同资源的其他缓存变体', async () => {
    const current = resource('posts')
    const composable = runComposable(() =>
      useFlatCrudResource(current.definition, current.readPermission),
    )
    scopes.push(composable.scope)
    const operation = beginServerStatePageOperation()
    const otherKey = serverStateQueryKey(operation.scope, 'posts', { scope: 'other' })
    queryClient.setQueryData(otherKey, { id: 'cached' })
    composable.result.add()

    await composable.result.submit(operation)

    expect(queryClient.getQueryState(otherKey)?.isInvalidated).toBe(true)
  })

  it.each(['search', 'reset'] as const)(
    '%s 将取消交回 Vue 事件调用方且不产生旧成功结果',
    async (action) => {
      const current = resource('posts')
      const composable = runComposable(() =>
        useFlatCrudResource(current.definition, current.readPermission),
      )
      scopes.push(composable.scope)
      await vi.waitFor(() => expect(composable.result.canExport.value).toBe(true))
      const pending = deferred<ReturnType<typeof emptyPageResponse<RecordValue>>>()
      current.adapter.list.mockReturnValueOnce(pending.promise)
      const success = vi.fn()
      const result = composable.result[action]().then(success, (error: unknown) => error)
      await vi.waitFor(() => expect(current.adapter.list).toHaveBeenCalledTimes(2))
      activate('user-b', 'authorization-b')
      expect(await result).toMatchObject({ kind: 'cancelled' })
      pending.resolve(emptyPageResponse({ page: 1, page_size: 10 }))
      expect(success).not.toHaveBeenCalled()
      expect(reporter).not.toHaveBeenCalled()
    },
  )

  it('搜索普通失败保留 Promise 拒绝并且只提示一次', async () => {
    const current = resource('posts')
    const composable = runComposable(() =>
      useFlatCrudResource(current.definition, current.readPermission),
    )
    scopes.push(composable.scope)
    await vi.waitFor(() => expect(composable.result.canExport.value).toBe(true))
    const failure = new HttpError('没有权限', { status: 403 })
    current.adapter.list.mockRejectedValueOnce(failure)
    await expect(composable.result.search()).rejects.toBe(failure)
    expect(reporter).toHaveBeenCalledExactlyOnceWith(failure)
  })
})
