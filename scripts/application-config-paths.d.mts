export function checkApplicationPath(
  raw: string,
  options?: {
    directory?: boolean
    optional?: boolean
    label?: string
    attributes?: ((file: string, label: string) => void) | null
  },
): string | undefined
