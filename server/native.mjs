import { execFile, spawn } from 'node:child_process'
import { constants, accessSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const windows = process.platform === 'win32'
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const agents = ['claude', 'codex']

function executable(file) {
  try {
    accessSync(file, constants.X_OK)
    return statSync(file).isFile()
  } catch {
    return false
  }
}

// Resolve from absolute PATH entries, never by evaluating a command wrapper in the selected project.
function locate(agent) {
  if (!agents.includes(agent)) throw new Error('不支持的 Agent')
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (!isAbsolute(dir) || /[\\/]node_modules[\\/]\.bin[\\/]?$/i.test(dir)) continue
    const bin = join(dir, windows ? agent + '.exe' : agent)
    if (executable(bin)) return [bin]
    if (!windows || !executable(join(dir, agent + '.cmd'))) continue
    const pkg = join(dir, 'node_modules', agent === 'claude' ? '@anthropic-ai/claude-code' : '@openai/codex')
    const native = join(pkg, 'bin', agent + '.exe')
    if (executable(native)) return [native]
    const script = join(pkg, agent === 'claude' ? 'cli.js' : 'bin/codex.js')
    if (executable(script)) return [process.execPath, script]
  }
  throw new Error('找不到可用的 ' + agent + '，请检查安装及服务进程的 PATH')
}

export async function discover() {
  return Promise.all(
    agents.map(async (id) => {
      try {
        const [file, ...prefix] = locate(id)
        const { stdout } = await exec(file, [...prefix, '--version'], {
          windowsHide: true,
          timeout: 8000,
          maxBuffer: 8192,
        })
        const version = stdout.match(/\b\d+\.\d+\.\d+(?:[-+][.\w-]+)?/)?.[0] ?? ''
        return { id, available: Boolean(version), version }
      } catch {
        return { id, available: false, version: '' }
      }
    }),
  )
}

function argumentsFor({ agent, cwd, model, effort, sessionId, write = false }) {
  if (!isAbsolute(cwd) || !statSync(cwd, { throwIfNoEntry: false })?.isDirectory())
    throw new Error('请指定存在的项目绝对路径')
  if (typeof write !== 'boolean') throw new Error('写入授权必须为布尔值')
  if (sessionId && (typeof sessionId !== 'string' || !uuid.test(sessionId)))
    throw new Error('原生会话 ID 无效')
  const args = []
  if (model && model !== 'default' && model !== 'auto') {
    if (typeof model !== 'string' || !/^[a-zA-Z0-9][\w.:/@+[\]-]{0,149}$/.test(model))
      throw new Error('模型名称格式无效')
    args.push('--model', model)
  }
  if (effort && effort !== 'default' && effort !== 'auto') {
    if (!['low', 'medium', 'high', 'xhigh', ...(agent === 'claude' ? ['max'] : [])].includes(effort))
      throw new Error('推理强度无效')
    if (agent === 'claude') args.push('--effort', effort)
    else args.push('-c', 'model_reasoning_effort="' + effort + '"')
  }
  if (agent === 'claude') {
    if (write) throw new Error('Claude Code 当前仅支持分析与审查，请切换 Codex 后授权写入')
    return [
      '--print',
      '--verbose',
      '--output-format',
      'stream-json',
      '--permission-mode',
      'plan',
      '--permission-prompts',
      'none',
      '--strict-mcp-config',
      '--tools',
      'Read,Glob,Grep',
      ...args,
      ...(sessionId ? ['--resume', sessionId] : []),
    ]
  }
  // The sandbox belongs before the resume subcommand. Always set it, including after a write turn.
  return [
    'exec',
    '--json',
    '--cd',
    cwd,
    '--sandbox',
    write ? 'workspace-write' : 'read-only',
    ...(write
      ? [
          '-c',
          'sandbox_workspace_write.writable_roots=[]',
          '-c',
          'sandbox_workspace_write.exclude_tmpdir_env_var=true',
          '-c',
          'sandbox_workspace_write.exclude_slash_tmp=true',
        ]
      : []),
    ...args,
    ...(sessionId ? ['resume', sessionId] : []),
    '-',
  ]
}

function stopTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  if (windows) {
    // The npm Codex launcher on Windows is a parent of the actual CLI.
    const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
    execFile(
      taskkill,
      ['/PID', String(child.pid), '/T', '/F'],
      { windowsHide: true, timeout: 5000 },
      (err) => {
        if (err && child.exitCode === null) child.kill()
      },
    )
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      child.kill()
    }
  }
}

// Only forward known status labels. Raw tool output, reasoning and stderr may contain private data.
function reducer(agent, originalId, progress) {
  let sessionId
  let text = ''
  let completed = false
  function remember(id) {
    if (!uuid.test(id) || (originalId && originalId !== id) || (sessionId && sessionId !== id))
      throw new Error('原生会话标识不匹配，已停止。请核对执行结果')
    sessionId = id
  }
  function event(e) {
    if (agent === 'claude') {
      if (e.type === 'system' && e.subtype === 'init') {
        remember(e.session_id)
        progress('Claude Code 已连接')
      } else if (e.type === 'assistant') {
        progress('Claude Code 正在分析')
      } else if (e.type === 'result') {
        if (e.is_error || e.subtype !== 'success')
          throw new Error('Claude Code 执行未完成，请检查原生登录、模型与权限')
        remember(e.session_id)
        text = e.result
        completed = true
      }
    } else {
      if (e.type === 'thread.started') {
        remember(e.thread_id)
        progress('Codex 已连接')
      } else if (e.type === 'item.started') {
        progress(e.item?.type === 'command_execution' ? 'Codex 正在执行命令' : 'Codex 正在处理')
      } else if (
        e.type === 'item.completed' &&
        e.item?.type === 'agent_message' &&
        e.item.phase !== 'commentary'
      ) {
        text = e.item.text
      } else if (e.type === 'turn.completed') {
        completed = true
      } else if (e.type === 'turn.failed') throw new Error('Codex 执行失败，请检查原生登录、模型与权限')
    }
  }
  function result() {
    if (!completed || !sessionId || typeof text !== 'string' || !text.trim())
      throw new Error('原生 CLI 缺少完整结果，请先检查任务状态再决定是否重试')
    return { text, sessionId }
  }
  return { event, result }
}

export async function runNative(options) {
  const { agent, cwd, prompt, signal, sessionId, onProgress = () => {} } = options
  signal?.throwIfAborted()
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('请输入消息')
  const [file, ...prefix] = locate(agent)
  const args = argumentsFor(options)
  const state = reducer(agent, sessionId, onProgress)
  return new Promise((resolve, reject) => {
    const child = spawn(file, [...prefix, ...args], {
      cwd,
      shell: false,
      windowsHide: true,
      detached: !windows,
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    let failure
    let buffer = ''
    const stop = (error) => {
      if (failure) return
      failure = error
      stopTree(child)
    }
    const cancel = () => stop(new DOMException('已停止原生任务，请核对文件状态', 'AbortError'))
    signal?.addEventListener('abort', cancel, { once: true })
    const timer = setTimeout(() => stop(new Error('执行超过 15 分钟，已停止，请核对文件状态')), 900000)
    child.once('error', () => stop(new Error('启动 CLI 失败，请检查安装和项目目录')))
    child.stdin.once('error', () => stop(new Error('CLI 未能接收完整输入，请核对原生配置')))
    function line(raw) {
      if (!raw.trim()) return
      let event
      try {
        event = JSON.parse(raw)
      } catch {
        return
      }
      try {
        state.event(event)
      } catch (err) {
        stop(err)
      }
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      if (failure) return
      buffer += chunk
      if (buffer.length > 8 * 1024 * 1024) return stop(new Error('CLI 单条事件过大，已停止任务'))
      const lines = buffer.split('\n')
      buffer = lines.pop()
      for (const raw of lines) {
        line(raw)
        if (failure) break
      }
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      if (!failure) line(buffer)
      if (failure) return reject(failure)
      if (code !== 0) {
        const action = sessionId
          ? '原生会话未能完成续聊，核对结果后可新建会话交接'
          : '请检查 CLI 登录、目录信任、权限与模型设置'
        return reject(new Error(agent + ' 退出 (' + (code ?? '中断') + ')。' + action))
      }
      try {
        resolve(state.result())
      } catch (err) {
        reject(err)
      }
    })
    child.stdin.end(prompt, 'utf8')
  })
}
