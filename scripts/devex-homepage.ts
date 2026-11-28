import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium, type Browser, type BrowserContext } from '@playwright/test'
import {
  bounded,
  login,
  preparePage,
  visit,
  type HomepageObservation,
  type HomepageTimes,
  type StaticCacheObservation,
} from './devex-homepage-browser.ts'
import {
  fail,
  kind,
  validateHomepageInput,
  type HomepageIdentity,
  type HomepageInput,
} from './devex-homepage-input.ts'

interface HomepageCycle extends HomepageObservation {
  cycle: number
  cache: HomepageInput['cache']
  client_address: string
  succeeded: boolean
  session_failure: boolean
  static_cache: StaticCacheObservation
  preparation_duration_ms: number
  times: HomepageTimes
  duration_ms: number
  failure?: 'timeout' | 'network_or_binding' | 'browser_validation_failed'
}

async function cycle(
  browser: Browser | undefined,
  input: HomepageInput,
  identity: HomepageIdentity,
  index: number,
): Promise<HomepageCycle> {
  const start = performance.now()
  const row: HomepageCycle = {
    cycle: index,
    cache: input.cache,
    client_address: identity.client_address,
    phase: 'preparing',
    succeeded: false,
    session_failure: false,
    preparation_requests: 0,
    measured_requests: 0,
    static_cache: { responses: 0, hits: 0, primed_hits: 0 },
    diagnostics: [],
    preparation_duration_ms: 0,
    times: { navigation: 0, lcp: 0, content: 0 },
    duration_ms: 0,
  }
  let context: BrowserContext | undefined
  let staticCache: (() => StaticCacheObservation) | undefined
  try {
    if (!browser) fail('homepage_browser_launch_failed')
    context = await browser.newContext({
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
      serviceWorkers: 'block',
      extraHTTPHeaders: { 'X-Forwarded-For': identity.client_address },
    })
    const prepared = await preparePage(context, input, row, identity)
    const { page, settle } = prepared
    staticCache = prepared.staticCache
    row.phase = 'login'
    await login(page, input, identity)
    await bounded(settle(), input.timeout_ms)
    if (row.diagnostics.length) fail('homepage_login_validation_failed')
    row.phase = input.cache === 'warm' ? 'warming' : 'preparing'
    if (input.cache === 'warm') await visit(page, input, identity)
    else {
      const session = await context.newCDPSession(page)
      await session.send('Network.clearBrowserCache')
      await session.detach()
    }
    if (row.diagnostics.length) fail('homepage_preparation_failed')
    row.preparation_duration_ms = performance.now() - start
    row.phase = 'measuring'
    row.times = await visit(page, input, identity)
    await bounded(settle(), input.timeout_ms)
    if (row.diagnostics.length || row.measured_requests < 1) fail('homepage_measurement_failed')
    row.static_cache = staticCache()
    if (input.cache === 'cold' && (row.static_cache.responses === 0 || row.static_cache.hits !== 0))
      fail('homepage_cold_cache_unproven')
    if (input.cache === 'warm' && row.static_cache.primed_hits === 0)
      fail('homepage_warm_cache_unproven')
    row.succeeded = true
  } catch (error) {
    if (staticCache) row.static_cache = staticCache()
    row.session_failure = row.phase === 'login'
    const cause = error as Error | undefined
    const timeout = cause?.name === 'TimeoutError'
    const message = cause?.message ?? ''
    row.failure = timeout
      ? 'timeout'
      : row.diagnostics.some((code) => /network|http|binding|session/u.test(code)) ||
          /binding|session/u.test(message)
        ? 'network_or_binding'
        : 'browser_validation_failed'
    const code = /^homepage_[a-z_]+$/u.test(message)
      ? message
      : timeout
        ? 'homepage_timeout'
        : 'homepage_browser_failure'
    if (!row.diagnostics.includes(code)) row.diagnostics.push(code)
  } finally {
    try {
      await context?.close()
    } catch {
      row.succeeded = false
      row.failure = 'browser_validation_failed'
      row.diagnostics.push('homepage_context_cleanup_failed')
    }
    row.duration_ms = performance.now() - start
    if (!row.preparation_duration_ms) row.preparation_duration_ms = row.duration_ms
  }
  return row
}

export async function runHomepage(payload: unknown) {
  const verify = validateHomepageInput(payload)
  const input = payload as HomepageInput
  const start = performance.now()
  // 独立无持久化浏览器实例，不连接共享 CDP、不读取项目配置环境变量。
  let browser: Browser | undefined
  try {
    browser = await chromium.launch({
      headless: true,
      timeout: input.timeout_ms,
      ...(process.platform === 'win32' ? { channel: 'chrome' } : {}),
    })
  } catch {
    // 安装或启动失败仍保留每个选中身份的 preparing 失败项。
  }
  const cycles: HomepageCycle[] = []
  try {
    for (const [index, identity] of input.identities.entries()) {
      if (index) await sleep(input.visitor_interval_ms)
      cycles.push(await cycle(browser, input, identity, index))
    }
  } finally {
    await browser?.close()
  }
  verify()
  return {
    format_version: 1,
    kind,
    cache: input.cache,
    elapsed_ms: performance.now() - start,
    cycles,
  }
}

/** 原始异常可能包含 URL、请求头或凭据，仅向 stderr 输出固定诊断。 */
export async function main() {
  try {
    if (process.argv.length !== 2) fail('homepage_stdin_only')
    let bytes = ''
    process.stdin.setEncoding('utf8')
    for await (const chunk of process.stdin) {
      bytes += chunk
      if (Buffer.byteLength(bytes) > 8 * 1024 * 1024) fail('homepage_input_size')
    }
    const result = await runHomepage(JSON.parse(bytes))
    process.stdout.write(`${JSON.stringify(result)}\n`)
  } catch (error) {
    const message = (error as Error | undefined)?.message ?? ''
    const code = /^homepage_[a-z_]+$/u.test(message) ? message : 'homepage_input_or_binding'
    process.stderr.write(
      `首页浏览器入口失败：${code}；请检查 stdin 契约、身份选择收据、源码指纹及本机浏览器安装。凭据与原始异常未输出。\n`,
    )
    process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  await main()
