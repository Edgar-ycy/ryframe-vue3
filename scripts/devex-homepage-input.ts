import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isolatedOrigin } from '../tests/browser-real/network.ts'
import { captureSourceInventory, exactObject, localSourceFile } from './build-source-inventory.ts'
import { checkApplicationPath } from './application-config-paths.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const kind = 'ryframe-devex-homepage'

export interface HomepageIdentity {
  tenant_id: string
  username: string
  password: string
  client_address: string
}

export interface HomepageInput {
  format_version: 1
  kind: typeof kind
  cache: 'cold' | 'warm'
  frontend_url: string
  timeout_ms: number
  visitor_interval_ms: number
  identities: HomepageIdentity[]
  artifacts: string
  runner_frontend_fingerprint: string
}

interface HomepageSelection {
  workflow: string
  count: number
  identity_pool: string
  roles_sha256: string
  permissions_sha256: string
  tenant_distribution: Record<string, number>
  slots: { tenant_slot: string; user_slot: string; client_address: string }[]
}

export function fail(code: string): never {
  throw new Error(code)
}

const fingerprint = (directory: string) =>
  captureSourceInventory(directory).source.worktree_fingerprint

function validateSelection(receipt: unknown, identities: readonly HomepageIdentity[]) {
  exactObject(receipt, ['format_version', 'suite', 'selections'], 'homepage_selection_fields')
  const selections = receipt.selections as HomepageSelection[] | undefined
  const selection = selections?.[0]
  if (receipt.format_version !== 1 || receipt.suite !== 'homepage' || selections?.length !== 1)
    fail('homepage_selection_binding')
  exactObject(
    selection,
    [
      'identity_pool',
      'count',
      'tenant_distribution',
      'roles_sha256',
      'permissions_sha256',
      'slots',
      'workflow',
    ],
    'homepage_selection_fields',
  )
  if (
    selection.workflow !== 'homepage' ||
    selection.count !== identities.length ||
    selection.slots?.length !== identities.length ||
    !/^[a-z][a-z0-9-]{0,63}$/u.test(selection.identity_pool) ||
    !/^[a-f0-9]{64}$/u.test(selection.roles_sha256) ||
    !/^[a-f0-9]{64}$/u.test(selection.permissions_sha256)
  )
    fail('homepage_selection_binding')
  const users = new Set<string>()
  const tenants = new Map<string, string>()
  const reverse = new Map<string, string>()
  const distribution: Record<string, number> = Object.create(null)
  for (const [index, slot] of selection.slots.entries()) {
    exactObject(slot, ['tenant_slot', 'user_slot', 'client_address'], 'homepage_slot_fields')
    if (
      ![slot.tenant_slot, slot.user_slot].every((value) => /^[a-z][a-z0-9-]{0,63}$/u.test(value)) ||
      users.has(slot.user_slot)
    )
      fail('homepage_slot_binding')
    const tenant = identities[index]?.tenant_id
    if (
      (tenants.has(slot.tenant_slot) && tenants.get(slot.tenant_slot) !== tenant) ||
      (reverse.has(tenant) && reverse.get(tenant) !== slot.tenant_slot)
    )
      fail('homepage_slot_binding')
    users.add(slot.user_slot)
    tenants.set(slot.tenant_slot, tenant)
    reverse.set(tenant, slot.tenant_slot)
    distribution[slot.tenant_slot] = (distribution[slot.tenant_slot] ?? 0) + 1
  }
  exactObject(selection.tenant_distribution, Object.keys(distribution), 'homepage_distribution')
  if (
    Object.entries(distribution).some(
      ([key, count]) => selection.tenant_distribution[key] !== count,
    )
  )
    fail('homepage_distribution')
  return selection
}

/** stdin 是唯一输入；产物目录与身份选择收据由后端控制器预先建立。 */
export function validateHomepageInput(payload: unknown, directory = root): () => void {
  exactObject(
    payload,
    [
      'format_version',
      'kind',
      'cache',
      'frontend_url',
      'timeout_ms',
      'visitor_interval_ms',
      'identities',
      'artifacts',
      'runner_frontend_fingerprint',
    ],
    'homepage_input_fields',
  )
  const value = payload as HomepageInput
  if (value.format_version !== 1 || value.kind !== kind || !['cold', 'warm'].includes(value.cache))
    fail('homepage_input_version_or_cache')
  const origin = isolatedOrigin(value.frontend_url)
  if (value.frontend_url !== origin || !new URL(origin).port) fail('homepage_origin_binding')
  if (!Number.isSafeInteger(value.timeout_ms) || value.timeout_ms < 1 || value.timeout_ms > 300_000)
    fail('homepage_timeout')
  if (
    !Number.isSafeInteger(value.visitor_interval_ms) ||
    value.visitor_interval_ms < 0 ||
    value.visitor_interval_ms > 60_000
  )
    fail('homepage_interval')
  if (
    !Array.isArray(value.identities) ||
    !value.identities.length ||
    value.identities.length > 10_000
  )
    fail('homepage_identities')
  if (typeof value.artifacts !== 'string' || !path.isAbsolute(value.artifacts))
    fail('homepage_artifacts')
  checkApplicationPath(value.artifacts, { directory: true, label: '首页测量产物目录' })
  const receiptPath = localSourceFile(
    value.artifacts,
    'identity-selection.json',
    'homepage_selection_path',
  )
  if (fs.statSync(receiptPath).size > 4 * 1024 * 1024) fail('homepage_selection_size')
  const receiptBytes = fs.readFileSync(receiptPath)
  const receipt: unknown = JSON.parse(receiptBytes.toString('utf8'))
  const selection = validateSelection(receipt, value.identities)
  const subjects = new Set<string>()
  const addresses = new Set<string>()
  for (const [index, identity] of value.identities.entries()) {
    exactObject(
      identity,
      ['tenant_id', 'username', 'password', 'client_address'],
      'homepage_identity_fields',
    )
    if (
      typeof identity.tenant_id !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,64}$/u.test(identity.tenant_id) ||
      typeof identity.username !== 'string' ||
      !identity.username.trim() ||
      identity.username.length > 64 ||
      typeof identity.password !== 'string' ||
      !identity.password ||
      identity.password.length > 4096 ||
      !/^198\.(18|19)\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/u.test(identity.client_address) ||
      identity.client_address.split('.').some((part) => Number(part) > 255) ||
      identity.client_address !== selection.slots[index].client_address
    )
      fail('homepage_identity_binding')
    const subject = JSON.stringify([identity.tenant_id, identity.username.trim().toLowerCase()])
    if (subjects.has(subject) || addresses.has(identity.client_address))
      fail('homepage_identity_duplicate')
    subjects.add(subject)
    addresses.add(identity.client_address)
  }
  if (
    !/^sha256:[a-f0-9]{64}$/u.test(value.runner_frontend_fingerprint) ||
    fingerprint(directory) !== value.runner_frontend_fingerprint
  )
    fail('homepage_runner_binding')
  return () => {
    checkApplicationPath(value.artifacts, { directory: true, label: '首页测量产物目录' })
    const current = localSourceFile(
      value.artifacts,
      'identity-selection.json',
      'homepage_selection_changed',
    )
    if (
      !fs.readFileSync(current).equals(receiptBytes) ||
      fingerprint(directory) !== value.runner_frontend_fingerprint
    )
      fail('homepage_binding_changed')
  }
}
