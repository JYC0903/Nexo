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
  FolderOpen,
  TextCursorInput,
  MessageSquare,
  ChevronDown,
  CircleDot,
} from 'lucide-preact'
import { Button } from './common'
export function Navigation({ s, t, act, show, menu, hide, fold, toggle, recent, setRecent, openFolder, picking }) {
  const pending = s.jobs.filter((j) => ['approval', 'running'].includes(j.status)).length
  function row(x) {
    return (
      <Button
        key={x.id}
        cl={x.id === t.id ? 'row selected' : 'row'}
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
    const item = chats.find((x) => x.id === t.id) || chats[0]
    const closed = fold[p.id] ?? p.id !== t.pid
    const Arrow = closed ? ChevronRight : ChevronDown
    return (
      <div class="project" key={p.id}>
        <div class="line">
          <Button cl="row heavy" title={p.dirs[0] || p.name} aria-expanded={!closed} go={() => toggle(p.id, closed)}>
            <Arrow size={14} />
            <Folder size={16} />
            <span>{p.name}</span>
            {p.demo && <small>演示</small>}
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
        {!closed && <div class="tree">{chats.map(row)}</div>}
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
        <div class="line folder-actions">
          <Button cl="row" icon={FolderOpen} go={openFolder} disabled={picking}>
            {picking ? '选择文件夹中…' : '打开文件夹'}
          </Button>
          <Button icon={TextCursorInput} title="输入文件夹路径" go={() => menu('project')} disabled={picking} />
        </div>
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
