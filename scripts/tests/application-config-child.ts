import assert from 'node:assert/strict'
import process from 'node:process'

const [loader, root] = process.argv.slice(2)
assert.ok(loader && root)
const { loadApplicationConfig }: typeof import('../application-config.ts') = await import(loader)
assert.equal(typeof loadApplicationConfig, 'function')
console.log(JSON.stringify(loadApplicationConfig(root)))
