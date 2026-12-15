import { useEffect, useRef, useState } from 'preact/hooks'
import { Button, Dialog, labels, scopes, Avatar, Pick } from './common'
import { Check, ChevronRight, FolderOpen, Star, GitFork, Pencil, RefreshCw } from 'lucide-preact'

const titles = {
  rename: '重命名对话',
  search: '搜索',
  favorites: '收藏',
  memory: '保存记忆',
  agents: '切换 Agent',
  handoff: '交接预览',
  more: '对话操作',
  confirm: '确认本次调用',
  options: '模型与推理',
  mode: '工作模式',
}
function OpenFolder({ act, query, close, show }) {
  const [path, setPath] = useState('')
  const [pending, setPending] = useState('')
  const [hint, setHint] = useState('')
  const busy = useRef(false)
  async function run(action) {
    if (busy.current) return
    busy.current = true
    setPending(action)
    setHint('')
    try {
      if (action === 'browse') {
        const result = await query('pickFolder')
        if (result?.path) setPath(result.path)
        else if (result?.path !== '') setHint('无法选择文件夹，请手动粘贴本机路径。')
      } else if (await act('project', { kind: 'local', dirs: [path.trim()] })) {
        close()
        show('')
      }
    } finally {
      busy.current = false
      setPending('')
    }
  }
  function submit(e) {
    e.preventDefault()
    if (path.trim()) run('open')
  }
  return (
    <Dialog title="打开文件夹" close={close}>
      <form onSubmit={submit}>
        <div class="line">
          <label for="folder-path">本机文件夹路径</label>
          <Button cl="outline" icon={FolderOpen} disabled={!!pending} go={() => run('browse')}>
            {pending === 'browse' ? '选择中…' : '浏览'}
          </Button>
        </div>
        <input
          id="folder-path"
          name="path"
          autoFocus
          required
          autoComplete="off"
          spellCheck={false}
          placeholder="粘贴文件夹的绝对路径"
          value={path}
          disabled={!!pending}
          onInput={(e) => {
            setPath(e.target.value)
            setHint('')
          }}
        />
        {hint && (
          <div class="warn" role="alert">
            {hint}
          </div>
        )}
        <p>文件夹名称将用作项目名称。请仅打开可信的文件夹。</p>
        <div class="actions">
          <Button go={close}>取消</Button>
          <button class="primary" disabled={!!pending || !path.trim()}>
            {pending === 'open' ? '打开中…' : '打开'}
          </button>
        </div>
      </form>
    </Dialog>
  )
}
export function Modals(props) {
  return props.modal === 'project' ? <OpenFolder {...props} /> : <ChatModal {...props} />
}
function ChatModal({
  modal,
  menu,
  s,
  p,
  t,
  act,
  query,
  close,
  show,
  memory,
  target,
  setTarget,
  send,
  opts,
  setOpts,
  draft,
}) {
  const [key, setKey] = useState('')
  const [preview, setPreview] = useState()
  const [scope, setScope] = useState(memory?.scope || 'project')
  const [write, setWrite] = useState(false)
  const [effort, setEffort] = useState(opts.effort || '')
  const [model, setModel] = useState(opts.model || '')
  const changing = target !== t.agent
  const simple = ['rename', 'memory', 'options', 'confirm', 'handoff'].includes(modal)
  useEffect(() => {
    if (['handoff', 'confirm'].includes(modal))
      query('preview', { agent: target, latest: modal === 'confirm' ? draft : '' }).then(setPreview)
  }, [target, modal])
  async function submit(e) {
    e.preventDefault()
    if (modal === 'options') {
      setOpts({ ...opts, effort, model: model.trim() })
      close()
      return
    }
    if (modal === 'confirm') {
      if (!preview) return
      await send(write, preview?.stamp)
      return
    }
    if (modal === 'handoff') {
      if (!changing || (await act('switch', { agent: target }))) close()
      return
    }
    if (modal !== 'rename' && modal !== 'memory') return
    const data = Object.fromEntries(new FormData(e.currentTarget))
    if (await act(modal, modal === 'memory' ? { ...data, id: memory?.id, scope } : data)) {
      close()
      if (modal === 'memory') show('memory')
    }
  }
  const available = s.threads.filter((x) =>
    modal === 'favorites'
      ? x.favorite
      : !key ||
        [x.title, s.projects.find((p) => p.id === x.pid)?.name, ...x.messages.map((m) => m.text)]
          .join(' ')
          .toLowerCase()
          .includes(key.toLowerCase()),
  )
  return (
    <Dialog title={titles[modal]} close={close}>
      <form onSubmit={submit}>
        {modal === 'rename' && (
          <label>
            对话名称
            <input name="title" value={t.title} required maxLength="80" />
          </label>
        )}
        {modal === 'memory' && (
          <>
            {!memory?.id && <Pick label="记忆范围" value={scope} onChange={setScope} options={scopes} />}
            <label>
              记忆内容
              <textarea name="text" value={memory?.text?.slice(0, 2000)} rows="5" required maxLength="2000" />
            </label>
            <p>此范围内的新消息会携带有效记忆。请勿保存密码、密钥或个人凭据。</p>
          </>
        )}
        {['search', 'favorites'].includes(modal) && (
          <>
            {modal === 'search' && (
              <input
                autoFocus
                placeholder="搜索项目、对话和消息"
                onInput={(e) => setKey(e.target.value)}
              />
            )}
            {available.map((x) => (
              <Button
                cl="row"
                go={() => {
                  act('select', { tid: x.id })
                  close()
                  show('')
                }}
              >
                <span>{x.title}</span>
                <small>{s.projects.find((p) => p.id === x.pid)?.name}</small>
              </Button>
            ))}
            {!available.length && <p>{modal === 'favorites' ? '尚未收藏对话。' : '没有匹配的记录。'}</p>}
          </>
        )}
        {modal === 'more' && (
          <>
            <Button
              cl="row"
              icon={Star}
              go={() => {
                act('favorite')
                close()
              }}
            >
              {t.favorite ? '取消收藏' : '收藏对话'}
            </Button>
            <Button cl="row" icon={Pencil} go={() => menu('rename')}>
              重命名
            </Button>
            <Button
              cl="row"
              icon={GitFork}
              go={() => {
                act('fork')
                close()
              }}
            >
              从此处分叉
            </Button>
            <Button cl="row" icon={FolderOpen} go={() => menu('project')}>
              打开文件夹
            </Button>
          </>
        )}
        {modal === 'agents' &&
          Object.keys(labels).map((k) => {
            const info = s.agents.find((x) => x.id === k)
            return (
              <Button
                cl="row engine"
                go={() => {
                  setTarget(k)
                  menu('handoff', k)
                }}
              >
                <Avatar agent={k} />
                {labels[k]}
                <small>{p.demo ? '演示' : info?.version || '未发现'}</small>
                {k === t.agent ? <Check size={16} /> : <ChevronRight size={16} />}
              </Button>
            )
          })}
        {['handoff', 'confirm'].includes(modal) && (
          <>
            <div class="engine">
              <Avatar agent={target} />
              {labels[target]}
              <small>{p.demo ? '模拟交接' : preview?.mode}</small>
            </div>
            <pre class="preview">{preview ? preview.text : '准备中…'}</pre>
            {t.resumable.includes(target) && (
              <Button
                cl="outline"
                icon={RefreshCw}
                go={async () => {
                  if (await act('reset', { agent: target })) close()
                }}
              >
                下次使用新会话交接
              </Button>
            )}
            {modal === 'confirm' && (
              <>
                <p>
                  工作目录　{p.dirs[0]}
                  <br />
                  模型　{opts.model || 'CLI 默认'} ·
                  使用本机配置，可能产生费用。原生工具和钩子受本机配置影响。
                </p>
                {target === 'codex' ? (
                  <label class="task">
                    <input type="checkbox" checked={write} onChange={(e) => setWrite(e.target.checked)} />
                    仅本次请求工作区写入，最终权限由 CLI 决定
                  </label>
                ) : (
                  <p>Claude Code 仅开放读取、查找和检索工具。</p>
                )}
              </>
            )}
          </>
        )}
        {modal === 'options' && (
          <>
            <label>
              模型名称
              <input
                placeholder="留空使用 CLI 默认模型"
                maxLength="100"
                value={model}
                onInput={(e) => setModel(e.target.value)}
              />
            </label>
            <div class="line">
              推理强度
              <Pick
                value={effort}
                onChange={setEffort}
                label="推理强度"
                options={{ '': '默认', low: '低', medium: '中', high: '高' }}
              />
            </div>
            <p>{p.demo ? '当前为演示，选项仅预览。' : '实际支持范围由本机 CLI 和供应商决定。'}</p>
          </>
        )}
        {modal === 'mode' && (
          <>
            <Button
              cl="row"
              go={() => {
                setOpts({ ...opts, collaborate: false })
                close()
              }}
            >
              标准模式 {!opts.collaborate && <Check size={16} />}
            </Button>
            <Button
              cl="row"
              disabled={!p.demo}
              go={() => {
                setOpts({ ...opts, collaborate: true })
                close()
              }}
            >
              协作模式 · 仅演示 {opts.collaborate && <Check size={16} />}
            </Button>
            <p>协作演示会在任务中心生成一项待审批的审查任务。</p>
          </>
        )}
        {simple && (
          <div class="actions">
            <Button go={close}>取消</Button>
            <button class="primary" disabled={['handoff', 'confirm'].includes(modal) && !preview}>
              {{
                confirm: write ? '确认并请求写入' : '确认调用',
                handoff: changing ? '确认切换' : '完成',
              }[modal] || '保存'}
            </button>
          </div>
        )}
      </form>
    </Dialog>
  )
}
