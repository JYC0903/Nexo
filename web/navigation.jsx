import {
  PanelLeft,
  Plus,
  SquarePen,
  Search,
  ListChecks,
  Star,
  Settings,
  ChevronRight,
  Folder,
  FolderPlus,
  MessageSquare,
  Layers,
  ChevronDown,
  CircleDot,
  History,
} from 'lucide-preact'
import { Button } from './common'
export function Navigation({ s, t, act, show, menu, hide, fold, toggle, recent, setRecent }) {
  const pending = s.jobs.filter((j) => ['approval', 'running'].includes(j.status)).length
  function row(x, indent = '') {
    return (
      <Button
        cl={'row ' + indent + (x.id === t.id ? ' selected' : '')}
        go={() => {
          act('select', { tid: x.id })
          hide(true)
        }}
        title={x.title}
      >
        <MessageSquare size={15} />
        <span>{x.title}</span>
        {x.favorite && <Star size={13} />}
        {s.jobs.some((j) => j.tid === x.id && j.status === 'running') && <CircleDot size={12} />}
      </Button>
    )
  }
  function group(p) {
    const chats = s.threads.filter((x) => x.pid === p.id)
    const item = chats[0]
    const closed = fold[p.id] ?? p.id !== t.pid
    const Arrow = closed ? ChevronRight : ChevronDown
    return (
      <div class="project" key={p.id}>
        <div class="line">
          <Button cl="row heavy" go={() => toggle(p.id, closed)}>
            <Arrow size={14} />
            <Folder size={16} />
            <span>{p.name}</span>
          </Button>
          <Button
            title={'在 ' + p.name + ' 中新建对话'}
            icon={Plus}
            go={() => {
              act('chat', { tid: item.id })
              hide(true)
            }}
          />
        </div>
        {!closed && (
          <div class="tree">
            {s.requirements
              .filter((x) => x.pid === p.id)
              .map((r) => {
                const collapsed = fold[r.id] ?? r.id !== t.rid
                return (
                  <div key={r.id}>
                    <div class="line">
                      <Button cl="row req" title={r.title} go={() => toggle(r.id, collapsed)}>
                        {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                        <Layers size={15} />
                        <span>{r.title}</span>
                      </Button>
                      <Button
                        icon={Plus}
                        title={'在 ' + r.title + ' 中新建对话'}
                        go={() => {
                          act('chat', { tid: item.id, rid: r.id })
                          hide(true)
                        }}
                      />
                    </div>
                    {!collapsed && chats.filter((x) => x.rid === r.id).map((x) => row(x, 'child'))}
                  </div>
                )
              })}
            {chats.filter((x) => !x.rid).map((x) => row(x, 'plain'))}
          </div>
        )}
      </div>
    )
  }
  return (
    <aside class="sidebar">
      <div class="brand">
        <img src="/mark.svg" alt="" width="29" />
        Nexo <Button icon={PanelLeft} title="折叠侧栏" go={() => hide()} />
      </div>
      <nav>
        <Button
          icon={SquarePen}
          cl="row"
          go={() => {
            act('chat')
            hide(true)
          }}
        >
          新建对话<kbd>Ctrl ⇧ O</kbd>
        </Button>
        <Button icon={Search} cl="row" go={() => menu('search')}>
          搜索<kbd>Ctrl K</kbd>
        </Button>
        <Button icon={ListChecks} cl="row" go={() => show('jobs')}>
          任务中心 {!!pending && <b class="badge">{pending}</b>}
        </Button>
        <Button icon={Star} cl="row" go={() => menu('favorites')}>
          收藏
        </Button>
      </nav>
      <div class="line caption">
        <Button go={() => setRecent(!recent)}>
          {recent ? '最近会话' : '项目'}
          <ChevronDown size={14} />
        </Button>
        <Button title="打开项目" icon={FolderPlus} go={() => menu('project')} />
      </div>
      <div class="list">
        {recent
          ? [...s.threads].sort((a, b) => b.updated - a.updated).map((x) => row(x))
          : s.projects.map(group)}
      </div>
      <div class="foot">
        <Button icon={Settings} go={() => show('settings')}>
          设置
        </Button>
        <small>
          <i />
          本地服务
        </small>
      </div>
    </aside>
  )
}
