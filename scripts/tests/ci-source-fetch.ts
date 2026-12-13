import { readFileSync } from 'node:fs'

const state = new URL(import.meta.url).searchParams.get('response')
globalThis.fetch = async (url) => {
  if (
    url !==
    'https://raw.githubusercontent.com/Edgar-ycy/ryframe/' +
      'b'.repeat(40) +
      '/openapi/openapi.json'
  )
    throw new Error('意外的上游地址')
  return new Response(readFileSync('openapi/openapi.json', 'utf8') + (state === 'drift' ? ' ' : ''))
}
