import { useState } from 'preact/hooks'
import { X, ChevronDown, Sparkles, Terminal, Check, Clipboard, BookmarkPlus } from 'lucide-preact'
import { marked } from 'marked'
import DOMPurify from 'dompurify'

export const labels = { claude: 'Claude Code', codex: 'Codex' }
export const scopes = { global: '全局', project: '项目', requirement: '需求', chat: '会话' }
export const statuses = {
  approval: '待审批',
  running: '执行中',
  done: '已完成',
  cancelled: '已停止',
  error: '异常',
}
export function Avatar({ agent }) {
  const Icon = agent === 'claude' ? Sparkles : Terminal
  return (
    <span class={'avatar ' + agent}>
      <Icon size={17} />
    </span>
  )
}
export function Button({ icon: Icon, title, children, cl = '', go, ...props }) {
  return (
    <button type="button" class={cl} onClick={go} title={title} aria-label={title} {...props}>
      {Icon && <Icon size={17} />}
      {children}
    </button>
  )
}
export function Pick({ label, value, onChange, options }) {
  return (
    <label class="pick">
      <span>{options[value]}</span>
      <ChevronDown size={13} />
      <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
        {Object.entries(options).map(([k, v]) => (
          <option value={k}>{v}</option>
        ))}
      </select>
    </label>
  )
}
export function Dialog({ title, close, children }) {
  return (
    <div class="backdrop" onClick={(e) => e.target === e.currentTarget && close()}>
      <section role="dialog" aria-modal="true" aria-label={title} class="modal">
        <header>
          <h3>{title}</h3>
          <Button title="关闭" icon={X} go={close} />
        </header>
        {children}
      </section>
    </div>
  )
}
export function Copy({ text }) {
  const [ok, set] = useState(false)
  return (
    <Button
      icon={ok ? Check : Clipboard}
      title="复制"
      go={async () => {
        try {
          await navigator.clipboard.writeText(text)
          set(true)
          setTimeout(() => set(false), 1400)
        } catch {
          window.alert('请手动选择文字复制。')
        }
      }}
    />
  )
}
export function ChatMessage({ m, last, act, show, remember, density }) {
  if (m.role === 'switch')
    return (
      <div class="transfer">
        <span>
          {labels[m.from]}　→　{labels[m.to]}
        </span>
        <Button go={() => show('handoff')}>{m.text}</Button>
        {last && <Button go={() => act('undo')}>撤销</Button>}
      </div>
    )
  if (m.role === 'user')
    return (
      <div class="user">
        <div>{m.text}</div>
      </div>
    )
  if (m.role === 'error') return <div class="warn">{m.text}</div>
  const html = DOMPurify.sanitize(marked.parse(m.text, { breaks: true }), {
    ALLOWED_TAGS: [
      'p',
      'ul',
      'ol',
      'li',
      'strong',
      'em',
      'pre',
      'code',
      'blockquote',
      'br',
      'table',
      'thead',
      'tbody',
      'tr',
      'th',
      'td',
      'h1',
      'h2',
      'h3',
      'h4',
      'del',
      'hr',
    ],
    ALLOWED_ATTR: [],
  })
  return (
    <article>
      <div class="who">
        <Avatar agent={m.role} />
        <strong>{labels[m.role]}</strong>
        <small>{m.time}</small>
        <div class="tools">
          <Copy text={m.text} />
          <Button icon={BookmarkPlus} title="保存到记忆" go={() => remember(m.text)} />
        </div>
      </div>
      <div class="body" dangerouslySetInnerHTML={{ __html: html }} />
      {m.detail && density !== 'compact' && (
        <div class="execution">
          <details open={density === 'detail'}>
            <summary>{m.detail}</summary>
            <pre>{m.info}</pre>
          </details>
          {m.changes && (
            <Button cl="link" go={() => show('changes')}>
              查看变更
            </Button>
          )}
        </div>
      )}
    </article>
  )
}
