import type { BuildSourceSnapshot } from './build-source.mjs'

export function validateBuildContext(value: unknown): BuildSourceSnapshot['build']
