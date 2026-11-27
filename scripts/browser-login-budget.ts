import {
  loadRealBrowserEnvironment,
  type RealBrowserEnvironment,
} from './real-browser-environment.mjs'
import { setTimeout } from 'node:timers/promises'
import {
  completeLogin,
  loginBinding,
  loginKeys,
  reserveLogin,
  type LoginIdentity,
  type LoginLedger,
  type LoginReservation,
} from './browser-login-budget-model.ts'
import { updateLedger } from './browser-login-ledger.ts'

export { fixedClientAddress, type LoginReservation } from './browser-login-budget-model.ts'

export type LoginBudget = {
  reserve(identity: LoginIdentity, address: string): Promise<LoginReservation>
  complete(reservation: LoginReservation): Promise<void>
}

export function createLoginBudget(options: {
  statePath: string
  scope: string
  capacity: number
  windowMs: number
  now?: () => number
  sleep?: (milliseconds: number) => Promise<unknown>
  onWait?: (milliseconds: number) => void
}): LoginBudget {
  const binding = loginBinding(options)
  const { statePath, now = Date.now, sleep = setTimeout, onWait = () => {} } = options
  if (!statePath) throw new Error('真实登录必须显式提供 loginBudgetState')
  const update = <T>(change: (state: LoginLedger, current: number) => T) =>
    updateLedger(statePath, binding, now, change)
  return {
    async reserve(identity, address) {
      const keys = loginKeys(identity, address)
      const deadline = now() + binding.windowMs * 3 + 30_000
      while (true) {
        const result = await update((state, current) => reserveLogin(state, binding, keys, current))
        if (result.reservation) return result.reservation
        if (now() + result.waitMs > deadline) throw new Error('共享登录预算持续占用，拒绝无限等待')
        onWait(result.waitMs)
        await sleep(result.waitMs)
      }
    },
    async complete(reservation) {
      await update((state, current) => completeLogin(state, binding, reservation, current))
    },
  }
}

export function configuredLoginBudget(
  environment: RealBrowserEnvironment = loadRealBrowserEnvironment(),
) {
  return createLoginBudget({
    statePath: environment.loginBudgetState,
    scope: environment.scopeId,
    capacity: Number(environment.loginCapacity),
    windowMs: Number(environment.loginWindowSeconds) * 1000,
    onWait: (waitMs) => console.info(`登录前等待共享预算 ${waitMs}ms`),
  })
}
