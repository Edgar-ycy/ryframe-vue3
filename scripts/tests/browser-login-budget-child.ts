import assert from 'node:assert/strict'
import process from 'node:process'
import { createLoginBudget } from '../browser-login-budget.ts'

const [statePath, countArgument] = process.argv.slice(2)
const count = Number(countArgument)
assert.ok(statePath)
assert.ok(Number.isSafeInteger(count) && count > 0 && count <= 5)
const budget = createLoginBudget({
  statePath,
  scope: 'login-test',
  capacity: 5,
  windowMs: 60_000,
  now: () => 1000,
})
for (let index = 0; index < count; index += 1) {
  await budget.reserve({ tenantId: 'system', username: 'admin' }, '198.18.1.2')
}
