import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { setImmediate as tick } from 'node:timers/promises'
import { openStore } from '../server/store.mjs'
import { clean, seed, handoff } from '../server/context.mjs'

function fixture(t, run = () => assert.fail('No native execution expected')) {
  const path = mkdtempSync(join(tmpdir(), 'nexo-store-'))
  const state = join(path, 'state')
  let store = openStore(state, run)
  t.after(() => {
    store.close()
    rmSync(path, { recursive: true, force: true })
  })
  const view = () => store.view()
  const active = () => view().threads.find((x) => x.id === view().active)
  const act = (type, options = {}) => store.act({ tid: view().active, type, ...options })
  return {
    act,
    view,
    active,
    path,
    state,
    reopen() {
      store.close()
      store = openStore(state, run)
    },
  }
}
test('演示、全局、项目、需求和对话记忆按范围生效，过期与删除可持久化', (t) => {
  const { act, active, view, reopen, state } = fixture(t)
  act('project', { kind: 'virtual', name: 'A' })
  act('upgrade', { title: 'R', goal: 'G' })
  const rid = active().rid
  for (const scope of ['global', 'project', 'requirement', 'chat'])
    act('memory', { text: 'fact-' + scope, scope })
  const preview = () => act('preview', { agent: 'codex' }).text
  assert.match(preview(), /fact-chat/)
  act('chat', { rid })
  assert.match(preview(), /fact-requirement/)
  assert.doesNotMatch(preview(), /fact-chat/)
  const id = view().memory.find((m) => m.scope === 'requirement' && !m.demo).id
  act('memory', { id, expire: true })
  assert.doesNotMatch(preview(), /fact-requirement/)
  act('memory', { id, remove: true })
  act('chat')
  assert.match(preview(), /fact-project/)
  act('project', { kind: 'virtual', name: 'B' })
  reopen()
  assert.match(preview(), /fact-global/)
  assert.doesNotMatch(preview(), /fact-project|fact-chat|原生会话标识/)
  const md = readFileSync(join(state, 'memory.md'), 'utf8')
  assert.doesNotMatch(md, /fact-requirement/)
  assert.match(md, /fact-project/)
})
test('演示审批仅消费一次，交接撤销与会话分叉互不干扰', (t) => {
  const { act, view, active } = fixture(t)
  const j = view().jobs.find((x) => x.status === 'approval')
  act('approve', { id: j.id, allow: true })
  assert.throws(() => act('approve', { id: j.id, allow: true }), /失效/)
  act('switch', { agent: 'claude' })
  act('undo')
  assert.equal(active().agent, 'codex')
  const prior = active()
  act('fork')
  act('send', { text: 'test', agent: 'codex', collaborate: true })
  assert.equal(active().messages.length, prior.messages.length + 2)
  assert.equal(view().jobs[0].status, 'approval')
})
test('预算保留最新指令与需求、指明省略内容，并清理常见敏感字段', () => {
  const s = seed(),
    t = s.threads[0]
  t.messages.push({ role: 'user', text: 'x'.repeat(8000) })
  const h = handoff(s, t, 'claude', '先测试', 500)
  assert.ok(h.text.length <= 500)
  assert.ok(h.omitted)
  assert.match(h.text, /先测试/)
  assert.match(h.text, /决策/)
  assert.match(h.text, /回查/)
  for (const v of [
    'API_KEY=example-only',
    'Authorization: Bearer example-only',
    '"password":"example-only"',
    'sk-example-only',
    'https://user:example-only@test.invalid',
  ])
    assert.doesNotMatch(clean(v), /example-only/)
})
test('未确认、过期预览和跨项目归档被拒绝，模型不会启动', (t) => {
  const { act, path, active } = fixture(t)
  const rid = active().rid
  execFileSync('git', ['init', '--quiet'], { cwd: path })
  act('project', { kind: 'local', dirs: [path] })
  assert.throws(() => act('assign', { rid }))
  const payload = { agent: 'claude', text: '测试' }
  assert.throws(() => act('send', payload), /确认/)
  const { stamp } = act('preview', { agent: 'claude', latest: '测试' })
  writeFileSync(join(path, 'changed.txt'), 'hello')
  assert.throws(() => act('send', { ...payload, stamp, confirmed: true }), /已变化/)
  assert.equal(active().messages.length, 0)
})
test('恢复失败后不自动重试，显式重建补齐历史，不向客户端暴露原生标识', async (t) => {
  const calls = []
  const { act, active, reopen, view } = fixture(t, async (args) => {
    calls.push(args)
    if (args.sessionId) throw Error('模拟恢复失败')
    return { sessionId: 'fixture-session-id', text: '第一阶段结果' }
  })
  act('project', { kind: 'virtual', name: 'A' })
  const send = () => act('send', { agent: 'claude', text: '测试', confirmed: true })
  send()
  await tick()
  assert.ok(!JSON.stringify(view()).includes('fixture-session-id'))
  reopen()
  send()
  await tick()
  assert.equal(calls.length, 2)
  assert.equal(active().messages.at(-1).role, 'error')
  assert.equal(view().jobs[0].status, 'error')
  act('reset', { agent: 'claude' })
  send()
  await tick()
  assert.equal(calls[2].sessionId, undefined)
  assert.match(calls[2].prompt, /第一阶段结果/)
})
test('后端限制原生并发，取消后保留任务结果', async (t) => {
  const { act, view } = fixture(
    t,
    ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('stop')))),
  )
  act('project', { kind: 'virtual', name: 'A' })
  const send = () => act('send', { agent: 'claude', text: '测试', confirmed: true })
  send()
  const j = view().jobs[0]
  act('chat')
  assert.throws(send, /并发/)
  act('cancel', { id: j.id, tid: j.tid })
  await tick()
  assert.equal(view().jobs[0].status, 'cancelled')
})
