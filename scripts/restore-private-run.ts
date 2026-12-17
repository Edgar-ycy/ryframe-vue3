import { closeSync, openSync } from 'node:fs'
import path from 'node:path'
import type { SpawnOptions } from 'node:child_process'
import { readBrowserControl } from './browser-control.ts'
import { protectRestoreArtifacts, protectRestoreParent } from './restore-private-artifacts.ts'
import { toolProcessEnvironment } from './tool-inputs.ts'
import type { BoundWorkerTool } from './worker-tool.ts'

// 不让 reporter、调试器、临时目录或 HTML 输出覆盖把私有证据导出。
export function privateBrowserEnvironment(
  temp: string,
  environment = process.env,
): NodeJS.ProcessEnv {
  const result = toolProcessEnvironment(environment)
  for (const key of Object.keys(result)) {
    if (
      /^(?:PW_|PLAYWRIGHT_(?!BROWSERS_PATH$)|DEBUG|NODE_DEBUG|NODE_OPTIONS$|TEMP$|TMP$|TMPDIR$|NODE_V8_COVERAGE$|V8_COVERAGE|SSLKEYLOGFILE$)/iu.test(
        key,
      )
    )
      delete result[key]
  }
  return { ...result, TEMP: temp, TMP: temp, TMPDIR: temp }
}

type Locations = {
  directory: string
  verify: () => void
}

export function restoreLocations(
  root: string,
  serverMode: string,
  tool: BoundWorkerTool,
  create: boolean,
): Locations {
  const control = readBrowserControl(root)
  if (
    !control?.real ||
    typeof control.attempt !== 'string' ||
    (create && control.owner !== process.pid) ||
    (serverMode !== 'dev' && serverMode !== 'preview')
  )
    throw new Error('恢复验收只接受原受管浏览器控制器')
  const name = `private-${control.attempt}`
  const checks = [protectRestoreArtifacts(root, tool, create)]
  for (const branch of ['report', 'results']) {
    for (const relative of [branch, `${branch}/core`, `${branch}/core/${serverMode}`]) {
      checks.push(protectRestoreParent(root, tool, relative, create))
    }
  }
  checks.push(protectRestoreParent(root, tool, name, create))
  const directory = path.resolve(root, '.local-tests/playwright-real', name)
  if (!create) {
    if (
      control.owner === process.pid ||
      [process.env.TEMP, process.env.TMP, process.env.TMPDIR].some((item) => item !== directory) ||
      Object.keys(process.env).some((key) =>
        /^(?:PW_TEST_REPORTER|PW_TEST_HTML_REPORT_OPEN|PLAYWRIGHT_HTML_.*|PLAYWRIGHT_(?:JSON|JUNIT|BLOB)_.*)$/iu.test(
          key,
        ),
      )
    ) {
      throw new Error('恢复浏览器进程未绑定原私有目录或存在自定义报告输出')
    }
  }
  return {
    directory,
    verify() {
      const current = readBrowserControl(root)
      if (!current?.real || current.attempt !== control.attempt || current.owner !== control.owner)
        throw new Error('恢复验收期间浏览器控制器发生变化')
      for (const check of checks) check()
    },
  }
}

export async function runPrivateBrowser(
  locations: Locations,
  launch: (options: SpawnOptions) => Promise<void>,
): Promise<void> {
  const descriptors: number[] = []
  let failed = false
  let terminal = false
  try {
    locations.verify()
    for (const name of ['stdout.log', 'stderr.log']) {
      descriptors.push(openSync(path.join(locations.directory, name), 'wx', 0o600))
    }
    await launch({
      env: privateBrowserEnvironment(locations.directory),
      stdio: ['ignore', descriptors[0], descriptors[1]],
    })
  } catch {
    failed = true
  } finally {
    for (const fd of descriptors) {
      try {
        closeSync(fd)
      } catch {
        terminal = true
      }
    }
    try {
      locations.verify()
    } catch {
      terminal = true
    }
  }
  if (failed || terminal) {
    const stage = failed ? '启动或场景执行失败' : '场景执行结束'
    throw new Error(
      `恢复浏览器${stage}${terminal ? '，私有证据终检失败' : ''}，请在受限目录核对原件，禁止自动重试`,
    )
  }
}
