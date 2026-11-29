import type { Page, Request, Response } from '@playwright/test'
import { menuPage, menus, type NavigationFailures } from './menu-tenant-isolation-support'

type QueryModule = typeof import('@/shared/query/client')
type Cause = { kind: 'session-scope' | 'query-cancel'; tenant: string; epoch: number }
type ReadProof = {
  mark: string
  epoch: number
  start: number
  aborts: { at: number; cause?: Cause }[]
  response?: { at: number; status: number; requestId: string | null }
}
type Recorder = {
  arm: (module: QueryModule, tenant: string) => void
  finish: () => ReadProof[]
}
type Deletion = { removed: Response; refresh: Response }
type DeleteWindow = {
  tenant: string
  writes: Request[]
  reads: Set<Request>
  marked: Map<Request, string>
}

declare global {
  interface Window {
    menuTenantReadProbe: Recorder
  }
}

const markHeader = 'x-ryframe-menu-test-read'
const tree = `${menus}/tree`

function installRecorder(options: { header: string; tree: string; page: string }) {
  const xhr = XMLHttpRequest.prototype
  const { open, send, setRequestHeader, abort } = xhr
  const abortController = AbortController.prototype.abort
  const requests = new WeakMap<XMLHttpRequest, { tenants: string[]; proof?: ReadProof }>()
  let active:
    | {
        module: QueryModule
        tenant: string
        reads: ReadProof[]
        restore: Map<object, () => void>
      }
    | undefined
  let cause: Cause | undefined
  let order = 0

  xhr.open = function (
    this: XMLHttpRequest,
    method: string,
    url: string | URL,
    ...rest: unknown[]
  ) {
    const result = Reflect.apply(open, this, [method, url, ...rest])
    requests.delete(this)
    const target = new URL(url, location.href)
    if (
      active &&
      method === 'GET' &&
      target.origin === location.origin &&
      target.pathname === options.tree
    ) {
      requests.set(this, { tenants: [] })
    }
    return result
  }
  xhr.setRequestHeader = function (this: XMLHttpRequest, name: string, value: string) {
    if (name.toLowerCase() === 'x-tenant-id') requests.get(this)?.tenants.push(value)
    return Reflect.apply(setRequestHeader, this, [name, value])
  }
  xhr.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
    const binding = requests.get(this)
    const attempt = active
    const scope = attempt?.module.getServerStateScope()
    if (
      attempt &&
      scope?.tenantId === attempt.tenant &&
      binding?.tenants.length === 1 &&
      binding.tenants[0] === attempt.tenant &&
      location.pathname === options.page
    ) {
      const { queryClient, serverStateQueryKey } = attempt.module
      const queryKey = serverStateQueryKey(scope, 'menus', { scope: 'tree' })
      const query = queryClient.getQueryCache().find({ queryKey, exact: true })
      if (query && !attempt.restore.has(query)) {
        const original = query.cancel
        const property = Object.getOwnPropertyDescriptor(query, 'cancel')
        query.cancel = (...args) => {
          const previous = cause
          cause = { kind: 'query-cancel', tenant: scope.tenantId, epoch: scope.sessionEpoch }
          try {
            return original.apply(query, args)
          } finally {
            cause = previous
          }
        }
        attempt.restore.set(query, () => {
          if (property) Object.defineProperty(query, 'cancel', property)
          else Reflect.deleteProperty(query, 'cancel')
        })
      }
      const proof: ReadProof = {
        mark: crypto.randomUUID(),
        epoch: scope.sessionEpoch,
        start: ++order,
        aborts: [],
      }
      binding.proof = proof
      attempt.reads.push(proof)
      Reflect.apply(setRequestHeader, this, [options.header, proof.mark])
      this.addEventListener(
        'load',
        () => {
          proof.response = {
            at: ++order,
            status: this.status,
            requestId: this.getResponseHeader('x-request-id'),
          }
        },
        { once: true },
      )
    }
    return Reflect.apply(send, this, [body])
  }
  xhr.abort = function (this: XMLHttpRequest) {
    requests.get(this)?.proof?.aborts.push({ at: ++order, cause })
    return Reflect.apply(abort, this, [])
  }
  AbortController.prototype.abort = function (this: AbortController, reason?: unknown) {
    const scope = active?.module.getServerStateScope()
    const previous = cause
    if (scope?.signal === this.signal) {
      cause = { kind: 'session-scope', tenant: scope.tenantId, epoch: scope.sessionEpoch }
    }
    try {
      return Reflect.apply(abortController, this, [reason])
    } finally {
      cause = previous
    }
  }
  window.menuTenantReadProbe = {
    arm(module, tenant) {
      if (
        active ||
        location.pathname !== options.page ||
        module.getServerStateScope()?.tenantId !== tenant
      ) {
        throw new Error('菜单删除取消窗口的页面或租户不符')
      }
      active = { module, tenant, reads: [], restore: new Map() }
    },
    finish() {
      const attempt = active
      active = undefined
      for (const restore of attempt?.restore.values() ?? []) restore()
      return attempt?.reads ?? []
    },
  }
}

export async function observeMenuDeletion(page: Page, origin: string) {
  const accepted = new Set<Request>()
  const evidence: {
    tenant: 'system' | 'owner'
    deletedId: string
    cause: Cause['kind']
    abortedReadId: string
    beforeEpoch: number
    afterEpoch: number
    replacementId: string
  }[] = []
  let active: DeleteWindow | undefined
  await page.addInitScript(installRecorder, { header: markHeader, tree, page: menuPage })
  await page.route(
    (url) => url.origin === origin && url.pathname === tree,
    async (route) => {
      const request = route.request()
      const headers = await request.allHeaders()
      const mark = headers[markHeader]
      if (mark === undefined) return route.fallback()
      if (active && request.method() === 'GET' && headers['x-tenant-id'] === active.tenant) {
        active.marked.set(request, mark)
      }
      // 关联标记仅用于浏览器记账，由现有 context 同源守卫继续处理原请求。
      delete headers[markHeader]
      await route.fallback({ headers })
    },
  )
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (!active || url.origin !== origin) return
    if (request.method() === 'GET' && url.pathname === tree) active.reads.add(request)
    if (request.method() === 'DELETE' && url.pathname.startsWith(`${menus}/`)) {
      active.writes.push(request)
    }
  })

  async function inspect(tenant: string, id: string, action: () => Promise<Deletion>) {
    if (active) throw new Error('前一菜单删除取消窗口仍在运行')
    await page.evaluate(async (owner) => {
      const path = '/src/shared/query/client.ts'
      const module: QueryModule = await import(path)
      window.menuTenantReadProbe.arm(module, owner)
    }, tenant)
    const tracked: DeleteWindow = { tenant, writes: [], reads: new Set(), marked: new Map() }
    active = tracked
    let result: Deletion
    let proofs: ReadProof[]
    try {
      result = await action()
    } finally {
      active = undefined
      proofs = await page.evaluate(() => window.menuTenantReadProbe.finish())
    }
    const replacement = result.refresh.request()
    const aborted = [...tracked.reads].find(
      (request) => request.failure()?.errorText === 'net::ERR_ABORTED',
    )
    if (!aborted) return
    if (
      tracked.reads.size !== 2 ||
      tracked.writes.length !== 1 ||
      tracked.marked.size !== 2 ||
      proofs.length !== 2 ||
      aborted === replacement ||
      replacement.failure() ||
      !tracked.reads.has(replacement) ||
      tracked.writes[0] !== result.removed.request() ||
      result.removed.status() !== 200 ||
      new URL(result.removed.url()).pathname !== `${menus}/${id}` ||
      result.refresh.status() !== 200 ||
      [aborted, replacement, result.removed.request()].some(
        (request) => request.headers()['x-tenant-id'] !== tenant,
      )
    )
      return

    const earlier = proofs.find(({ mark }) => mark === tracked.marked.get(aborted))
    const later = proofs.find(({ mark }) => mark === tracked.marked.get(replacement))
    const { at, cause } = earlier?.aborts[0] ?? {}
    const success = later?.response
    const replacementId = result.refresh.headers()['x-request-id'] ?? ''
    if (
      !earlier ||
      !later ||
      !cause ||
      at === undefined ||
      !success ||
      earlier.aborts.length !== 1 ||
      earlier.response ||
      later.aborts.length !== 0 ||
      earlier.start >= at ||
      later.start <= at ||
      success.at <= later.start ||
      cause.tenant !== tenant ||
      cause.epoch !== earlier.epoch ||
      success.status !== 200 ||
      !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(replacementId) ||
      success.requestId !== replacementId ||
      (cause.kind === 'session-scope'
        ? later.epoch <= earlier.epoch
        : later.epoch !== earlier.epoch)
    )
      return
    accepted.add(aborted)
    evidence.push({
      tenant: tenant === 'system' ? 'system' : 'owner',
      deletedId: id,
      cause: cause.kind,
      abortedReadId: earlier.mark,
      beforeEpoch: earlier.epoch,
      afterEpoch: later.epoch,
      replacementId,
    })
  }
  return { inspect, accepts: (request: Request) => accepted.has(request), evidence }
}

export function reconcileAborts(
  diagnostics: { requestFailures: string[] },
  failures: NavigationFailures,
  confirmedDelete: (request: Request) => boolean,
) {
  const navigation = []
  for (const [request, { index, departure }] of [...failures].reverse()) {
    if (request.failure()?.errorText !== 'net::ERR_ABORTED') continue
    if (departure?.arrived) {
      navigation.push({
        tenant: departure.tenant === 'system' ? 'system' : 'owner',
        source: departure.source,
        destination: departure.destination,
        path: new URL(request.url()).pathname,
      })
    } else if (!confirmedDelete(request)) continue
    diagnostics.requestFailures.splice(index, 1)
  }
  return navigation.reverse()
}
