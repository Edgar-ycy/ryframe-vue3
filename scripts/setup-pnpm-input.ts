import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const [operation, ...extraArguments] = process.argv.slice(2)
if (extraArguments.length || (operation !== 'version' && operation !== 'fingerprint')) {
  throw new Error('Usage: node setup-pnpm-input.ts <version|fingerprint>')
}

if (operation === 'version') {
  const readManifest = createRequire(import.meta.url)
  const { packageManager } = readManifest(resolve('package.json')) as { packageManager?: unknown }
  const version = /^pnpm@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\+.+)?$/.exec(
    String(packageManager ?? ''),
  )?.[1]
  if (!version) throw new Error('packageManager must declare an exact pnpm version')
  process.stdout.write(version)
} else {
  const fingerprint = createHash('sha256')
  for (const file of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
    fingerprint.update(readFileSync(file))
  }
  process.stdout.write(fingerprint.digest('hex'))
}
