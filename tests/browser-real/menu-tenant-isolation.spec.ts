import { expect } from '@playwright/test'
import type { SessionContext } from '@/features/session/contracts'
import { readManagedJson } from '../../scripts/application-config-files.ts'
import { loadRealBrowserEnvironment } from '../../scripts/real-browser-environment.ts'
import { toolObject } from '../../scripts/tool-inputs.ts'
import { expectCleanDiagnostics } from '../browser/support/diagnostics'
import { test } from './fixture'
import { observeMenuDeletion, reconcileAborts } from './menu-tenant-isolation-cancellation'
import {
  changeBinding,
  createMenu,
  createPermission,
  findNode,
  menuPage,
  menus,
  namedRow,
  observeMenuDeparture,
  openPage,
  permissionLabel,
  permissionPage,
  permissions,
  readTrees,
  removeNode,
  type Records,
} from './menu-tenant-isolation-support'
import { isolatedOrigin } from './network'
import { changeInitialPassword } from './password-lifecycle-support'
import { observeRequestBudget } from './request-budget'
import { logout } from './session-identities'
import {
  credentials,
  expectSuccessfulResponse,
  isolatedName,
  login,
  waitForApiResponse,
} from './support'

const sidecar = 'menu-tenant-owner.json'
const requiredPermissions = [
  'system:menu:list',
  'system:menu:add',
  'system:menu:edit',
  'system:menu:remove',
  'system:perm:list',
  'system:perm:add',
  'system:perm:remove',
]

type Identity = typeof credentials

function configuredIdentity(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value === value.trim()
}

function loadOwner(runtimeDir: string, scopeId: string) {
  const file = readManagedJson(runtimeDir, sidecar, '菜单双租户私有身份')
  if (!file) return null
  const value = toolObject(
    file.value,
    ['scopeId', 'tenantId', 'username', 'password', 'initialPassword', 'captchaCode'],
    '菜单双租户私有身份',
  )
  const { tenantId, username, password, initialPassword, captchaCode } = value
  if (
    value.scopeId !== scopeId ||
    !configuredIdentity(tenantId) ||
    tenantId.toLowerCase() === 'system' ||
    !configuredIdentity(username) ||
    typeof password !== 'string' ||
    !password.trim() ||
    (initialPassword !== undefined &&
      (typeof initialPassword !== 'string' ||
        !initialPassword.trim() ||
        initialPassword === password)) ||
    (captchaCode !== undefined && typeof captchaCode !== 'string')
  ) {
    throw new Error('菜单双租户私有身份的 scopeId、身份或密码字段无效')
  }
  const identity: Identity = {
    tenantId,
    username,
    password,
    captchaCode: captchaCode ?? credentials.captchaCode,
  }
  return { identity, initialPassword }
}

test.describe.configure({ retries: 0 })
// 避免 Playwright trace 保存真实登录与可选改密动作的表单值。
test.use({ trace: 'off' })

test('真实菜单绑定刷新与双租户权限标签隔离', async ({ page, baseURL }, info) => {
  const environment = loadRealBrowserEnvironment()
  const isolated =
    environment.fixture === 'core' && environment.serverMode === 'dev' && !environment.restore
  test.skip(!isolated, '仅用于隔离的真实 dev/core 菜单夹具')
  const owner = loadOwner(environment.runtimeDir, environment.scopeId)
  if (!owner) {
    test.skip(true, '本轮隔离环境未登记菜单双租户 owner 私有身份')
    return
  }
  test.setTimeout(480_000)
  expect(environment.runId).toBeTruthy()
  expect(credentials.tenantId).toBe('system')
  const origin = isolatedOrigin(baseURL)
  const ownerTenant = owner.identity.tenantId
  const systemState: Records = { tenant: 'system', permissions: [], deleted: [] }
  const ownerState: Records = { tenant: ownerTenant, permissions: [], deleted: [] }
  const { diagnostics, navigate, failures: aborts } = observeMenuDeparture(page, origin)
  const menuDeletion = await observeMenuDeletion(page, origin)
  const budget = observeRequestBudget(page)
  const name = isolatedName('菜单双租户验收')
  const sharedCode = isolatedName('menu:tenant-check:shared')
  const freshCode = isolatedName('menu:tenant-check:updated')
  const testPermission = (item: { code?: string | null }) =>
    item.code === sharedCode || item.code === freshCode
  const sequence: string[] = []
  const requests: {
    method: string
    path: string
    status: number
    tenant?: string
    requestId?: string
  }[] = []
  page.on('response', (response) => {
    const request = response.request()
    const { origin: requestOrigin, pathname: path } = new URL(request.url())
    const auth = path === '/api/v1/auth/login' || path === '/api/v1/auth/logout'
    const resource = [menus, permissions].some(
      (base) => path === base || path.startsWith(`${base}/`),
    )
    if (requestOrigin !== origin || (!auth && !resource)) return
    requests.push({
      method: request.method(),
      path,
      status: response.status(),
      tenant: request.headers()['x-tenant-id'],
      requestId: response.headers()['x-request-id'],
    })
  })
  const failures: unknown[] = []
  let active: string | undefined
  let uncertainSession = false
  const open = (path: typeof menuPage | typeof permissionPage) =>
    navigate(active, path, () => openPage(page, path))
  const currentTrees = (state: Records) => readTrees(page, state.tenant, () => open(menuPage))

  async function signIn(identity: Identity) {
    await budget.beforePageBootstrap()
    uncertainSession = true
    const [response] = await Promise.all([
      waitForApiResponse(page, 'POST', '/api/v1/auth/login'),
      login(page, identity),
    ])
    await expectSuccessfulResponse(response)
    const { data }: { data: { session_context: SessionContext } } = await response.json()
    const session = data.session_context
    expect(session.user.tenant_id).toBe(identity.tenantId)
    expect(session.user.username === identity.username, '登录会话必须属于登记的身份').toBe(true)
    expect(session.password_change_required).toBe(false)
    expect(session.is_super_admin).toBe(identity.tenantId === 'system')
    if (identity.tenantId === ownerTenant) {
      expect(session.roles).toContain('tenant_admin')
      expect(session.permissions).toEqual(expect.arrayContaining(requiredPermissions))
    }
    active = identity.tenantId
    uncertainSession = false
  }

  async function signOut() {
    uncertainSession = true
    await navigate(active, '/login', () => logout(page))
    active = undefined
    uncertainSession = false
  }

  async function addPermission(state: Records, label: string, code: string) {
    await budget.beforeAuthorizationChange()
    await open(permissionPage)
    return createPermission(page, state, label, code)
  }

  async function addMenu(state: Records, permission: Records['permissions'][number]) {
    await budget.beforeAuthorizationChange()
    await open(menuPage)
    return createMenu(page, state, name, permission)
  }

  async function clean(state: Records, identity: Identity) {
    if (state.pending) throw new Error(`租户 ${state.tenant} 有未核对的写入：${state.pending}`)
    if (!state.menu && state.permissions.length === 0) return
    if (uncertainSession) throw new Error(`会话状态待核对，暂留租户 ${state.tenant} 本次登记项`)
    if (active !== state.tenant) {
      if (active) await signOut()
      await signIn(identity)
    }
    const menu = state.menu
    if (menu) {
      await budget.beforeCleanup()
      await open(menuPage)
      await removeNode(page, state, menu, 'menu', (remove) =>
        menuDeletion.inspect(state.tenant, menu.id, remove),
      )
    }
    await open(permissionPage)
    for (const permission of state.permissions) {
      await budget.beforeCleanup()
      await removeNode(page, state, permission, 'permission')
    }
  }

  try {
    await signIn(credentials)
    sequence.push(systemState.tenant)
    const before = await currentTrees(systemState)
    expect(findNode(before.menus, (item) => item.name === name)).toBeUndefined()
    expect(findNode(before.permissions, testPermission)).toBeUndefined()
    const original = await addPermission(systemState, `${name}-系统原权限`, sharedCode)
    const updated = await addPermission(systemState, `${name}-系统更新权限`, freshCode)
    const systemMenu = await addMenu(systemState, original)
    await budget.beforeAuthorizationChange()
    await changeBinding(page, systemState, systemMenu, updated)

    await signOut()
    if (owner.initialPassword !== undefined) {
      await changeInitialPassword(page.context(), owner.identity, budget, owner.initialPassword)
    }
    await signIn(owner.identity)
    sequence.push(ownerTenant)
    const ownerBefore = await currentTrees(ownerState)
    expect(
      findNode(ownerBefore.menus, (item) => item.id === systemMenu.id || item.name === name),
    ).toBeUndefined()
    expect(
      findNode(ownerBefore.permissions, (item) => item.id === updated.id || testPermission(item)),
    ).toBeUndefined()
    await expect(namedRow(page, name, 'menu')).toHaveCount(0)
    const ownPermission = await addPermission(ownerState, `${name}-原有租户权限`, sharedCode)
    const ownMenu = await addMenu(ownerState, ownPermission)
    expect(ownMenu.id).not.toBe(systemMenu.id)
    expect(ownPermission.id).not.toBe(original.id)
    await expect(namedRow(page, name, 'menu')).not.toContainText(updated.name)

    await signOut()
    await signIn(credentials)
    sequence.push(systemState.tenant)
    const returned = await currentTrees(systemState)
    expect(findNode(returned.menus, (item) => item.name === name)).toMatchObject({
      id: systemMenu.id,
      perm_id: updated.id,
    })
    expect(findNode(returned.permissions, (item) => item.id === updated.id)).toMatchObject({
      name: updated.name,
      code: freshCode,
    })
    expect(findNode(returned.menus, (item) => item.id === ownMenu.id)).toBeUndefined()
    expect(findNode(returned.permissions, (item) => item.id === ownPermission.id)).toBeUndefined()
    const row = namedRow(page, name, 'menu')
    await expect(row.getByRole('cell').nth(3)).toHaveText(permissionLabel(updated))
    await expect(row).not.toContainText(ownPermission.name)
  } catch (error) {
    failures.push(error)
  } finally {
    const cleanup = [
      () => clean(systemState, credentials),
      () => clean(ownerState, owner.identity),
      async () => {
        if (active && !uncertainSession) await signOut()
      },
    ]
    for (const step of cleanup) {
      try {
        await step()
      } catch (error) {
        failures.push(error)
      }
    }
    const cancelledOnNavigation = reconcileAborts(diagnostics, aborts, menuDeletion.accepts)
    await expectCleanDiagnostics(page, diagnostics).catch((error: unknown) => failures.push(error))
    const evidence = {
      scopeId: environment.scopeId,
      runId: environment.runId,
      origin,
      sequence,
      requests,
      system: systemState,
      owner: ownerState,
      uncertainSession,
      cancelledOnNavigation,
      cancelledOnDeletion: menuDeletion.evidence,
    }
    await info.attach('menu-tenant-evidence', {
      body: JSON.stringify(evidence, null, 2),
      contentType: 'application/json',
    })
  }
  if (failures.length) throw new AggregateError(failures, '真实菜单验收或隔离记录清理失败')
  expect(systemState.deleted).toHaveLength(3)
  expect(ownerState.deleted).toHaveLength(2)
})
