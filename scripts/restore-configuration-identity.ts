import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parseApplicationToml } from './application-config-toml.ts'
import { canonicalDigest, exactObject } from './build-source-inventory.ts'
import type { configurationLineage } from './restore-configuration-check.ts'
import {
  directory,
  fields,
  requireInput,
  type RestoreInputs,
} from './restore-configuration-files.ts'
import { registeredDocumentDescriptor } from './restore-proof-bindings.ts'

type Lineage = ReturnType<typeof configurationLineage>
const equal = (a: unknown, b: unknown) => requireInput(isDeepStrictEqual(a, b))
const actorFields = ['tenant_id', 'username', 'password'] as const

function activated(
  files: RestoreInputs,
  proof: unknown[],
  store: string,
  index: number,
  planHash: string,
  scope: string,
  identity: Record<string, unknown>,
  credentials: unknown,
) {
  const prefix = path.join(store, 'activation-' + String(index).padStart(2, '0'))
  const [intent, confirmed, completed] = ['intent', 'confirmed', 'completed'].map((name, offset) =>
    files.json(proof[3 * index + offset], store, prefix + '.' + name + '.json'),
  )
  const subject = intent.subject_id
  requireInput(
    typeof subject === 'string' &&
      /^[1-9]\d{0,18}$/u.test(subject) &&
      BigInt(subject) <= 9223372036854775807n,
  )
  equal(intent, {
    format_version: 1,
    kind: 'dataset-password-intent',
    plan_sha256: planHash,
    scope_id: scope,
    tenant_id: identity.tenant_id,
    username: identity.username,
    subject_id: subject,
    administrator_credentials: credentials,
    operation: 'put_auth_profile_password',
  })
  const intent_sha256 = canonicalDigest(intent)
  equal(confirmed, {
    format_version: 1,
    kind: 'dataset-password-confirmed',
    intent_sha256,
    subject_id: subject,
  })
  equal(completed, {
    format_version: 1,
    kind: 'dataset-password-activated',
    intent_sha256,
    confirmed_sha256: canonicalDigest(confirmed),
    subject_id: subject,
  })
}

function currentPassword(
  files: RestoreInputs,
  root: string,
  binding: unknown,
  admin: Record<string, unknown>,
) {
  const descriptor = registeredDocumentDescriptor(binding, '已激活凭据')
  requireInput(descriptor.path.endsWith('.toml') && descriptor.bytes <= 64 * 1024)
  const bytes = files.bytes(descriptor, root)
  const table = parseApplicationToml(
    new TextDecoder('utf-8', { fatal: true }).decode(bytes),
    '当前管理员',
  )
  exactObject(table, ['administrator'], '当前管理员')
  const account = table.administrator
  exactObject(account, actorFields, '当前管理员')
  requireInput(account.tenant_id === 'system' && account.username === admin.username)
  const password = account.password
  requireInput(
    typeof password === 'string' &&
      /^[!-~]{8,72}$/u.test(password) &&
      /[A-Z]/u.test(password) &&
      /[a-z]/u.test(password) &&
      /\d/u.test(password) &&
      /[^a-zA-Z0-9]/u.test(password),
  )
  return password
}

// 直建来源的 11 个身份分别验过独立激活三件，实际采用同一份已登记当前凭据。
// 不探测初始化密码，不发送登录或密码修改请求。
export function restoreIdentities(
  files: RestoreInputs,
  source: Lineage,
  root: string,
  auditDescriptor: unknown,
) {
  const { ids, data, stop, original, direct } = source
  requireInput(direct && ids[0] === 'system' && original.restore_qualified === false)
  equal(original.source_generation, stop.candidate_admission)
  equal(data.source_authority, stop.candidate_admission)
  equal(data.current_image, original.before)
  const before = registeredDocumentDescriptor(data.current_image, '前像')
  const verification = path.dirname(path.dirname(before.path))
  requireInput(before.path === path.join(verification, 'before', 'image.json'))
  const audit = files.json(
    auditDescriptor,
    root,
    path.join(verification, 'audit', 'dataset-redis-expiry.json'),
  )
  const activations = audit.activations
  requireInput(
    audit.format_version === 1 &&
      audit.kind === 'restore-candidate-dataset-redis-expiry' &&
      audit.remote_writes === 0 &&
      Array.isArray(activations) &&
      activations.length === 33,
  )
  const origin = files.json(
    data.source_authority,
    root,
    path.join(path.dirname(verification), 'candidate-admission.json'),
  )
  const admission = fields(origin.admission)
  requireInput(
    origin.format_version === 1 &&
      origin.kind === 'restore-candidate-direct-session-intent' &&
      admission.kind === 'restore-candidate-direct-admission' &&
      admission.format_version === 1,
  )
  equal(admission.dataset_plan, data.reference_plan)
  equal(admission.dataset, data.dataset)
  const registration = files.json(admission.runtime, root)
  const store = path.join(directory(registration.backend_root), '.local-tests')
  const plan = files.json(data.reference_plan, store)
  const dataset = files.json(data.dataset, store)
  const descriptor = registeredDocumentDescriptor(data.dataset, '数据集')
  const scope = fields(plan.source).scope_id
  requireInput(
    typeof scope === 'string' &&
      scope.length > 0 &&
      scope === dataset.source_scope_id &&
      scope === registration.scope_id &&
      scope === admission.scope_id &&
      scope === fields(data.scopes).origin_tenant_scope_id,
  )
  const registrationData = fields(plan.dataset)
  const admin = fields(registrationData.admin)
  requireInput(
    admin.tenant_id === 'system' &&
      typeof admin.username === 'string' &&
      admin.username.trim() !== '',
  )
  const raw = dataset.tenants
  const tenants = data.tenants
  requireInput(
    Array.isArray(raw) && raw.length === 11 && Array.isArray(tenants) && tenants.length === 11,
  )
  const planHash = canonicalDigest(plan)
  ids.forEach((id, index) => {
    const actor = fields(raw[index])
    const tenant = fields(tenants[index])
    requireInput(
      actor.tenant_id === id &&
        tenant.tenant_id === id &&
        typeof actor.username === 'string' &&
        actor.username.trim() !== '' &&
        actor.username === tenant.username &&
        (index !== 0 || actor.username === admin.username),
    )
    activated(
      files,
      activations,
      path.dirname(descriptor.path),
      index,
      planHash,
      scope,
      actor,
      registrationData.administrator_credentials,
    )
  })
  const password = currentPassword(files, store, registrationData.administrator_credentials, admin)
  return {
    tenantId: admin.tenant_id,
    username: admin.username,
    password,
    restorePasswords: Object.fromEntries(ids.map((id) => [id, password])),
  }
}
