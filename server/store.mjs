import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, mkdtempSync, writeFileSync, renameSync, realpathSync, statSync } from 'node:fs'
import { join, isAbsolute, basename } from 'node:path'
import { execFileSync } from 'node:child_process'
import { seed, thread, clean, id, handoff, visibleMemory, promptFor } from './context.mjs'

export function gitInfo(cwd, diff = false) {
  const read = (...args) =>
    execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false', '-C', cwd, ...args], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3500,
      maxBuffer: 1500000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  try {
    const status = read('--no-optional-locks', 'status', '--short', '--branch').trimEnd()
    let head = '',
      changes = ''
    try {
      head = read('log', '-1', '--format=%h %s').trim()
    } catch {}
    let fingerprint = ''
    if (status.includes('\n')) {
      try {
        const patch = read('diff', '--no-ext-diff', '--no-textconv', 'HEAD', '--')
        if (patch) fingerprint = ' · ' + createHash('sha256').update(patch).digest('hex').slice(0, 12)
        if (diff) changes = patch
      } catch {
        if (diff) changes = '暂无 HEAD 差异，或差异超过限制。'
      }
    }
    const git = clean(head + fingerprint + '\n' + status)
      .trim()
      .slice(0, 5000)
    return {
      git,
      diff: clean(changes).slice(0, 70000) + (changes.length > 70000 ? '\n（差异过长，已截断）' : ''),
    }
  } catch {
    return { git: '无法读取 Git 状态，请检查目录和仓库。', diff: '' }
  }
}

function check(ok, msg = '请求无效') {
  if (!ok) throw new Error(msg)
}
function value(v, n = 200) {
  check(typeof v === 'string' && v.trim() && v.length <= n, '请填写内容，最多 ' + n + ' 字符')
  return clean(v.trim())
}
function prepare(s, p, t, agent, text) {
  const git = p.demo ? '' : gitInfo(p.dirs[0]).git
  const copy = { ...t, git }
  if (text && copy.title === '新对话') copy.title = text.slice(0, 24)
  const h = handoff(s, copy, agent, text)
  const stamp = createHash('sha256')
    .update(JSON.stringify([t.id, t.messages.length, agent, git, h]))
    .digest('hex')
  return { ...h, stamp, git }
}
function message(role, text, extra = {}) {
  return {
    role,
    text: clean(text),
    time: new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }),
    ...extra,
  }
}

// The old shared notes must never become project-wide. Copy them only to the
// conversations that could see them before migration, including expired notes.
function migrateChats(s, home, dir) {
  // Older virtual projects included the unexpanded home (e.g. /var on macOS).
  // Only expand that known prefix, never rebind a project to a changed symlink.
  for (const p of s.projects) {
    if (p.dirs[0] === join(home, 'projects', p.id)) p.dirs[0] = join(dir, 'projects', p.id)
  }
  function members(pid, rid, title = '历史记录') {
    const chats = s.threads.filter((t) => t.pid === pid && rid && t.rid === rid)
    if (chats.length) return chats
    // The last member may have moved elsewhere. Recover its notes separately.
    const recovered = { ...thread(pid, title), rid, updated: 0 }
    s.threads.push(recovered)
    return [recovered]
  }
  const notes = []
  for (const { id: rid, pid, title, goal, decision, tasks = [] } of s.requirements) {
    const demo = s.projects.find((p) => p.id === pid)?.demo
    const fields = [
      '主题 · ' + title,
      decision && '已确认决策 · ' + decision,
      goal && '目标 · ' + goal,
      ...tasks.map((x) => (x.done ? '完成 · ' : '待办 · ') + x.title),
    ].filter(Boolean)
    for (const t of members(pid, rid, title)) {
      for (const field of fields) {
        // Keep each entry editable in the 2,000 code unit memory editor.
        const parts = field.length > 2000 ? field.match(/[\s\S]{1,1000}/gu) : [field]
        for (const text of parts)
          notes.push({ id: id(), pid, tid: t.id, demo, scope: 'chat', text, source: '历史记录 · ' + title })
      }
    }
  }
  s.memory = s.memory.flatMap(({ rid, ...m }) => {
    if (m.scope !== 'requirement') return m
    const chats = members(m.pid, rid)
    const original = chats.find((t) => t.id === m.tid) || chats[0]
    return chats.map((t) => ({
      ...m,
      scope: 'chat',
      tid: t.id,
      id: t === original ? m.id : id(),
      sourceTid: m.tid,
    }))
  })
  s.memory = s.memory.concat(notes)
  for (const t of s.threads) delete t.rid
  delete s.requirements
}

export function openStore(home, run) {
  mkdirSync(home, { recursive: true })
  const dir = realpathSync.native(home)
  const db = new DatabaseSync(join(dir, 'nexo.sqlite'))
  db.exec('CREATE TABLE IF NOT EXISTS workspace(k INTEGER PRIMARY KEY, body TEXT NOT NULL)')
  const row = db.prepare('SELECT body FROM workspace WHERE k=1').get()
  const s = row ? JSON.parse(row.body) : seed()
  if (s.requirements) {
    // Preserve the original SQLite snapshot before the first write in the new format.
    const backup = mkdtempSync(join(dir, 'before-folders-'))
    db.prepare('VACUUM INTO ?').run(join(backup, 'nexo.sqlite'))
    migrateChats(s, home, dir)
  }
  const controllers = new Map()
  const save = () => {
    s.revision = (s.revision || 0) + 1
    db.prepare('INSERT OR REPLACE INTO workspace VALUES (1,?)').run(JSON.stringify(s))
    const md = s.memory
      .map((m) => {
        const p = s.projects.find((x) => x.id === m.pid)
        return [
          '## ' +
            (m.expired ? '[过期] ' : '') +
            [m.demo ? '演示' : '本地', m.scope, m.scope === 'global' ? '' : p?.name]
              .filter(Boolean)
              .join(' / '),
          m.text,
          '来源 ' + m.source + ' · ' + (m.sourceTid || m.tid),
        ].join('\n\n')
      })
      .join('\n\n')
    try {
      writeFileSync(join(dir, 'memory.md.tmp'), '# Nexo · 长期记忆\n\n' + md + '\n')
      renameSync(join(dir, 'memory.md.tmp'), join(dir, 'memory.md'))
      delete s.warning
    } catch {
      s.warning = '记忆已写入数据库，但 Markdown 导出失败，请检查数据目录。'
    }
  }
  for (const j of s.jobs)
    if (j.status === 'running') {
      j.status = 'error'
      j.detail = '服务已中断，请核对工作区和原生会话，未自动重试。'
    }
  save()
  function view() {
    return {
      ...s,
      threads: s.threads.map(({ sessions, ...t }) => ({ ...t, resumable: Object.keys(sessions) })),
    }
  }
  async function execute(t, p, j, opts) {
    const controller = new AbortController()
    controllers.set(j.id, controller)
    const timer = setTimeout(() => controller.abort(), 15 * 60 * 1000)
    try {
      const result = await run({
        ...opts,
        signal: controller.signal,
        onProgress: (note) => {
          if (j.status === 'running') {
            j.detail = clean(note).slice(0, 200)
            save()
          }
        },
      })
      if (controller.signal.aborted) throw new Error('执行已中止')
      check(result?.text, '没有收到有效回复，请核对原生状态。')
      t.git = gitInfo(p.dirs[0]).git
      t.messages.push(message(j.agent, result.text.slice(0, 120000), { detail: j.mode, info: t.git }))
      if (result.sessionId) t.sessions[j.agent] = { sessionId: result.sessionId, cursor: t.messages.length }
      else delete t.sessions[j.agent]
      j.status = 'done'
      j.detail = '执行完成'
    } catch (e) {
      j.status = controller.signal.aborted ? 'cancelled' : 'error'
      j.detail = controller.signal.aborted
        ? '已停止或超时，请核实可能留下的修改。'
        : clean(e.message).slice(0, 1000)
      t.messages.push(
        message(
          'error',
          j.detail + (opts.sessionId ? ' 可在交接预览中选择新会话，下次发送时重新交接。' : ''),
        ),
      )
    } finally {
      clearTimeout(timer)
      controllers.delete(j.id)
      j.finished = t.updated = Date.now()
      save()
    }
  }
  function act(a) {
    const tid = a.type === 'project' ? s.active : a.tid
    const t = s.threads.find((x) => x.id === tid)
    check(t, '请重新选择会话')
    const p = s.projects.find((x) => x.id === t.pid)
    const busy = s.jobs.some((x) => x.tid === t.id && x.status === 'running')
    const agent = a.agent
    const append = (x) => {
      s.threads.unshift(x)
      s.active = x.id
    }
    const validAgent = () => check(['codex', 'claude'].includes(agent), '未知 Agent')
    if (['switch', 'undo', 'send', 'reset'].includes(a.type)) check(!busy, '当前会话正在执行')
    switch (a.type) {
      case 'project': {
        const dirs = []
        if (a.kind === 'local') {
          check(Array.isArray(a.dirs) && a.dirs.length === 1, '请选择一个项目文件夹')
          const [d] = a.dirs
          check(typeof d === 'string' && isAbsolute(d) && !/^[/\\]{2}/.test(d), '请填写本机绝对路径')
          const path = realpathSync.native(d)
          check(statSync(path).isDirectory(), '请选择文件夹')
          const existing = s.projects.find((x) => !x.demo && x.dirs[0] === path)
          if (existing) {
            const latest = s.threads
              .filter((x) => x.pid === existing.id)
              .sort((a, b) => b.updated - a.updated)[0]
            if (latest) s.active = latest.id
            else append(thread(existing.id))
            break
          }
          dirs.push(path)
        } else check(['demo', 'virtual'].includes(a.kind))
        const name = dirs.length && !a.name ? clean(basename(dirs[0]) || dirs[0]) : value(a.name, 80)
        const pid = id()
        if (a.kind === 'virtual') {
          dirs.push(join(dir, 'projects', pid))
          mkdirSync(dirs[0], { recursive: true })
        }
        s.projects.unshift({ id: pid, name, demo: a.kind === 'demo', dirs })
        append(thread(pid))
        break
      }
      case 'select':
        s.active = t.id
        break
      case 'chat': {
        // Resolve against current state, even when several clicks carry the same stale tid.
        const reusable = (x) =>
          x.pid === p.id &&
          x.title === '新对话' &&
          !x.favorite &&
          x.messages.every((m) => m.role === 'switch') &&
          !s.memory.some((m) => m.scope === 'chat' && m.tid === x.id)
        const current = s.threads.find((x) => x.id === s.active)
        if (current && reusable(current)) return view()
        const blank = s.threads.find(reusable)
        if (blank) {
          s.active = blank.id
          break
        }
        const x = thread(p.id)
        x.agent = t.agent
        append(x)
        break
      }
      case 'fork': {
        const x = thread(p.id, t.title + ' · 分支')
        x.agent = t.agent
        x.messages = structuredClone(t.messages)
        append(x)
        break
      }
      case 'favorite':
        t.favorite = !t.favorite
        break
      case 'rename':
        t.title = value(a.title, 80)
        break
      case 'memory': {
        if (a.id) {
          const m = visibleMemory(s, t).find((x) => x.id === a.id)
          check(m)
          if (a.remove) s.memory.splice(s.memory.indexOf(m), 1)
          else if (a.expire) m.expired = !m.expired
          else m.text = value(a.text, 2000)
        } else {
          check(['global', 'project', 'chat'].includes(a.scope))
          s.memory.unshift({
            id: id(),
            tid: t.id,
            pid: t.pid,
            demo: p.demo,
            scope: a.scope,
            text: value(a.text, 2000),
            source: t.title + ' · ' + new Date().toLocaleDateString('zh-CN'),
          })
        }
        break
      }
      case 'changes':
        return p.demo ? { diff: t.diff || '', git: '演示数据 · 未修改磁盘' } : gitInfo(p.dirs[0], true)
      case 'preview':
        validAgent()
        return prepare(s, p, t, agent, a.latest ? value(a.latest, 4000) : '')
      case 'reset':
        validAgent()
        delete t.sessions[agent]
        break
      case 'switch':
        validAgent()
        check(t.agent !== agent)
        t.messages.push(message('switch', '已准备交接', { from: t.agent, to: agent }))
        t.agent = agent
        break
      case 'undo':
        check(t.messages.at(-1)?.role === 'switch')
        t.agent = t.messages.pop().from
        break
      case 'approve': {
        const j = s.jobs.find((x) => x.tid === t.id && x.id === a.id && x.demo && x.status === 'approval')
        check(j, '审批已失效')
        j.status = a.allow ? 'done' : 'cancelled'
        j.detail = a.allow ? '演示审批通过，未执行磁盘操作。' : '已拒绝'
        t.messages.push(message(j.agent, j.detail))
        break
      }
      case 'cancel': {
        const j = s.jobs.find((x) => x.tid === t.id && x.id === a.id && x.status === 'running')
        check(j && controllers.has(j.id), '任务已结束')
        controllers.get(j.id).abort()
        j.detail = '停止中…'
        break
      }
      case 'send': {
        const text = value(a.text, 4000)
        check(t.agent === agent, 'Agent 已变更，请重新确认')
        const write = a.write === true
        if (!p.demo) {
          check(a.confirmed === true, '需要确认原生调用')
          check(agent === 'codex' || !write, '仅 Codex 支持工作区写入')
          check(
            !s.jobs.some((x) => !x.demo && x.status === 'running'),
            '已有原生任务运行中，请等待完成，避免并发修改。',
          )
          check(!a.model || /^[a-zA-Z0-9][\w:./-]{0,99}$/.test(a.model), '模型名称格式错误')
          check(!a.effort || ['low', 'medium', 'high'].includes(a.effort))
          check(realpathSync(p.dirs[0]) === p.dirs[0], '项目路径已变更')
        }
        const h = prepare(s, p, t, agent, text)
        if (!p.demo && a.stamp !== undefined)
          check(h.stamp === a.stamp, '交接内容或 Git 状态已变化，请取消后重新发送并核对。')
        if (!p.demo) t.git = h.git
        if (t.title === '新对话') t.title = text.slice(0, 24)
        t.messages.push(message('user', text))
        t.updated = Date.now()
        const j = {
          id: id(),
          tid: t.id,
          demo: p.demo,
          agent,
          title: text.slice(0, 45),
          status: 'running',
          started: Date.now(),
          mode: h.mode,
          detail: '等待原生 CLI 响应…',
        }
        s.jobs.unshift(j)
        if (p.demo) {
          j.status = 'done'
          j.detail = '模拟回复，未调用模型。'
          t.messages.push(
            message(
              agent,
              '已记录「' +
                text.slice(0, 60) +
                '」。可以换一个 Agent 接着聊。\n\n这是演示回复，未执行本地操作。',
              { detail: '查看交接内容', info: h.text },
            ),
          )
          if (a.collaborate)
            s.jobs.unshift({
              ...j,
              id: id(),
              agent: agent === 'claude' ? 'codex' : 'claude',
              title: '协作审查 · ' + j.title,
              status: 'approval',
              detail: '等待允许模拟审查，仅演示。',
            })
        } else {
          save()
          void execute(t, p, j, {
            agent,
            cwd: p.dirs[0],
            write,
            model: a.model || undefined,
            effort: a.effort || undefined,
            prompt: promptFor(h),
            sessionId: t.sessions[agent]?.sessionId,
          })
        }
        break
      }
      default:
        throw new Error('操作不存在')
    }
    save()
    return view()
  }
  return {
    act,
    view,
    bump: () => {
      s.revision++
    },
    close: () => db.close(),
  }
}
