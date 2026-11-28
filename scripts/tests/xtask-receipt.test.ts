import assert from 'node:assert/strict'
import test from 'node:test'
import { parseXtaskJsonReceipt } from '../xtask-receipt.ts'

test('接受前后执行日志之间的唯一对象', () => {
  assert.deepEqual(
    parseXtaskJsonReceipt('Compiling xtask\n执行 fixture\n{"state":"ok"}\n✓ 0.1s\n'),
    { state: 'ok' },
  )
})

test('混合换行保留 JSON.parse 的重复键与普通对象特殊字段行为', () => {
  const output =
    '前置日志\r\n' +
    ' {"__proto__":{"flag":true},"constructor":"保留","seq":1,"seq":2} \n' +
    '尾部日志\r\n'
  const receipt = parseXtaskJsonReceipt(output)

  assert.equal(Object.getPrototypeOf(receipt), Object.prototype)
  assert.deepEqual(Object.keys(receipt), ['__proto__', 'constructor', 'seq'])
  assert.deepEqual(Object.getOwnPropertyDescriptor(receipt, '__proto__')?.value, { flag: true })
  assert.equal(receipt.constructor, '保留')
  assert.equal(receipt.seq, 2)
})

for (const [label, stdout] of [
  ['缺少 JSON', 'Compiling xtask\n执行 fixture\n'],
  ['多个 JSON', '{"first":true}\n{"second":true}\n'],
  ['数组', '[{"state":"ok"}]\n'],
  ['尾随破损', '{"state":"ok"}\n{"unfinished"\n'],
] as const) {
  test(`拒绝${label}`, () => {
    assert.throws(() => parseXtaskJsonReceipt(stdout))
  })
}
