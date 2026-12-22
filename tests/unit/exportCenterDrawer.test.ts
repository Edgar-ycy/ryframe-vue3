import { setImmediate } from 'node:timers/promises'
import { parse } from 'vue/compiler-sfc'
import {
  compile,
  createRenderer,
  defineComponent,
  h,
  nextTick,
  onMounted,
  onUnmounted,
  ref,
  ssrContextKey,
  watch,
  type Component,
  type FunctionalComponent,
  type VNode,
} from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExportJob } from '@/api/modules/exportJob'
import type { ExportJobTrackerOptions } from '@/app/exports/useExportJobs'
import ExportCenter from '@/components/layout/ExportCenter/index.vue'
import centerSource from '@/components/layout/ExportCenter/index.vue?raw'
import ExportJobDrawer from '@/components/layout/ExportCenter/ExportJobDrawer.vue'
import drawerSource from '@/components/layout/ExportCenter/ExportJobDrawer.vue?raw'
import { deactivateServerStateScope, transitionServerStateScope } from '@/shared/query/client'

const tracker = {
  jobs: ref<ExportJob[]>([]),
  listLoading: ref(false),
  listError: ref(),
  activeCount: ref(0),
  unreadCount: ref(1),
  deletingJobIds: ref<string[]>([]),
  refresh: vi.fn<() => Promise<void>>(),
  markVisibleNotificationsRead: vi.fn<(jobs: ExportJob[]) => Promise<void>>(),
  startTracking: vi.fn(),
  stopTracking: vi.fn(),
}
let transition: ExportJobTrackerOptions['onTransition']
vi.mock('@/app/exports/useExportJobs', () => ({
  useExportJobTracker: (options: ExportJobTrackerOptions) => {
    transition = options.onTransition
    return tracker
  },
}))
vi.mock('vue-router', () => ({ useRouter: () => ({ currentRoute: ref({ path: '/index' }) }) }))
vi.mock('vue-i18n', async (original) => ({
  ...(await original<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string) => key }),
}))
vi.mock('@/stores/user', () => ({ useUserStore: () => ({ tenantId: 'a', userId: '1' }) }))
vi.mock('element-plus', () => ({
  ElMessage: { warning: vi.fn() },
  ElNotification: () => ({ close: vi.fn() }),
}))
vi.mock('@/utils/confirmAction', () => ({ confirmAction: vi.fn() }))

function job(id: string): ExportJob {
  const time = '2026-09-01T00:00:00Z'
  return {
    id,
    resource: 'posts',
    status: 'succeeded',
    result_file_name: id + '.xlsx',
    matched_rows: 1,
    created_at: time,
    snapshot_at: time,
    updated_at: time,
    notification_read_at: null,
  }
}

function activate(tenantId: string) {
  transitionServerStateScope(
    { tenantId, subjectId: '1', authorizationFingerprint: 'grants' },
    () => undefined,
    { force: true },
  )
}

function pendingRefresh() {
  let resolve!: () => void
  const promise = new Promise<void>((accept) => {
    resolve = accept
  })
  return { promise, resolve }
}

let unmount: (() => void) | undefined

// Vitest 的 Node 环境默认生成 SSR 模板，客户端渲染复用同一 SFC 的 setup 和原模板。
function clientView(component: Component, source: string) {
  const template = parse(source).descriptor.template
  if (!template) throw new Error('未找到组件模板')
  const render = compile(template.content) as (bindings: unknown, cache: unknown[]) => VNode
  return {
    ...component,
    render(_ctx: unknown, cache: unknown[], props: object, bindings: object) {
      const scope = new Proxy(bindings, {
        has: (state, key) => key in state || key in props,
        get: (state, key) => Reflect.get(key in state ? state : props, key),
      })
      return render(scope, cache)
    },
  } as Component
}

// 使用 Vue 客户端渲染器挂载两个真实组件，记录抽屉内已渲染的任务名。
async function mountCenter() {
  const root = {}
  const fileNames = new WeakMap<object, string>()
  const parents = new WeakMap<object, object>()
  const children = new WeakMap<object, object[]>()
  function titles(node: object = root): string[] {
    const file = fileNames.get(node)
    return file ? [file] : (children.get(node) ?? []).flatMap(titles)
  }
  function siblings(node: object) {
    const parent = parents.get(node)
    return parent ? children.get(parent) : undefined
  }
  function remove(node: object) {
    const nodes = siblings(node)
    if (nodes) nodes.splice(nodes.indexOf(node), 1)
    parents.delete(node)
  }
  const renderer = createRenderer<object, object>({
    createElement: () => ({}),
    createText: () => ({}),
    createComment: () => ({}),
    insert(node, parent, anchor) {
      remove(node)
      const nodes = children.get(parent) ?? []
      nodes.splice(anchor ? nodes.indexOf(anchor) : nodes.length, 0, node)
      parents.set(node, parent)
      children.set(parent, nodes)
    },
    remove,
    parentNode: (node) => parents.get(node) ?? null,
    nextSibling(node) {
      const nodes = siblings(node)
      return nodes?.[nodes.indexOf(node) + 1] ?? null
    },
    patchProp: (node, key, _previous, value) => {
      if (key === 'title' && typeof value === 'string' && value.endsWith('.xlsx'))
        fileNames.set(node, value)
    },
    setElementText: () => undefined,
    setText: () => undefined,
  })
  const app = renderer.createApp(clientView(ExportCenter, centerSource))
  app.provide(ssrContextKey, { modules: new Set() })
  app.component('ExportJobDrawer', clientView(ExportJobDrawer, drawerSource))
  const container: FunctionalComponent = (_, { slots }) => h('span', slots.default?.())
  for (const component of [
    'ElBadge',
    'ElIcon',
    'ElTag',
    'ElScrollbar',
    'ElEmpty',
    'ElAlert',
    'Download',
    'Loading',
  ]) {
    app.component(component, container)
  }
  app.directive('loading', {})
  let trigger: Record<string, unknown> = {}
  const button: FunctionalComponent = (_, { attrs }) => {
    if (attrs.class === 'navbar-action') trigger = attrs
    return h('button')
  }
  app.component('ElButton', button)
  let close: (() => void) | undefined
  const mounted = vi.fn()
  app.component(
    'ElDrawer',
    defineComponent({
      props: { modelValue: Boolean },
      emits: ['open', 'update:modelValue'],
      setup(props, { emit, slots }) {
        // 与 Element Plus 一致，初始值 true 不触发 false → true 的 open 事件。
        watch(
          () => props.modelValue,
          (value) => {
            if (value) emit('open')
          },
        )
        onMounted(() => {
          mounted(props.modelValue)
          close = () => emit('update:modelValue', false)
        })
        onUnmounted(() => {
          close = undefined
        })
        return () => h('section', slots.default?.())
      },
    }),
  )
  app.mount(root)
  unmount = () => {
    app.unmount()
    unmount = undefined
  }
  await setImmediate()
  expect(mounted).not.toHaveBeenCalled()
  expect(tracker.refresh).toHaveBeenCalledTimes(1)
  expect(tracker.startTracking).toHaveBeenCalledOnce()
  expect(tracker.markVisibleNotificationsRead).not.toHaveBeenCalled()
  tracker.refresh.mockClear()
  return {
    mounted,
    titles,
    label: () => trigger['aria-label'],
    async open() {
      const click = trigger.onClick
      if (typeof click !== 'function') throw new Error('未注册导出中心入口')
      click()
      await setImmediate()
    },
    async close() {
      if (!close) throw new Error('未挂载抽屉')
      close()
      await nextTick()
    },
  }
}

beforeEach(() => {
  for (const [name, hook] of Object.entries({ ref, watch, nextTick, onMounted, onUnmounted })) {
    vi.stubGlobal(name, hook)
  }
  activate('a')
  tracker.jobs.value = [job('1')]
  tracker.refresh.mockResolvedValue(undefined)
  tracker.markVisibleNotificationsRead.mockResolvedValue(undefined)
})

afterEach(() => {
  unmount?.()
  deactivateServerStateScope()
  vi.unstubAllGlobals()
})

describe('导出中心的可见任务确认', () => {
  it('首次按需挂载后刷新，只确认最新渲染的十条，同一打开不重复确认', async () => {
    const view = await mountCenter()
    const jobs = Array.from({ length: 11 }, (_, i) => job(String(i + 2)))
    const recent = jobs.slice(0, 10)
    let mountedBeforeRefresh = false
    let renderedAtRead: string[] = []
    tracker.refresh.mockImplementationOnce(async () => {
      mountedBeforeRefresh = view.mounted.mock.calls.length === 1
      tracker.jobs.value = jobs
    })
    tracker.markVisibleNotificationsRead.mockImplementationOnce(async () => {
      renderedAtRead = view.titles()
    })
    await view.open()
    await view.open()
    expect(view.mounted).toHaveBeenCalledExactlyOnceWith(true)
    expect(tracker.refresh).toHaveBeenCalledTimes(1)
    expect(mountedBeforeRefresh).toBe(true)
    expect(renderedAtRead).toEqual(recent.map((item) => item.result_file_name))
    expect(tracker.markVisibleNotificationsRead).toHaveBeenCalledExactlyOnceWith(recent)
  })

  it.each(['关闭', '卸载', '切租户'])('%s后不确认迟到的刷新', async (action) => {
    const view = await mountCenter()
    const pending = pendingRefresh()
    tracker.refresh.mockReturnValueOnce(pending.promise)
    await view.open()
    expect(tracker.refresh).toHaveBeenCalledOnce()
    if (action === '关闭') await view.close()
    else if (action === '卸载') unmount?.()
    else activate('b')
    pending.resolve()
    await setImmediate()
    expect(tracker.markVisibleNotificationsRead).not.toHaveBeenCalled()
  })

  it('重开后先前刷新完成不能替新抽屉确认', async () => {
    const view = await mountCenter()
    const previous = pendingRefresh()
    const current = pendingRefresh()
    tracker.refresh.mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise)
    await view.open()
    await view.close()
    await view.open()
    previous.resolve()
    await setImmediate()
    expect(tracker.markVisibleNotificationsRead).not.toHaveBeenCalled()
    current.resolve()
    await setImmediate()
    expect(tracker.refresh).toHaveBeenCalledTimes(2)
    expect(tracker.markVisibleNotificationsRead).toHaveBeenCalledExactlyOnceWith([job('1')])
  })

  it('刷新失败不确认旧缓存，已读失败保留徽标直至重新打开', async () => {
    const view = await mountCenter()
    tracker.refresh.mockRejectedValueOnce(new Error('加载失败'))
    await view.open()
    expect(tracker.markVisibleNotificationsRead).not.toHaveBeenCalled()
    await view.close()
    tracker.markVisibleNotificationsRead.mockRejectedValueOnce(new Error('已读失败'))
    await view.open()
    expect(tracker.markVisibleNotificationsRead).toHaveBeenCalledOnce()
    expect(view.label()).toBe('exportCenter.openWithUnread')
    await view.close()
    await view.open()
    expect(tracker.refresh).toHaveBeenCalledTimes(3)
    expect(tracker.markVisibleNotificationsRead).toHaveBeenCalledTimes(2)
  })

  it('刷新内任务转终态只随本次打开确认，排除不可见的第十一条', async () => {
    const view = await mountCenter()
    const jobs = Array.from({ length: 11 }, (_, i) => job(String(i + 1)))
    const notify = (item: ExportJob) => transition?.({ ...item, status: 'running' }, item)
    tracker.refresh.mockImplementationOnce(async () => {
      tracker.jobs.value = jobs
      notify(jobs[0]!)
    })
    await view.open()
    notify(jobs[10]!)
    expect(tracker.markVisibleNotificationsRead).toHaveBeenCalledExactlyOnceWith(jobs.slice(0, 10))
    const completed = job('12')
    tracker.jobs.value = [completed, ...jobs]
    await nextTick()
    notify(completed)
    expect(tracker.markVisibleNotificationsRead).toHaveBeenCalledTimes(2)
    expect(tracker.markVisibleNotificationsRead).toHaveBeenLastCalledWith([completed])
  })
})
