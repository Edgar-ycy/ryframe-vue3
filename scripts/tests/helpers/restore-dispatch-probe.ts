import { test } from '@playwright/test'
import { writeFile } from 'node:fs/promises'

// 不申请浏览器或网络，只记录是否真正进入用例。
test('恢复准备拒绝时不得派发', async () => {
  await writeFile(test.info().outputPath('dispatched'), 'unexpected', { flag: 'wx' })
})
