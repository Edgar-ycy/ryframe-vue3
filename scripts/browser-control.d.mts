export function readBrowserControl(root: string):
  | {
      real: boolean
      // 现有校验匹配 attempt 的字符串形式，返回文件中的原值。
      attempt: string | readonly unknown[]
      overrides: { serverMode?: unknown }
    }
  | undefined
