import policy from './passwordPolicy.generated.json'

type PasswordClass = 'uppercase' | 'lowercase' | 'digit' | 'special'

// OpenAPI 默认值可能不含任何必需字符类；后端仍可按 auth.password_policy 配置。
const generatedPolicy = policy as Omit<typeof policy, 'required_classes'> & {
  required_classes: readonly PasswordClass[]
}

export const PASSWORD_POLICY = Object.freeze(generatedPolicy)

export type PasswordValidationIssue = 'too_long' | 'visible_ascii'

export function passwordValidationIssue(password: string): PasswordValidationIssue | null {
  if (password.length > PASSWORD_POLICY.max_length) return 'too_long'
  if (!/^[!-~]+$/.test(password)) return 'visible_ascii'
  return null
}

export function newPasswordValidationMessage(password: string): string | null {
  const issue = passwordValidationIssue(password)
  if (issue === 'too_long') return `密码长度不能超过 ${PASSWORD_POLICY.max_length} 个字符`
  if (issue === 'visible_ascii') return '密码只能包含可见 ASCII 字符且不能包含空格'
  return null
}
