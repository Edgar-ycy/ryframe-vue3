import { toolProcessEnvironment } from './tool-inputs.ts'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import console from 'node:console'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { verifyLocalContractState } from './api-contract-state.ts'
import { readConsumerContext } from './consumer-context.ts'
import { checkTasks, parseArguments, type CheckArguments, type CheckTask } from './check-plan.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

type Consumer = ReturnType<typeof readConsumerContext>

export function checkTaskEnvironment(_task: CheckTask, environment = process.env) {
  return {
    ...toolProcessEnvironment(environment),
  }
}

function runTask(task: CheckTask, consumer: Consumer | null): Promise<void> {
  if (task.name === 'contract') return runContractCheck(consumer?.arguments)
  return new Promise<void>((resolve, reject) => {
    const windows = process.platform === 'win32'
    const command = windows || task.node ? process.execPath : 'corepack'
    const corepack = path.join(
      path.dirname(process.execPath),
      'node_modules/corepack/dist/corepack.js',
    )
    const args = task.node ?? [...(windows ? [corepack] : []), 'pnpm', ...(task.args as string[])]
    const child = spawn(command, args, {
      cwd: root,
      env: checkTaskEnvironment(task),
      stdio: 'inherit',
      windowsHide: true,
    })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (signal || code !== 0) reject(new Error(`${task.name} 失败：${signal ?? code}`))
      else resolve()
    })
  })
}

function runNodeScript(script: string, args: string[]) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, 'scripts', script), ...args], {
      cwd: root,
      env: process.env,
      stdio: 'inherit',
      windowsHide: true,
    })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (signal) reject(new Error(`${script} 被信号终止：${signal}`))
      else if (code !== 0) reject(new Error(`${script} 失败，退出码 ${code}`))
      else resolve()
    })
  })
}

async function runContractCheck(consumer: Consumer['arguments'] | undefined) {
  const state = await verifyLocalContractState(root)
  if (consumer) {
    if (consumer.get('--mode') !== state.mode) throw new Error('前端契约状态与消费检查模式不一致')
    const backendOpenapi = await readFile(consumer.get('--openapi') as string)
    verifyConsumerDocument(state, backendOpenapi)
    if (state.metadata.backend_repository !== consumer.get('--backend-repository')) {
      throw new Error('openapi/source.json 未指向本次后端仓库')
    }
    if (
      state.mode === 'formal' &&
      consumer.get('--require-pin') === 'true' &&
      state.metadata.backend_commit !== consumer.get('--backend-commit')
    ) {
      throw new Error('正式前端契约未锁定本次后端提交')
    }
  }
  await runNodeScript('generate-api-artifacts.ts', ['--check'])
  console.log(`契约门禁通过（${state.mode}）`)
}

export function verifyConsumerDocument(
  state: Pick<Awaited<ReturnType<typeof verifyLocalContractState>>, 'bytes'>,
  backendOpenapi: Buffer,
) {
  if (!state.bytes.equals(backendOpenapi)) throw new Error('前端 OpenAPI 与后端本次快照不一致')
}

export async function runCheck(options: CheckArguments) {
  const tasks = checkTasks(options.stage, options)
  if (options.plan) {
    console.log(JSON.stringify({ stage: options.stage, tasks }, null, 2))
    return
  }
  const consumer = options.consumerContext ? readConsumerContext(options.consumerContext) : null
  for (const task of tasks) {
    consumer?.verifyUnchanged()
    try {
      await runTask(task, consumer)
    } finally {
      consumer?.verifyUnchanged()
    }
  }
}

const isMain =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  Promise.resolve()
    .then(() => runCheck(parseArguments(process.argv.slice(2))))
    .catch((error: Error) => {
      console.error(error.stack ?? error.message)
      process.exitCode = 1
    })
}
