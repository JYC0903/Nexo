import { useEffect, useState } from 'preact/hooks'
import { Button, Dialog, labels, scopes, Avatar, Pick } from './common'
import {
  Check,
  ChevronRight,
  FolderOpen,
  Search,
  Star,
  GitFork,
  Layers,
  Pencil,
  Plus,
  ArrowRightLeft,
  RefreshCw,
} from 'lucide-preact'

const titles = {
  project: '打开项目',
  upgrade: '升级为需求',
  create: '新建需求',
  edit: '编辑需求',
  assign: '归入已有需求',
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
export function Modals({
  modal,
  menu,
  s,
  p,
  r,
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
  const [kind, setKind] = useState('local')
  const [key, setKey] = useState('')
  const [preview, setPreview] = useState()
  const [scope, setScope] = useState(memory?.scope || (r ? 'requirement' : 'project'))
  const [write, setWrite] = useState(false)
  const [effort, setEffort] = useState(opts.effort || '')
  const [model, setModel] = useState(opts.model || '')
  const changing = target !== t.agent
  const edit = modal === 'edit'
  const editingReq = ['upgrade', 'create', 'edit'].includes(modal)
  const first = t.messages.find((m) => m.role === 'user')?.text
  const simple = [
    'project',
    'upgrade',
    'create',
    'edit',
    'assign',
    'rename',
    'memory',
    'options',
    'confirm',
    'handoff',
  ].includes(modal)
  useEffect(() => {
    if (['handoff', 'confirm'].includes(modal))
      query('preview', { agent: target, latest: modal === 'confirm' ? draft : '' }).then(setPreview)
  }, [target, modal])
  async function submit(e) {
    e.preventDefault()
    const data = Object.fromEntries(new FormData(e.currentTarget))
    let ok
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
    if (modal === 'project')
      ok = await act('project', {
        ...data,
        kind,
        dirs: data.path
          ?.split(/\r?\n/)
          .map((x) => x.trim())
          .filter(Boolean),
      })
    else if (modal === 'memory') ok = await act('memory', { ...data, id: memory?.id, scope })
    else ok = await act(modal === 'create' ? 'upgrade' : modal, { ...data, create: modal === 'create' })
    if (ok) {
      close()
      if (editingReq || modal === 'assign') show('requirement')
      else if (modal === 'memory') show('memory')
      else if (modal === 'project') show('')
    }
  }
  const available = s.threads.filter((x) =>
    modal === 'favorites'
      ? x.favorite
      : !key ||
        [
          x.title,
          s.projects.find((p) => p.id === x.pid)?.name,
          s.requirements.find((r) => r.id === x.rid)?.title,
          ...x.messages.map((m) => m.text),
        ]
          .join(' ')
          .toLowerCase()
          .includes(key.toLowerCase()),
  )
  return (
    <Dialog title={titles[modal]} close={close}>
      <form onSubmit={submit}>
        {modal === 'project' && (
          <>
            <div class="segments">
              {Object.entries({ local: '本地目录', virtual: '虚拟项目', demo: '演示项目' }).map(([k, v]) => (
                <Button cl={kind === k ? 'selected' : ''} go={() => setKind(k)}>
                  {v}
                </Button>
              ))}
            </div>
            {kind === 'local' && (
              <label>
                目录绝对路径
                <textarea name="path" required placeholder="E:\ideaproject\Nexo" rows="2" />
              </label>
            )}
            <label>
              项目名称
              <input
                name="name"
                maxLength="80"
                required={kind !== 'local'}
                placeholder={kind === 'local' ? '默认使用文件夹名称' : '输入名称'}
              />
            </label>
            <p>
              {kind === 'local'
                ? '每行一个本机目录。首版只在第一个目录执行，附加目录仅登记。请仅打开可信项目。'
                : kind === 'demo'
                  ? '使用模拟数据，不调用本机 CLI。'
                  : '在独立数据目录创建工作区。Codex 仍会执行目录信任检查。'}
            </p>
          </>
        )}
        {editingReq && (
          <>
            <label>
              需求名称
              <input
                name="title"
                required
                maxLength="80"
                value={edit ? r.title : modal === 'upgrade' ? t.title : ''}
              />
            </label>
            <label>
              目标与验收条件
              <textarea
                name="goal"
                required
                maxLength="3000"
                rows="4"
                value={edit ? r.goal : modal === 'upgrade' ? first?.slice(0, 3000) : ''}
              />
            </label>
            {edit && (
              <label>
                已确认决策
                <textarea name="decision" rows="3" value={r.decision} maxLength="2000" />
              </label>
            )}
          </>
        )}
        {modal === 'assign' && (
          <label>
            当前项目
            <select name="rid" value={t.rid}>
              <option value="">普通对话</option>
              {s.requirements
                .filter((x) => x.pid === p.id)
                .map((x) => (
                  <option value={x.id}>{x.title}</option>
                ))}
            </select>
            <p>保留可见对话，下次发送会重新交接。</p>
          </label>
        )}
        {modal === 'rename' && (
          <label>
            对话名称
            <input name="title" value={t.title} required maxLength="80" />
          </label>
        )}
        {modal === 'memory' && (
          <>
            {!memory?.id && (
              <Pick
                label="记忆范围"
                value={scope}
                onChange={setScope}
                options={Object.fromEntries(Object.entries(scopes).filter(([k]) => r || k !== 'requirement'))}
              />
            )}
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
                placeholder="搜索项目、需求、对话和消息"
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
            {!r && (
              <Button cl="row" icon={Layers} go={() => menu('upgrade')}>
                升级为需求
              </Button>
            )}
            <Button cl="row" icon={ArrowRightLeft} go={() => menu('assign')}>
              归入已有需求
            </Button>
            <Button cl="row" icon={Plus} go={() => menu('create')}>
              新建需求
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
              打开项目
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
                project: '打开项目',
                confirm: write ? '确认并请求写入' : '确认调用',
                handoff: changing ? '确认切换' : '完成',
                upgrade: '升级为需求',
                create: '创建需求',
              }[modal] || '保存'}
            </button>
          </div>
        )}
      </form>
    </Dialog>
  )
}
