import { useState, useEffect } from 'preact/hooks'
import { X, Plus, Pencil, Trash2, Archive, RefreshCw, ArrowUpRight, Check, FolderOpen } from 'lucide-preact'
import { Button, Pick, labels, scopes, statuses, Avatar } from './common'

const titles = {
  requirement: '需求概览',
  jobs: '任务中心',
  memory: '共享记忆',
  changes: '文件变更',
  settings: '设置',
}
export function Details({ panel, s, t, p, r, act, menu, close, query, pref, setPref, editMemory }) {
  const [git, gitSet] = useState(null)
  const [task, setTask] = useState('')
  const [filter, setFilter] = useState('all')
  const refresh = () => query('changes').then(gitSet)
  useEffect(() => {
    if (panel === 'changes') refresh()
  }, [t.id, panel, t.updated])
  const memory = s.memory.filter(
    (m) =>
      m.demo === p.demo &&
      (m.scope === 'global' ||
        (m.pid === p.id &&
          (m.scope === 'project' ||
            (m.scope === 'requirement' && t.rid && m.rid === t.rid) ||
            (m.scope === 'chat' && m.tid === t.id)))),
  )
  const settings = (key, val) => setPref({ ...pref, [key]: val })
  const todo = s.jobs
    .filter((j) => filter === 'all' || j.status === filter)
    .sort((a, b) => Number(b.status === 'approval') - Number(a.status === 'approval'))
  return (
    <aside class="inspector">
      <header>
        <h3>{titles[panel]}</h3>
        <Button icon={X} title="关闭详情" go={close} />
      </header>
      <div class="content">
        {panel === 'requirement' &&
          (r ? (
            <>
              <div class="line">
                <h3>{r.title}</h3>
                <Button title="编辑需求" icon={Pencil} go={() => menu('edit')} />
              </div>
              <h4>目标</h4>
              <p>{r.goal}</p>
              <h4>关键决策</h4>
              <p>{r.decision || '暂无确认的决策'}</p>
              <h4>
                任务 {r.tasks.length > 0 && r.tasks.filter((x) => x.done).length + ' / ' + r.tasks.length}
              </h4>
              {r.tasks.map((x) => (
                <label class="task">
                  <input type="checkbox" checked={x.done} onChange={() => act('task', { id: x.id })} />
                  <span class={x.done ? 'done' : ''}>{x.title}</span>
                </label>
              ))}
              <form
                class="line"
                onSubmit={async (e) => {
                  e.preventDefault()
                  if (await act('task', { text: task })) setTask('')
                }}
              >
                <input
                  placeholder="添加任务"
                  value={task}
                  onInput={(e) => setTask(e.target.value)}
                  required
                />
                <button title="添加任务">
                  <Plus size={17} />
                </button>
              </form>
              <h4>最近工作</h4>
              {t.messages.some((m) => ['claude', 'codex', 'error'].includes(m.role)) ? (
                <p>
                  {t.messages
                    .findLast((m) => ['claude', 'codex', 'error'].includes(m.role))
                    .text.slice(0, 280)}
                </p>
              ) : (
                <p>当前对话还没有执行记录。</p>
              )}
              {r.tasks.some((x) => !x.done) && <p>下一步　{r.tasks.find((x) => !x.done).title}</p>}
              <h4>相关会话</h4>
              {s.threads
                .filter((x) => x.rid === r.id)
                .map((x) => (
                  <Button cl="row" icon={ArrowUpRight} go={() => act('select', { tid: x.id })}>
                    {x.title}
                  </Button>
                ))}
              <Button cl="outline" icon={Plus} go={() => act('chat', { rid: r.id })}>
                新建相关对话
              </Button>
            </>
          ) : (
            <>
              <p>当前是普通对话。升级为需求后可维护目标、决策和任务。</p>
              <Button cl="primary" go={() => menu('upgrade')}>
                升级为需求
              </Button>
              <Button go={() => menu('assign')}>归入已有需求</Button>
            </>
          ))}
        {panel === 'jobs' && (
          <>
            <Pick
              label="筛选任务"
              value={filter}
              options={{ all: '全部任务', ...statuses }}
              onChange={setFilter}
            />
            {!todo.length && <p>暂无任务</p>}
            {todo.map((j) => (
              <section class="record">
                <div class="line">
                  <small>
                    {labels[j.agent]} {j.demo ? ' · 演示' : ''}
                  </small>
                  <b class={'status ' + j.status}>{statuses[j.status]}</b>
                </div>
                <Button
                  cl="jobtitle"
                  go={() => {
                    act('select', { tid: j.tid })
                    close()
                  }}
                >
                  {j.title}
                  <ArrowUpRight size={14} />
                </Button>
                <p>{j.detail}</p>
                {j.status === 'approval' && (
                  <div class="actions">
                    <Button go={() => act('approve', { id: j.id, tid: j.tid, allow: false })}>拒绝</Button>
                    <Button cl="primary" go={() => act('approve', { id: j.id, tid: j.tid, allow: true })}>
                      允许一次
                    </Button>
                  </div>
                )}
                {j.status === 'running' && (
                  <Button cl="outline" go={() => act('cancel', { id: j.id, tid: j.tid })}>
                    停止
                  </Button>
                )}
              </section>
            ))}
          </>
        )}
        {panel === 'memory' && (
          <>
            <div class="line">
              <span>
                {p.name} · {memory.length} 条
              </span>
              <Button icon={Plus} cl="outline" go={() => editMemory({})}>
                添加记忆
              </Button>
            </div>
            {!memory.length && <p>此范围暂无记忆。可在消息旁保存一条。</p>}
            {memory.map((m) => (
              <section class="record">
                <small>
                  {scopes[m.scope]}记忆 {m.expired ? ' · 已过期' : ''}
                </small>
                <p class={m.expired ? 'done' : ''}>{m.text}</p>
                <small>{m.source}</small>
                <div class="line">
                  <Button
                    cl="link"
                    go={() => {
                      act('select', { tid: m.tid })
                      close()
                    }}
                  >
                    来源会话
                  </Button>
                  <div class="actions">
                    <Button icon={Pencil} title="编辑记忆" go={() => editMemory(m)} />
                    <Button
                      icon={m.expired ? RefreshCw : Archive}
                      title={m.expired ? '恢复记忆' : '标为过期'}
                      go={() => act('memory', { id: m.id, expire: true })}
                    />
                    <Button
                      icon={Trash2}
                      title="删除记忆"
                      go={() =>
                        confirm('从 Nexo 删除这条记忆？已发送的原生上下文不会撤回。') &&
                        act('memory', { id: m.id, remove: true })
                      }
                    />
                  </div>
                </div>
              </section>
            ))}
          </>
        )}
        {panel === 'changes' && (
          <>
            <div class="line">
              <b>{p.name}</b>
              <Button icon={RefreshCw} title="刷新变更" go={refresh} />
            </div>
            {t.git && (
              <>
                <h4>上次执行</h4>
                <pre>{t.git}</pre>
              </>
            )}
            {git && (
              <>
                <h4>当前工作区</h4>
                <pre>{git.git}</pre>
                {t.git && git.git !== t.git && <p class="warn">仓库状态已有变化，请复核先前的结论。</p>}
                <h4>{p.demo ? '演示差异' : '已跟踪文件相对 HEAD 的差异'}</h4>
                <div class="diff">
                  {git.diff
                    ? git.diff
                        .split('\n')
                        .map((x) => (
                          <code class={x.startsWith('+') ? 'add' : x.startsWith('-') ? 'del' : ''}>
                            {x + '\n'}
                          </code>
                        ))
                    : '没有可显示的差异'}
                </div>
              </>
            )}
          </>
        )}
        {panel === 'settings' && (
          <>
            <h4>外观</h4>
            <div class="line">
              主题
              <Pick
                label="主题"
                value={pref.theme}
                onChange={(v) => settings('theme', v)}
                options={{ light: '浅色', dark: '深色', system: '跟随系统' }}
              />
            </div>
            <div class="line">
              消息密度
              <Pick
                label="消息密度"
                value={pref.density}
                onChange={(v) => settings('density', v)}
                options={{ compact: '极简', normal: '标准', detail: '详细' }}
              />
            </div>
            <h4>本机 Agent</h4>
            {s.agents.map((a) => (
              <div class="engine">
                <Avatar agent={a.id} />
                {labels[a.id]}
                <small>{a.available ? a.version : '未发现'}</small>
              </div>
            ))}
            <Button cl="outline" icon={RefreshCw} go={() => act('discover')}>
              重新检测
            </Button>
            <p>复用本机 CLI 配置。版本检测不验证登录或余额。切换供应商后建议新建原生会话。</p>
            <h4>项目目录</h4>
            <pre>{p.dirs.join('\n') || '演示项目，不调用本地模型。'}</pre>
            <Button cl="outline" icon={FolderOpen} go={() => menu('project')}>
              打开项目
            </Button>
            <h4>连接</h4>
            <p>仅本机访问 · 远程访问已关闭</p>
          </>
        )}
      </div>
    </aside>
  )
}
