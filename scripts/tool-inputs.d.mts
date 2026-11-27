export function loadToolInputs(root: string): {
  value: Record<string, unknown>
  files: { path: string; sha256: string }[]
}

export function toolObject(
  value: unknown,
  allowed: readonly string[],
  label: string,
): Record<string, unknown>

export function toolProcessEnvironment(environment?: NodeJS.ProcessEnv): NodeJS.ProcessEnv
