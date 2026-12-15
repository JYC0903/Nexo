import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pickFolder } from '../server/folder.mjs'

test('系统选取只去掉换行，保留中文、空格和路径分隔符', async () => {
  for (const [platform, path] of [
    ['darwin', '/Users/example/代码 仓库/'],
    ['win32', 'D:\\Projects\\项目 A'],
    ['linux', '/home/me/work space'],
  ]) {
    const result = await pickFolder(platform, async () => ({ stdout: path + '\r\n' }))
    assert.equal(result, path)
  }
})
test('取消操作不返回目录，选择器不可用时提示手动输入', async () => {
  assert.equal(await pickFolder('darwin', async () => ({ stdout: '\n' })), '')
  assert.equal(await pickFolder('linux', async () => Promise.reject({ code: 1 })), '')
  await assert.rejects(pickFolder('linux', async () => Promise.reject({ code: 'ENOENT' })), /粘贴/)
})
test('文件夹选择器防止重复打开，结束后可再次使用', async () => {
  const run = async () => ({ stdout: '/tmp/example' })
  const first = pickFolder('darwin', run)
  await assert.rejects(pickFolder('darwin', run), /先完成/)
  await first
  assert.equal(await pickFolder('darwin', run), '/tmp/example')
})
