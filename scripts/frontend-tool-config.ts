import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  loadApplicationConfig,
  type ApplicationConfiguration,
  type ConfigurationFile,
} from './application-config.ts'
import { applicationDirectory } from './application-config-paths.ts'
import {
  configurationSourcePath,
  readManagedJson,
  unchangedManagedJson,
} from './application-config-files.ts'

const inputs = ['config/tools.json', '.local-tests/frontend-tools.json']

export interface FrontendConfiguration extends ApplicationConfiguration {
  configuration: {
    environment: ApplicationConfiguration['environment']
    directory: string
    files: ConfigurationFile[]
    tools: ConfigurationFile[]
  }
}

export function loadFrontendToolConfig(root: string): {
  directory: string
  files: ConfigurationFile[]
} {
  const before = inputs.map((file) => readManagedJson(root, file, `前端工具配置 ${file}`))
  let directory: string | undefined
  for (const [index, input] of before.entries()) {
    if (!input) continue
    const value = input.value
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      Object.keys(value).some(
        (key) =>
          !['application_config_dir', 'api_contract', 'real_browser', 'browser_smoke'].includes(
            key,
          ),
      )
    ) {
      throw new Error(`前端工具配置 ${inputs[index]} 字段无效；请核对工具配置结构`)
    }
    if (Object.hasOwn(value, 'application_config_dir')) {
      if (
        typeof value.application_config_dir !== 'string' ||
        !value.application_config_dir ||
        /[\0\r\n]/u.test(value.application_config_dir)
      ) {
        throw new Error(
          `前端工具配置 ${inputs[index]} 的 application_config_dir 必须为非空有效路径`,
        )
      }
      directory = value.application_config_dir
    }
  }
  const selected = applicationDirectory(root, directory, 'dev/test/prod')
  inputs.forEach((file, index) =>
    unchangedManagedJson(root, file, before[index], `前端工具配置 ${file}`),
  )
  return {
    directory: selected,
    files: before.filter((input) => input !== null).map((input) => input.source),
  }
}

export function loadFrontendConfiguration(
  root: string,
  environment = process.env.APP_ENV ?? 'dev',
): FrontendConfiguration {
  const tools = loadFrontendToolConfig(root)
  const application = loadApplicationConfig(root, { environment, directory: tools.directory })
  const after = loadFrontendToolConfig(root)
  const checked = loadApplicationConfig(root, { environment, directory: after.directory })
  if (!isDeepStrictEqual(tools, after) || !isDeepStrictEqual(application, checked)) {
    throw new Error('前端工具或公开配置在读取期间漂移；请稳定文件后重试')
  }
  return {
    ...application,
    configuration: {
      environment: application.environment,
      directory: configurationSourcePath(root, path.resolve(tools.directory)),
      files: application.files,
      tools: tools.files,
    },
  }
}

export function requireSameOrigin(configuration: FrontendConfiguration): void {
  if (configuration.publicConfig.apiOrigin !== '') {
    const directory = configuration.configuration.directory
    const selected = `${directory}/app.${configuration.environment}.toml`
    throw new Error(
      `真实构建要求 ${selected} 合并后 api_origin 为空；` +
        '请修改所选公开文件以使用浏览器同源，工具不会覆盖配置',
    )
  }
}
