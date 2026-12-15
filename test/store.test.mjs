import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
  rmSync,
} from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { setImmediate as tick } from 'node:timers/promises'
import { openStore } from '../server/store.mjs'
import { clean, seed, handoff, thread } from '../server/context.mjs'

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
    reopen(legacy) {
      store.close()
      if (legacy) {
        const db = new DatabaseSync(join(state, 'nexo.sqlite'))
        db.prepare('UPDATE workspace SET body = ? WHERE k = 1').run(JSON.stringify(legacy))
        db.close()
      }
      store = openStore(state, run)
    },
  }
}
test('全局、项目和对话记忆按范围生效，演示与真实项目隔离，过期与删除可持久化', (t) => {
  const { act, view, reopen, state } = fixture(t)
  assert.equal(view().projects.length, 1)
  assert.doesNotMatch(JSON.stringify(view()), /需求|requirement|"rid"/)
  act('memory', { scope: 'global', text: 'demo-only' })
  act('project', { kind: 'virtual', name: 'A' })
  for (const scope of ['global', 'project', 'chat']) act('memory', { text: 'fact-' + scope, scope })
  const preview = () => act('preview', { agent: 'codex' }).text
  assert.match(preview(), /fact-chat/)
  assert.doesNotMatch(preview(), /demo-only/)
  act('chat')
  assert.doesNotMatch(preview(), /fact-chat/)
  assert.match(preview(), /fact-project/)
  act('memory', { scope: 'project', text: 'delete-me' })
  const id = view().memory[0].id
  act('memory', { id, expire: true })
  reopen()
  assert.doesNotMatch(preview(), /delete-me/)
  act('memory', { id, remove: true })
  act('project', { kind: 'virtual', name: 'B' })
  reopen()
  assert.match(preview(), /fact-global/)
  assert.doesNotMatch(preview(), /fact-project|fact-chat|demo-only/)
  const md = readFileSync(join(state, 'memory.md'), 'utf8')
  assert.doesNotMatch(md, /delete-me/)
  assert.match(md, /fact-project/)
})
test('同项目连续新建复用空白对话，切回旧对话或重启后仍复用，发消息后可再建', (t) => {
  const { act, active, view, reopen } = fixture(t)
  const original = active().id
  act('chat')
  const blank = active().id
  const revision = view().revision
  for (let i = 0; i < 15; i++) act('chat', { tid: original })
  assert.equal(view().revision, revision)
  assert.equal(view().threads.length, 2)
  act('select', { tid: original })
  reopen()
  act('chat')
  assert.equal(active().id, blank)
  act('switch', { agent: 'claude' })
  act('chat')
  assert.equal(active().id, blank)
  assert.equal(active().agent, 'claude')
  act('send', { agent: 'claude', text: '测试' })
  act('chat')
  assert.notEqual(active().id, blank)
  assert.equal(view().threads.length, 3)
  act('chat')
  assert.equal(view().threads.length, 3)
})
test('空白对话按项目隔离，命名、收藏或有专属记忆的会话不当成空白', (t) => {
  const { act, active, view } = fixture(t)
  act('chat')
  const a = active().id
  act('project', { kind: 'demo', name: 'B' })
  const b = active().id
  act('chat', { tid: a })
  assert.equal(active().id, a)
  act('chat', { tid: b })
  assert.equal(active().id, b)
  assert.equal(view().threads.length, 3)
  for (const [type, opts] of [
    ['rename', { title: '预留' }],
    ['favorite', {}],
    ['memory', { scope: 'chat', text: '私有备注' }],
  ]) {
    const previous = active().id
    act(type, opts)
    act('chat')
    assert.notEqual(active().id, previous)
    assert.equal(active().pid, view().projects[0].id)
  }
})
test('每个真实文件夹复用一个项目，路径别名和重启后仍定位最近更新的对话', async (t) => {
  const { act, view, path, reopen, active } = fixture(t, async () => ({ text: '完成' }))
  const folder = mkdtempSync(join(path, '项目 A '))
  const alias = join(path, 'alias')
  symlinkSync(folder, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const open = (dir) => act('project', { kind: 'local', dirs: [dir], tid: undefined })
  open(alias)
  const project = view().projects[0]
  assert.equal(project.name, basename(folder))
  assert.deepEqual(project.dirs, [realpathSync(folder)])
  const first = view().active
  act('chat')
  assert.equal(view().active, first)
  act('send', { agent: 'claude', text: '开始', confirmed: true })
  await tick()
  act('chat')
  const second = view().active
  assert.notEqual(first, second)
  assert.equal(active().pid, project.id)
  act('select', { tid: first })
  act('send', { agent: 'claude', text: '继续', confirmed: true })
  await tick()
  act('project', { kind: 'demo', name: '其他项目' })
  reopen()
  open(folder + '/.')
  assert.equal(view().active, first)
  const alternateCase = folder.replace('项目 A ', '项目 a ')
  if (existsSync(alternateCase)) {
    open(alternateCase)
    assert.equal(view().active, first)
  }
  assert.equal(view().projects.filter((p) => !p.demo).length, 1)
  assert.equal(view().threads.filter((x) => x.pid === project.id).length, 2)
  assert.throws(() => open('relative'), /绝对路径/)
  const file = join(folder, 'file.txt')
  writeFileSync(file, '')
  assert.throws(() => open(file), /文件夹/)
  assert.throws(() => act('project', { kind: 'local', dirs: [path, folder] }), /一个/)
})
test('旧数据仅迁入原有对话，保留无成员的记录、任务、原生恢复游标，重复打开不增生', async (t) => {
  const calls = []
  const { act, view, active, reopen, state } = fixture(t, async (args) => {
    calls.push(args)
    return { sessionId: args.sessionId, text: '已恢复' }
  })
  act('project', { kind: 'virtual', name: 'A' })
  const pid = active().pid
  const chat = (rid) => ({ ...thread(pid), rid })
  const a = chat('one')
  const b = chat('one')
  const c = chat('two')
  const d = chat('')
  a.messages = [
    { role: 'claude', text: '原生历史' },
    { role: 'codex', text: '新增内容' },
  ]
  a.sessions.claude = { sessionId: 'old-id', cursor: 1 }
  const job = { id: 'job-1', status: 'done', detail: '完成', tid: a.id }
  const note = { pid, tid: a.id, rid: 'one', demo: false, scope: 'requirement', source: '原始来源' }
  const legacy = {
    active: a.id,
    projects: [{ id: pid, name: 'A', demo: false, dirs: [join(state, 'projects', pid)] }],
    requirements: [
      {
        pid,
        id: 'one',
        title: '旧主题',
        goal: '目标甲',
        decision: '决策甲',
        tasks: [
          { title: '事项甲', done: true },
          { title: '事项乙', done: false },
        ],
      },
      { pid, id: 'two', title: '另一个主题', goal: '目标乙', tasks: [] },
      { pid, id: 'orphan', title: '无成员记录', goal: '目标丙' + '🧭'.repeat(1400), tasks: [] },
    ],
    threads: [a, b, c, d],
    jobs: [job],
    memory: [
      { ...note, id: 'm1', text: '旧共享' },
      { ...note, id: 'm2', text: '过期内容', expired: true },
      { ...note, id: 'm3', text: '会话私有', scope: 'chat' },
      { ...note, id: 'm4', text: '全项目', scope: 'project' },
      { ...note, id: 'm5', text: '孤立内容', rid: 'orphan' },
    ],
  }
  reopen(legacy)
  const migrated = view()
  assert.equal(migrated.active, a.id)
  assert.equal(migrated.threads.length, 5)
  assert.deepEqual(migrated.jobs, [job])
  assert.deepEqual(active().messages, a.messages)
  assert.deepEqual(active().resumable, ['claude'])
  assert.doesNotMatch(JSON.stringify(migrated), /old-id|requirement|"rid"/)
  assert.equal(new Set(migrated.memory.map((m) => m.id)).size, migrated.memory.length)
  assert.ok(migrated.memory.every((m) => m.text.length <= 2000))
  assert.ok(migrated.memory.map((m) => m.text).join('').includes(legacy.requirements[2].goal))
  const recovered = migrated.threads.find((x) => x.title === '无成员记录')
  reopen()
  const backups = readdirSync(state).filter((x) => x.startsWith('before-folders-'))
  assert.equal(backups.length, 1)
  const backup = new DatabaseSync(join(state, backups[0], 'nexo.sqlite'), { readOnly: true })
  try {
    assert.deepEqual(JSON.parse(backup.prepare('SELECT body FROM workspace WHERE k=1').get().body), legacy)
  } finally {
    backup.close()
  }
  assert.deepEqual(view().memory, migrated.memory)
  assert.deepEqual(view().threads, migrated.threads)
  const preview = (x) => act('preview', { tid: x.id, agent: 'claude' }).text
  assert.match(preview(a), /会话私有/)
  for (const x of [a, b]) {
    const text = preview(x)
    for (const item of ['旧共享', '全项目', '决策甲', '目标甲', '完成 · 事项甲', '待办 · 事项乙'])
      assert.ok(text.includes(item))
    assert.doesNotMatch(text, /过期内容|目标乙|目标丙|孤立内容/)
  }
  assert.doesNotMatch(preview(b), /会话私有/)
  assert.match(preview(c), /目标乙/)
  assert.match(preview(recovered), /孤立内容/)
  assert.match(preview(recovered), /目标丙/)
  assert.throws(() => act('memory', { tid: c.id, id: 'm1', remove: true }))
  act('memory', { tid: a.id, id: 'm1', remove: true })
  assert.match(preview(b), /旧共享/)
  act('chat')
  for (const x of [c, d, recovered, active()]) {
    assert.match(preview(x), /全项目/)
    assert.doesNotMatch(preview(x), /会话私有|决策甲|旧共享|目标甲/)
  }
  act('send', { tid: a.id, agent: 'claude', confirmed: true, text: '继续' })
  await tick()
  assert.equal(calls[0].cwd, realpathSync.native(join(state, 'projects', pid)))
  assert.equal(calls[0].sessionId, 'old-id')
  assert.doesNotMatch(calls[0].prompt, /原生历史/)
  assert.match(calls[0].prompt, /新增内容/)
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
  assert.doesNotMatch(active().messages.at(-1).text, /需求/)
})
test('预算保留最新指令与对话信息、指明省略内容，并清理常见敏感字段', () => {
  const s = seed(),
    t = s.threads[0]
  t.messages.push({ role: 'user', text: 'x'.repeat(8000) })
  const h = handoff(s, t, 'claude', '先测试', 500)
  assert.ok(h.text.length <= 500)
  assert.ok(h.omitted)
  assert.match(h.text, /先测试/)
  assert.doesNotMatch(h.text, /需求/)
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
test('未确认、过期预览和旧版操作被拒绝，模型不会启动', (t) => {
  const { act, path, active } = fixture(t)
  execFileSync('git', ['init', '--quiet'], { cwd: path })
  act('project', { kind: 'local', dirs: [path] })
  for (const type of ['assign', 'edit', 'upgrade', 'task'])
    assert.throws(() => act(type), /操作不存在/)
  assert.throws(() => act('memory', { scope: 'requirement', text: '旧版' }))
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
