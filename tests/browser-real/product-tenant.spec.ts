import { test } from './fixture'
import { expect } from '@playwright/test'
import type { ProductChangePreview, TenantProductContext } from '@/api/modules/productPlan'
import { act, credentials, isolatedName, login, waitForApiResponse } from './support'
import { createPublishedPlan, createTenantWithPlan, openTenantDetails } from './tenant-support'
import { observeRequestBudget } from './request-budget'
import { changeInitialPassword } from './password-lifecycle-support'
import { expectCleanDiagnostics, observeDiagnostics } from '../browser/support/diagnostics'
import { expectNoSeriousAccessibilityViolations } from '../browser/support/accessibility'

type CatalogCapability = Readonly<{
  capability_code: string
  entitled: boolean
  enabled: boolean
}>

function expectDisabledCapabilityCatalog(context: { capabilities: CatalogCapability[] }) {
  // 空能力套餐仍返回完整能力目录，只是全部未授权、未启用。
  expect(
    [...context.capabilities]
      .map((item) => [item.capability_code, item.entitled, item.enabled] as const)
      .sort(([left], [right]) => (left < right ? -1 : 1)),
  ).toEqual([
    ['system.message', false, false],
    ['system.notice', false, false],
  ])
}

test('空能力套餐仍可发布、分配并开通带配额的租户', async ({
  page,
  newClientContext,
  clientAddress,
}, info) => {
  const diagnostics = observeDiagnostics(page)
  const budget = observeRequestBudget(page)
  await login(page)
  // 两份独立套餐都使用 v1。仅重选原套餐不会改变租户运行时版本。
  const target = await createPublishedPlan(
    page,
    { planKey: isolatedName('target'), planName: isolatedName('目标套餐') },
    budget.beforeProvisioning,
  )
  const { tenant, planName, planKey } = await createTenantWithPlan(
    page,
    'shared-control',
    undefined,
    budget.beforeProvisioning,
  )
  await openTenantDetails(page, tenant)
  const quota = page.getByRole('region', { name: '配额配置', exact: true })
  for (const [label, value] of [
    ['最大用户数', '12'],
    ['最大角色数', '8'],
  ]) {
    await expect(
      quota.locator('.details-grid > div').filter({ hasText: label }).locator('dd'),
    ).toHaveText(value)
  }
  await expectNoSeriousAccessibilityViolations(page, '真实租户创建后容量页')
  const contextPath = `/api/v1/platform/tenants/${tenant}/product-context`
  const context = await act(page, 'GET', contextPath, () =>
    page.getByRole('tab', { name: '套餐与能力', exact: true }).click(),
  )
  const previous: TenantProductContext = (await context.json()).data
  expect(previous).toMatchObject({
    tenant_id: tenant,
    plan_name: planName,
    plan_key: planKey,
    plan_version: 1,
    overrides: [],
  })
  expect(previous.plan_version_id).toMatch(/^[1-9]\d*$/u)
  expectDisabledCapabilityCatalog(previous)
  const previousEpoch: string = previous.runtime_epoch

  const ownerContext = await newClientContext(clientAddress.replace('198.18.', '198.19.'))
  try {
    const ownerIdentity = {
      ...credentials,
      tenantId: tenant,
      username: 'owner',
      password: 'Valid!OwnerChanged123',
    }
    await changeInitialPassword(ownerContext, ownerIdentity, undefined, 'Valid!Owner123')
    const owner = await ownerContext.newPage()
    const ownerLogin = waitForApiResponse(owner, 'POST', '/api/v1/auth/login')
    await login(owner, ownerIdentity)
    const session = (await (await ownerLogin).json()).data.session_context
    expect(session).toMatchObject({
      user: { tenant_id: tenant, username: 'owner' },
      business_data: { state: 'active' },
      capabilities: [],
    })
    expect(session.roles.length).toBeGreaterThan(0)
    expect(session.permissions.length).toBeGreaterThan(0)
  } finally {
    await ownerContext.close()
  }
  await budget.beforeProvisioning()
  await page.getByRole('button', { name: '变更套餐与能力', exact: true }).click()
  const change = page.getByRole('dialog', { name: '变更套餐与能力', exact: true })
  await change.getByRole('combobox', { name: '套餐', exact: true }).click()
  await page
    .getByRole('option', { name: `${target.planName} (${target.planKey})`, exact: true })
    .click()
  await change
    .locator('.el-select')
    .filter({
      has: page.getByRole('combobox', { name: '目标套餐版本', exact: true }),
    })
    .click()
  await page.getByRole('option', { name: '版本号 1', exact: true }).click()
  const previewed = await act(
    page,
    'POST',
    `/api/v1/platform/tenants/${tenant}/product-change-previews`,
    () => change.getByRole('button', { name: '生成预览', exact: true }).click(),
  )
  const preview: ProductChangePreview = (await previewed.json()).data
  expect(preview.tenant_id).toBe(tenant)
  expect(preview.runtime_epoch).toBe(previousEpoch)
  expect(preview.current).toEqual(previous)
  const replacement = {
    tenant_id: tenant,
    plan_name: target.planName,
    plan_key: target.planKey,
    plan_version: 1,
    overrides: [],
  }
  expect(preview.target).toMatchObject(replacement)
  expectDisabledCapabilityCatalog(preview.target)
  const targetId = preview.target.plan_version_id
  expect(targetId).toMatch(/^[1-9]\d*$/u)
  expect(targetId).not.toBe(previous.plan_version_id)
  const selection = { plan_version_id: targetId, overrides: [] }
  expect(previewed.request().postDataJSON()).toEqual(selection)
  expect(preview.plan_hash).toBeTruthy()
  const [refreshed, applied] = await Promise.all([
    waitForApiResponse(page, 'GET', contextPath),
    act(page, 'POST', `/api/v1/platform/tenants/${tenant}/product-changes`, () =>
      change.getByRole('button', { name: '应用变更', exact: true }).click(),
    ),
  ])
  expect(applied.request().postDataJSON()).toEqual({
    ...selection,
    preview_runtime_epoch: previousEpoch,
    plan_hash: preview.plan_hash,
  })
  const current: TenantProductContext = (await applied.json()).data
  expect(current).toMatchObject({ ...replacement, plan_version_id: targetId })
  expect(current.plan_name).not.toBe(previous.plan_name)
  expect(refreshed.status()).toBe(200)
  expect((await refreshed.json()).data).toEqual(current)
  expectDisabledCapabilityCatalog(current)
  expect(BigInt(current.runtime_epoch)).toBeGreaterThan(BigInt(previousEpoch))
  await expect(change).not.toBeVisible()
  await expectCleanDiagnostics(page, diagnostics)
  info.annotations.push({ type: 'restore-scenario', description: 'tenant' })
})
