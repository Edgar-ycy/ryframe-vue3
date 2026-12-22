import { ElMessage } from 'element-plus'
import { computed, onActivated, onDeactivated, onScopeDispose, ref, shallowRef, watch } from 'vue'

import { translate } from '@/i18n'
import { useAppliedListQuery } from '@/shared/query/useAppliedListQuery'
import {
  assertServerStateScopeCurrent,
  invalidateServerStateResource,
  reportServerStatePageError,
  useServerStateScope,
} from '@/shared/query/client'
import {
  beginServerStatePageOperation,
  propagateServerStatePageOperationError,
  type ServerStatePageOperation,
} from '@/shared/query/pageOperationScope'
import { useServerStateMutation } from '@/shared/query/useServerStateMutation'
import { useServerStateQuery } from '@/shared/query/useServerStateQuery'
import { useUserStore } from '@/stores/user'
import { useTenantContextStore } from '@/stores/tenantContext'
import { HttpError } from '@/shared/http/client'
import { hasPermission } from '@/shared/navigation/permissionAccess'
import { confirmAction } from '@/utils/confirmAction'
import type { PageQuery, PageResponse, Id } from '@/shared/http/types'
import type { ServerStateScope } from '@/shared/query/scope'
import type { FlatCrudResource } from './resource'

type SaveCommand<TCreate extends object, TUpdate extends object> =
  | { kind: 'create'; input: TCreate; scope: ServerStateScope }
  | { kind: 'update'; id: Id; input: TUpdate; scope: ServerStateScope }

interface DeleteCommand<TRecord extends object> {
  record: TRecord
  scope: ServerStateScope
}

export function useFlatCrudResource<
  TRecord extends object,
  TQuery extends PageQuery,
  TForm extends object,
  TCreate extends object,
  TUpdate extends object,
>(resource: FlatCrudResource<TRecord, TQuery, TForm, TCreate, TUpdate>, readPermission: string) {
  const userStore = useUserStore()
  const tenantContext = useTenantContextStore()
  const pageActive = ref(true)
  let pageGeneration = 0
  const authenticated = () =>
    pageActive.value &&
    userStore.sessionStatus === 'authenticated' &&
    hasPermission(userStore.permissions, readPermission) &&
    (resource.storage !== 'tenant_data' ||
      (tenantContext.status === 'loaded' && tenantContext.businessData?.state === 'active'))
  const {
    appliedQuery,
    applyDraft,
    clearSuccessfulQuery,
    draftQuery,
    hasSuccessfulQuery,
    lastSuccessfulQuery,
    refreshApplied,
    runAppliedQuery,
  } = useAppliedListQuery(resource.initialQuery())

  // 列表仅使用一个观察器。普通查询仍经统一出口，写后刷新由本次操作负责提示。
  let writeRefresh:
    { query: typeof appliedQuery.value; operation: ServerStatePageOperation } | undefined
  const listQuery = useServerStateQuery<PageResponse<TRecord>>(
    authenticated,
    resource.key,
    () => ({ scope: 'list', filters: { ...appliedQuery.value } }),
    (signal) => {
      if (!authenticated()) throw new HttpError('业务数据读取已暂停', { kind: 'cancelled' })
      return runAppliedQuery(signal, (query, requestSignal) =>
        resource.adapter.list(query, requestSignal),
      )
    },
    { meta: { errorMode: 'silent' } },
  )
  watch(
    listQuery.errorUpdateCount,
    () => {
      const error = listQuery.error.value
      if (!error || !authenticated()) return
      const current = writeRefresh
      if (current && current.query === appliedQuery.value && current.operation.isCurrent()) return
      reportServerStatePageError(error)
    },
    { flush: 'sync' },
  )

  const editingRecord = shallowRef<TRecord>()
  const currentEditId = computed(() =>
    editingRecord.value ? resource.recordId(editingRecord.value) : null,
  )
  const dialogVisible = shallowRef(false)
  const form = shallowRef<TForm>(resource.emptyForm())

  const detailQuery = useServerStateQuery<TRecord>(
    () => authenticated() && editingRecord.value !== undefined,
    resource.key,
    () => ({ scope: 'detail', id: currentEditId.value }),
    async (signal) => {
      if (!authenticated()) throw new HttpError('业务数据读取已暂停', { kind: 'cancelled' })
      const id = currentEditId.value
      if (!id) throw new Error(resource.messages.detailMissing)
      return resource.adapter.detail(id, signal)
    },
  )

  const saveMutation = useServerStateMutation<void, SaveCommand<TCreate, TUpdate>>(resource.key, {
    invalidateOnSuccess: false,
    meta: { errorMode: 'silent' },
    mutationFn: (command) => {
      assertServerStateScopeCurrent(command.scope)
      return command.kind === 'create'
        ? resource.adapter.create(command.input)
        : resource.adapter.update(command.id, command.input)
    },
  })

  const deleteMutation = useServerStateMutation<void, DeleteCommand<TRecord>>(resource.key, {
    invalidateOnSuccess: false,
    meta: { errorMode: 'silent' },
    mutationFn: (command) => {
      assertServerStateScopeCurrent(command.scope)
      return resource.adapter.remove(resource.recordId(command.record))
    },
  })

  const page = computed({
    get: () => draftQuery.value.page ?? 1,
    set: (value) => {
      draftQuery.value = Object.assign({}, draftQuery.value, { page: value })
    },
  })
  const pageSize = computed({
    get: () => draftQuery.value.page_size ?? 10,
    set: (value) => {
      draftQuery.value = Object.assign({}, draftQuery.value, { page_size: value })
    },
  })
  const deletion = shallowRef<{ id: Id }>()
  const deletingKey = computed(() => deletion.value?.id ?? null)

  function setQuery(query: TQuery): void {
    draftQuery.value = query
  }

  function resetForm(): void {
    form.value = resource.emptyForm()
  }

  function resetEditor(): void {
    pageGeneration += 1
    dialogVisible.value = false
    editingRecord.value = undefined
    resetForm()
  }

  function pageOperationIsCurrent(generation: number): boolean {
    return pageActive.value && generation === pageGeneration
  }

  const stopScopeWatch = watch(
    useServerStateScope(),
    () => {
      clearSuccessfulQuery()
      deletion.value = undefined
      resetEditor()
    },
    { flush: 'sync' },
  )

  onActivated(() => {
    pageActive.value = true
  })
  onDeactivated(() => {
    pageActive.value = false
    deletion.value = undefined
    resetEditor()
  })
  onScopeDispose(() => {
    pageActive.value = false
    stopScopeWatch()
  })

  function add(): void {
    resetEditor()
    editingRecord.value = undefined
    resetForm()
    dialogVisible.value = true
  }

  async function edit(record: TRecord): Promise<void> {
    if (saveMutation.pending.value) return
    resetEditor()
    const operation = beginServerStatePageOperation()
    const generation = pageGeneration
    const id = resource.recordId(record)
    editingRecord.value = record
    const result = await detailQuery.refetch({ throwOnError: true })
    operation.assertCurrent(() => pageOperationIsCurrent(generation) && currentEditId.value === id)
    if (!result.data) throw new Error(resource.messages.detailMissing)
    form.value = resource.editForm(result.data)
    dialogVisible.value = true
  }

  async function refresh(): Promise<void> {
    writeRefresh = undefined
    await refreshApplied(async () => {
      await listQuery.refetch({ throwOnError: true })
    })
  }

  async function applyAndRefresh(): Promise<void> {
    if (applyDraft()) return
    await refresh()
  }

  function search(): Promise<void> {
    page.value = 1
    return applyAndRefresh()
  }

  function reset(): Promise<void> {
    const preservedPageSize = pageSize.value
    draftQuery.value = Object.assign(resource.initialQuery(), { page_size: preservedPageSize })
    return applyAndRefresh()
  }

  const submissions = new WeakSet<ServerStatePageOperation>()

  async function submit(operation: ServerStatePageOperation): Promise<void> {
    if (saveMutation.pending.value) return
    const generation = pageGeneration
    const ownsPage = () => pageOperationIsCurrent(generation)
    const ownsDialog = () => ownsPage() && dialogVisible.value
    operation.assertCurrent(() => ownsDialog() && !submissions.has(operation))
    submissions.add(operation)
    const id = currentEditId.value
    const successMessage = id ? resource.messages.updateSuccess : resource.messages.addSuccess
    try {
      if (id) {
        await saveMutation.mutateAsync({
          kind: 'update',
          id,
          input: resource.updateInput(form.value),
          scope: operation.scope,
        })
      } else {
        await saveMutation.mutateAsync({
          kind: 'create',
          input: resource.createInput(form.value),
          scope: operation.scope,
        })
      }
    } catch (error) {
      propagateServerStatePageOperationError(error, operation, ownsDialog)
    }
    operation.assertCurrent(ownsPage)
    if (dialogVisible.value) {
      dialogVisible.value = false
      editingRecord.value = undefined
      ElMessage.success(successMessage)
    }
    await refreshAfterWrite(operation, ownsPage)
  }

  async function refreshAfterWrite(operation: ServerStatePageOperation, ownsPage: () => boolean) {
    await invalidateServerStateResource(operation.scope, resource.key)
    operation.assertCurrent(ownsPage)
    const current = { query: appliedQuery.value, operation }
    writeRefresh = current
    try {
      await refreshApplied(() => listQuery.refetch({ throwOnError: true }))
      operation.assertCurrent(ownsPage)
    } catch (error) {
      operation.assertCurrent(ownsPage)
      if (!(error instanceof HttpError && error.kind === 'cancelled')) {
        reportServerStatePageError(
          new HttpError(translate('shell.http.writeRefreshFailed'), { cause: error }),
        )
      }
      throw error
    } finally {
      if (writeRefresh === current) writeRefresh = undefined
    }
  }

  async function remove(record: TRecord): Promise<void> {
    if (deletion.value) return
    const operation = beginServerStatePageOperation()
    const generation = pageGeneration
    const ownsOperation = () => pageOperationIsCurrent(generation)
    const task = { id: resource.recordId(record) }
    deletion.value = task
    try {
      const confirmed = await confirmAction(
        resource.messages.deleteConfirm(record),
        resource.messages.warningTitle,
        { type: 'warning' },
      )
      if (!confirmed) return
      operation.assertCurrent(ownsOperation)
      try {
        await deleteMutation.mutateAsync({ record, scope: operation.scope })
      } catch (error) {
        propagateServerStatePageOperationError(error, operation, ownsOperation)
      }
      operation.apply(() => ElMessage.success(resource.messages.deleteSuccess), ownsOperation)
      await refreshAfterWrite(operation, ownsOperation)
    } finally {
      if (deletion.value === task) deletion.value = undefined
    }
  }

  return {
    add,
    appliedQuery,
    canExport: hasSuccessfulQuery,
    changePage: applyAndRefresh,
    deletingKey,
    dialogTitle: computed(() =>
      currentEditId.value ? resource.messages.editTitle : resource.messages.addTitle,
    ),
    dialogVisible,
    edit,
    editing: computed(() => currentEditId.value !== null),
    form,
    lastSuccessfulQuery,
    listQuery,
    page,
    pageSize,
    query: draftQuery,
    refresh,
    remove,
    reset,
    search,
    setQuery,
    submit,
    saving: saveMutation.pending,
  }
}
