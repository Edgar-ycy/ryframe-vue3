import { expect, type Locator, type Page, type Request, type Response } from '@playwright/test'
import type { MenuRecord, MenuTreeNode } from '@/api/modules/menu'
import type { PermissionRecord, PermissionTreeNode } from '@/api/modules/permission'
import { observeDiagnostics } from '../browser/support/diagnostics'
import { act, expectSuccessfulResponse, waitForApiResponse } from './support'

export const menus = '/api/v1/system/menus'
export const permissions = '/api/v1/system/perms'
export const menuPage = '/system/menu'
export const permissionPage = '/system/permission'

export type Records = {
  tenant: string
  permissions: PermissionRecord[]
  menu?: MenuRecord
  pending?: string
  deleted: string[]
}

export function findNode<T extends { children?: T[] | null }>(
  nodes: T[],
  predicate: (node: T) => boolean,
): T | undefined {
  for (const node of nodes) {
    if (predicate(node)) return node
    const nested = findNode(node.children ?? [], predicate)
    if (nested) return nested
  }
}

async function dataInTenant<T>(response: Response, tenant: string): Promise<T> {
  await expectSuccessfulResponse(response)
  expect(response.request().headers()['x-tenant-id']).toBe(tenant)
  const body: { code: number; data: T } = await response.json()
  expect(body.code).toBe(200)
  return body.data
}

export async function openPage(page: Page, pathname: typeof menuPage | typeof permissionPage) {
  if (new URL(page.url()).pathname === pathname) return
  const sidebar = page.locator('.sidebar-container')
  const name = pathname === menuPage ? '菜单管理' : '权限管理'
  const item = sidebar.getByRole('menuitem', { name, exact: true })
  if (!(await item.isVisible())) await sidebar.getByText('系统管理', { exact: true }).click()
  await item.click()
  await expect(page).toHaveURL((url) => url.pathname === pathname)
}

type Departure = { tenant: string; source: string; destination: string; arrived: boolean }
export type NavigationFailures = Map<Request, { index: number; departure?: Departure }>

export function observeMenuDeparture(page: Page, origin: string) {
  const pending = new Map<Request, string>()
  const leaving = new WeakMap<Request, Departure>()
  const failures: NavigationFailures = new Map()
  let departure: Departure | undefined
  function bind(request: Request, source: string) {
    if (departure?.source === source && request.headers()['x-tenant-id'] === departure.tenant) {
      leaving.set(request, departure)
    }
  }
  // 先完整保留原诊断，实际到达目的页或取得精确删除替换证据后再核销。
  const diagnostics = observeDiagnostics(page, (request) => {
    failures.set(request, {
      index: diagnostics.requestFailures.length,
      departure: leaving.get(request),
    })
    return false
  })
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (request.method() !== 'GET' || url.origin !== origin) return
    const source = new URL(page.url())
    const inMenu =
      source.pathname === menuPage &&
      [`${menus}/tree`, `${permissions}/tree`].includes(url.pathname)
    const inHome =
      source.pathname === '/index' && url.pathname === '/api/v1/monitor/overview/trends'
    if ((!inMenu && !inHome) || source.origin !== origin || request.frame() !== page.mainFrame())
      return
    pending.set(request, source.pathname)
    bind(request, source.pathname)
  })
  function finish(request: Request) {
    pending.delete(request)
    leaving.delete(request)
  }
  page.on('requestfinished', finish)
  page.on('requestfailed', finish)

  async function navigate(
    tenant: string | undefined,
    destination: string,
    action: () => Promise<void>,
  ) {
    const source = new URL(page.url()).pathname
    const allowed =
      (source === menuPage && destination !== menuPage) ||
      (source === '/index' && destination === menuPage)
    if (!tenant || !allowed) return action()
    const proof = { tenant, source, destination, arrived: false }
    departure = proof
    for (const [request, sourcePage] of pending) bind(request, sourcePage)
    try {
      await action()
      const actual = new URL(page.url())
      proof.arrived = actual.origin === origin && actual.pathname === destination
    } finally {
      departure = undefined
    }
  }
  return { diagnostics, navigate, failures }
}

export function namedRow(page: Page, name: string, kind: 'menu' | 'permission') {
  const selector =
    kind === 'menu' ? '.page-container .el-table__body tr' : '.permission-table .el-table__body tr'
  return page.locator(selector).filter({ has: page.getByRole('cell', { name, exact: true }) })
}

export function permissionLabel(permission: PermissionRecord) {
  return `${permission.name} (${permission.code})`
}

function waitForTree<T>(
  page: Page,
  base: string,
  tenant: string,
  accepted: (nodes: T[]) => boolean,
) {
  return page.waitForResponse(async (response) => {
    const request = response.request()
    const path = new URL(response.url()).pathname
    if (!response.ok() || request.method() !== 'GET' || path !== `${base}/tree`) return false
    if (request.headers()['x-tenant-id'] !== tenant) return false
    const body: { data: T[] } = await response.json()
    return Array.isArray(body.data) && accepted(body.data)
  })
}

async function choosePermission(page: Page, dialog: Locator, permission: PermissionRecord) {
  const field = dialog.locator('.el-form-item').filter({
    has: page.locator('label').filter({ hasText: /^关联权限$/u }),
  })
  await field.getByRole('combobox').click()
  await page.getByRole('option', { name: permissionLabel(permission), exact: true }).click()
}

function saveDialog(page: Page, dialog: Locator, method: 'POST' | 'PUT', path: string) {
  const submit = dialog.getByRole('button', { name: '确定', exact: true })
  return act(page, method, path, () => submit.click())
}

export async function createPermission(page: Page, state: Records, name: string, code: string) {
  await page
    .locator('.card-header .toolbar')
    .getByRole('button', { name: '新增', exact: true })
    .click()
  const dialog = page.getByRole('dialog', { name: '新增权限', exact: true })
  await dialog.getByPlaceholder('请输入权限名称').fill(name)
  await dialog.getByPlaceholder('例如 system:user:list').fill(code)
  state.pending = `POST ${permissions} ${code}`
  const [response, refresh] = await Promise.all([
    saveDialog(page, dialog, 'POST', permissions),
    waitForTree<PermissionTreeNode>(page, permissions, state.tenant, (nodes) =>
      Boolean(findNode(nodes, (item) => item.code === code)),
    ),
  ])
  const node = await dataInTenant<PermissionRecord>(response, state.tenant)
  expect(node).toMatchObject({ id: expect.stringMatching(/^\d+$/u), name, code, perm_type: 'api' })
  const tree = await dataInTenant<PermissionTreeNode[]>(refresh, state.tenant)
  expect(findNode(tree, (item) => item.id === node.id)).toMatchObject({ name, code })
  state.permissions.push(node)
  delete state.pending
  await expect(dialog).toBeHidden()
  return node
}

export async function createMenu(
  page: Page,
  state: Records,
  name: string,
  permission: PermissionRecord,
) {
  await page.locator('.card-header').getByRole('button', { name: '新增', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '新增菜单', exact: true })
  await dialog.getByPlaceholder('请输入菜单名称').fill(name)
  await dialog
    .locator('label.el-radio')
    .filter({ hasText: /^\s*按钮\s*$/u })
    .click()
  await choosePermission(page, dialog, permission)
  state.pending = `POST ${menus} ${name}`
  const [response, refresh] = await Promise.all([
    saveDialog(page, dialog, 'POST', menus),
    waitForTree<MenuTreeNode>(page, menus, state.tenant, (nodes) =>
      Boolean(findNode(nodes, (item) => item.name === name)),
    ),
  ])
  const node = await dataInTenant<MenuRecord>(response, state.tenant)
  expect(node).toMatchObject({
    id: expect.stringMatching(/^\d+$/u),
    name,
    menu_type: 'F',
    perm_id: permission.id,
  })
  expect(node.parent_id ?? null).toBeNull()
  expect(node.route_key ?? null).toBeNull()
  const tree = await dataInTenant<MenuTreeNode[]>(refresh, state.tenant)
  const refreshed = findNode(tree, (item) => item.id === node.id)
  expect(refreshed).toMatchObject({ name, perm_id: permission.id })
  state.menu = node
  delete state.pending
  await expect(dialog).toBeHidden()
  const label = permissionLabel(permission)
  await expect(namedRow(page, name, 'menu').getByRole('cell').nth(3)).toHaveText(label)
  return node
}

export async function changeBinding(
  page: Page,
  state: Records,
  node: MenuRecord,
  next: PermissionRecord,
) {
  const row = namedRow(page, node.name, 'menu')
  await row.getByRole('button', { name: '编辑', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '编辑菜单', exact: true })
  await choosePermission(page, dialog, next)
  const path = `${menus}/${node.id}`
  const refreshed = waitForTree<MenuTreeNode>(
    page,
    menus,
    state.tenant,
    (nodes) => findNode(nodes, (item) => item.id === node.id)?.perm_id === next.id,
  )
  state.pending = `PUT ${path}`
  const saved = saveDialog(page, dialog, 'PUT', path)
  const [put, get] = await Promise.all([saved, refreshed])
  expect(put.request().postDataJSON()).toMatchObject({
    name: node.name,
    menu_type: 'F',
    perm_id: next.id,
  })
  const updated = await dataInTenant<MenuRecord>(put, state.tenant)
  const binding = { id: node.id, perm_id: next.id }
  expect(updated).toMatchObject(binding)
  const tree = await dataInTenant<MenuTreeNode[]>(get, state.tenant)
  expect(findNode(tree, (item) => item.id === node.id)).toMatchObject(binding)
  state.menu = updated
  delete state.pending
  await expect(dialog).toBeHidden()
  await expect(row.getByRole('cell').nth(3)).toHaveText(permissionLabel(next))
}

export async function readTrees(page: Page, tenant: string, navigate: () => Promise<void>) {
  const [menu, permission] = await Promise.all([
    waitForApiResponse(page, 'GET', `${menus}/tree`),
    waitForApiResponse(page, 'GET', `${permissions}/tree`),
    navigate(),
  ])
  return {
    menus: await dataInTenant<MenuTreeNode[]>(menu, tenant),
    permissions: await dataInTenant<PermissionTreeNode[]>(permission, tenant),
  }
}

export async function removeNode(
  page: Page,
  state: Records,
  node: MenuRecord | PermissionRecord,
  kind: 'menu' | 'permission',
  observe?: (remove: () => Promise<{ removed: Response; refresh: Response }>) => Promise<void>,
) {
  const base = kind === 'menu' ? menus : permissions
  const row = namedRow(page, node.name, kind)
  await expect(row).toHaveCount(1)
  await row.getByRole('button', { name: '删除', exact: true }).click()
  const confirm = page.locator('.el-message-box')
  await expect(confirm).toContainText(node.name)
  const path = `${base}/${node.id}`
  async function remove() {
    state.pending = `DELETE ${path}`
    const [removed, refresh] = await Promise.all([
      act(page, 'DELETE', path, () =>
        confirm.getByRole('button', { name: '确认删除', exact: true }).click(),
      ),
      waitForApiResponse(page, 'GET', `${base}/tree`),
    ])
    await dataInTenant<null>(removed, state.tenant)
    type TreeIdentity = { id: string; children?: TreeIdentity[] | null }
    const tree = await dataInTenant<TreeIdentity[]>(refresh, state.tenant)
    expect(findNode(tree, (item) => item.id === node.id)).toBeUndefined()
    state.deleted.push(node.id)
    delete state.pending
    await expect(row).toHaveCount(0)
    return { removed, refresh }
  }
  await (observe ? observe(remove) : remove())
}
