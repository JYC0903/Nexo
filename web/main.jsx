import { render } from 'preact'
import { useState, useEffect, useRef } from 'preact/hooks'
import {
  PanelLeft,
  ChevronRight,
  Brain,
  FileDiff,
  Ellipsis,
  ArrowUp,
  ChevronDown,
  Plus,
  SlidersHorizontal,
  Square,
  Workflow,
  ArrowLeftRight,
  X,
  FolderOpen,
} from 'lucide-preact'
import { Button, ChatMessage, labels, Avatar } from './common'
import { Navigation } from './navigation'
import { Details } from './details'
import { Modals } from './dialogs'
import './style.css'

const small = () => window.innerWidth <= 760
function local(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback
  } catch {
    return fallback
  }
}
function remember(key, init) {
  const [val, set] = useState(() => local(key, init))
  useEffect(() => {
    localStorage.setItem(key, JSON.stringify(val))
  }, [val])
  return [val, set]
}
async function api(body) {
  const res = await fetch('/api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const json = await res.json()
  if (!res.ok) throw Error(json.error)
  return json
}
function App() {
  const [s, set] = useState()
  const [error, fail] = useState('')
  const [offline, disconnect] = useState(false)
  const [panel, setPanel] = useState('')
  const [modal, setModal] = useState('')
  const [target, setTarget] = useState('')
  const [memory, setMemory] = useState({})
  const [nav, setNav] = useState(!small())
  const [recent, setRecent] = useState(false)
  const [fold, setFold] = remember('fold', {})
  const [pref, setPref] = remember('prefs', { theme: 'light', density: 'normal' })
  const [drafts, setDraft] = useState({})
  const [settings, configure] = useState({})
  const pending = useRef(false)
  const scroll = useRef()
  const input = useRef()
  const t = s?.threads.find((x) => x.id === s.active)
  const p = s?.projects.find((x) => x.id === t.pid)
  const [picking, setPicking] = useState(false)
  const busy = s?.jobs.find((x) => x.tid === t.id && x.status === 'running')
  const draft = drafts[t?.id] || ''
  const key = t?.id + t?.agent
  const opts = settings[key] || {}
  function setOpts(o) {
    configure({ ...settings, [key]: o })
  }
  function change(text) {
    setDraft((old) => ({ ...old, [t.id]: text }))
  }
  function accept(response) {
    if (response?.threads) set((prev) => (!prev || prev.revision <= response.revision ? response : prev))
  }
  useEffect(() => {
    let ended = false,
      timer,
      rev
    async function poll() {
      try {
        const data = await api({ type: rev ? 'poll' : 'state', revision: rev })
        if (ended) return
        if (data.revision) rev = data.revision
        accept(data)
        disconnect(false)
      } catch {
        disconnect(true)
        rev = undefined
      }
      if (!ended) timer = setTimeout(poll, 1800)
    }
    poll()
    return () => {
      ended = true
      clearTimeout(timer)
    }
  }, [])
  useEffect(() => {
    const handle = () => setNav(!small())
    const mq = matchMedia('(max-width:760px)')
    mq.addEventListener('change', handle)
    return () => mq.removeEventListener('change', handle)
  }, [])
  useEffect(() => {
    const el = scroll.current
    if (el) el.scrollTop = el.scrollHeight
  }, [t?.id, t?.messages.length])
  useEffect(() => {
    const el = scroll.current
    if (!el) return
    let pinned = true
    const onScroll = () => {
      pinned = el.scrollHeight - el.scrollTop - el.clientHeight < 32
    }
    el.addEventListener('scroll', onScroll)
    const observer = new ResizeObserver(() => {
      if (pinned) el.scrollTop = el.scrollHeight
    })
    observer.observe(el)
    return () => {
      observer.disconnect()
      el.removeEventListener('scroll', onScroll)
    }
  }, [t?.id, t?.messages.length])
  useEffect(() => {
    if (!t) return
    setFold((prev) => ({ ...prev, [t.pid]: false }))
    setModal('')
    setMemory({})
  }, [t?.id])
  useEffect(() => {
    const el = input.current
    if (el) {
      el.style.height = 'auto'
      el.style.height = Math.min(180, el.scrollHeight) + 'px'
    }
  }, [draft, t?.id])
  useEffect(() => {
    const onkey = (e) => {
      if (e.key === 'Escape') {
        if (modal) setModal('')
        else if (panel) setPanel('')
        else if (small()) setNav(false)
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        menu('search')
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'o' && t) {
        e.preventDefault()
        act('chat')
      }
    }
    window.addEventListener('keydown', onkey)
    return () => window.removeEventListener('keydown', onkey)
  })
  async function query(type, data = {}) {
    try {
      return await api({ tid: t.id, type, ...data })
    } catch (e) {
      fail(e.message)
    }
  }
  async function act(type, data = {}) {
    const result = await query(type, data)
    if (result) {
      accept(result)
      fail('')
      if (type === 'chat') {
        setModal('')
        setPanel('')
        input.current?.focus()
      }
      if (type === 'project' || type === 'chat') {
        if (type === 'project') setRecent(false)
        const active = result.threads.find((x) => x.id === result.active)
        if (active) setFold((prev) => ({ ...prev, [active.pid]: false }))
      }
      if (['select', 'chat', 'project', 'fork'].includes(type)) hide(true)
      return true
    }
    return false
  }
  async function openFolder() {
    if (picking) return
    setPicking(true)
    fail('')
    try {
      const picked = await query('pickFolder')
      if (!picked) {
        menu('project')
        return
      }
      if (!picked.path) return
      if (await act('project', { kind: 'local', dirs: [picked.path] })) {
        setPanel('')
        setModal('')
        input.current?.focus()
      }
    } finally {
      setPicking(false)
    }
  }
  function hide(onlySmall = false) {
    if (!onlySmall || small()) setNav(false)
  }
  function menu(m, k = t?.agent) {
    hide(true)
    setTarget(k)
    setModal(m)
  }
  function show(k) {
    hide(true)
    if (k === 'handoff') menu('handoff')
    else setPanel(k)
  }
  function editMemory(m) {
    setMemory(m)
    menu('memory')
  }
  async function send(write = false, stamp) {
    if (pending.current || !draft.trim() || busy) return
    pending.current = true
    try {
      if (await act('send', { text: draft, agent: t.agent, ...opts, write, stamp, confirmed: !p.demo })) {
        change('')
        setModal('')
        if (opts.collaborate && p.demo) show('jobs')
        input.current?.focus()
      }
    } finally {
      pending.current = false
    }
  }
  function submit() {
    if (!draft.trim() || busy) return
    if (p.demo) send()
    else menu('confirm')
  }
  if (!s) return <div class="loading">{offline ? '本机服务未连接，正在重试…' : '正在打开 Nexo…'}</div>
  const info = { s, t, p, act, menu, query, show }
  const notice = offline ? '本机服务已断开，正在重新连接。' : error || s.warning
  return (
    <div class={'layout ' + pref.theme + (panel ? ' withPanel' : '')}>
      {nav && (
        <>
          <div class="navmask" onClick={() => hide()} />
          <Navigation
            {...info}
            hide={hide}
            openFolder={openFolder}
            picking={picking}
            fold={fold}
            toggle={(id, state) => setFold({ ...fold, [id]: !state })}
            recent={recent}
            setRecent={setRecent}
          />
        </>
      )}
      <main>
        <header class="top">
          {!nav && <Button icon={PanelLeft} title="打开侧栏" go={() => setNav(true)} />}
          <div class="crumbs">
            <Button title={p.dirs[0] || p.name} go={() => menu('project')}>{p.name}</Button>
            <ChevronRight size={14} />
            <Button cl="current" title={t.title} go={() => menu('rename')}>
              {t.title}
            </Button>
            {p.demo && <span class="demo">演示</span>}
          </div>
          <div class="bar">
            <Button
              title="文件变更"
              cl={panel === 'changes' ? 'selected' : ''}
              icon={FileDiff}
              go={() => show(panel === 'changes' ? '' : 'changes')}
            />
            <Button
              title="共享记忆"
              cl={panel === 'memory' ? 'selected' : ''}
              icon={Brain}
              go={() => show(panel === 'memory' ? '' : 'memory')}
            />
            <Button title="对话操作" icon={Ellipsis} go={() => menu('more')} />
          </div>
        </header>
        <div class="scroll" ref={scroll}>
          <div class="stream">
            {!t.messages.length && (
              <div class="blank">
                <img width="44" src="/mark.svg" alt="" />
                <h2>{p.demo ? '打开文件夹，开始对话' : p.name}</h2>
                <p>{p.demo ? '选择本机文件夹即可创建项目。留在演示中只会收到模拟回复。' : p.dirs[0]}</p>
                {p.demo && (
                  <div class="actions">
                    <Button icon={FolderOpen} cl="primary" go={openFolder} disabled={picking}>
                      打开文件夹
                    </Button>
                    <Button go={() => menu('project')} disabled={picking}>输入路径</Button>
                  </div>
                )}
              </div>
            )}
            {t.messages.map((m, i) => (
              <ChatMessage
                key={t.id + i}
                m={m}
                act={act}
                last={i === t.messages.length - 1}
                show={show}
                remember={(text) => editMemory({ text })}
                density={pref.density}
              />
            ))}
            {busy && (
              <div class="engine">
                <Avatar agent={busy.agent} />
                {busy.detail}
              </div>
            )}
          </div>
        </div>
        <div class="bottom">
          <div class="composer">
            <textarea
              ref={input}
              value={draft}
              aria-label="消息"
              rows="1"
              maxLength="4000"
              placeholder={'给 ' + labels[t.agent] + ' 发送消息…'}
              onInput={(e) => change(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
                  e.preventDefault()
                  submit()
                }
              }}
            />
            <div class="controls">
              <Button title="更多操作" icon={Plus} go={() => menu('more')} />
              <Button title="切换 Agent" cl="agent" disabled={!!busy} go={() => menu('agents')}>
                <Avatar agent={t.agent} />
                {labels[t.agent]}
                <ChevronDown size={13} />
              </Button>
              <Button title="模型与推理" cl="model" go={() => menu('options')}>
                <SlidersHorizontal size={15} />
                <span>
                  {opts.model || '默认模型'}
                  {opts.effort ? ' · ' + opts.effort : ''}
                </span>
                <ChevronDown size={13} />
              </Button>
              <Button title="工作模式" cl="mode" go={() => menu('mode')}>
                <Workflow size={16} />
                <span>{opts.collaborate ? '协作' : '标准'}</span>
                <ChevronDown size={13} />
              </Button>
              <Button icon={ArrowLeftRight} title="交接预览" cl="previewbtn" go={() => menu('handoff')} />
              {busy ? (
                <Button cl="send" title="停止任务" icon={Square} go={() => act('cancel', { id: busy.id })} />
              ) : (
                <Button
                  cl="send"
                  title="发送"
                  icon={ArrowUp}
                  disabled={!draft.trim() || offline}
                  go={submit}
                />
              )}
            </div>
          </div>
          <div class="hint">
            {p.demo
              ? '演示项目 · 使用模拟回复'
              : '本机 CLI · ' + (t.agent === 'claude' ? '分析与审查' : '发送前确认权限')}
            <span>Enter 发送　Shift + Enter 换行</span>
          </div>
        </div>
      </main>
      {panel && (
        <Details
          key={panel + t.id}
          {...info}
          panel={panel}
          close={() => setPanel('')}
          pref={pref}
          setPref={setPref}
          editMemory={editMemory}
        />
      )}
      {modal && (
        <Modals
          key={modal}
          {...info}
          modal={modal}
          close={() => setModal('')}
          memory={memory}
          target={target}
          setTarget={setTarget}
          send={send}
          opts={opts}
          setOpts={setOpts}
          draft={draft}
        />
      )}
      {notice && (
        <div role="alert" class="toast">
          {notice}
          <Button icon={X} title="关闭提示" go={() => fail('')} />
        </div>
      )}
    </div>
  )
}
render(<App />, document.getElementById('app'))
