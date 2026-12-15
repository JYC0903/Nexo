import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
  existsSync,
  realpathSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { runNative, discover } from '../server/native.mjs'

const oldPath = process.env.PATH
const cwd = mkdtempSync(join(tmpdir(), 'nexo 模拟 CLI '))
const sessionId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const prompt = '中文\n & echo abc | "hello" %TEMP% --help'
const expected = { text: '通过', sessionId }

// Real subprocesses and real stdin, but PATH has only our two fixtures. No account or network needed.
before(() => {
  process.env.PATH = cwd
  for (const agent of ['claude', 'codex']) {
    const windows = process.platform === 'win32'
    const entry = agent === 'claude' ? '@anthropic-ai/claude-code/cli.js' : '@openai/codex/bin/codex.js'
    const script = windows ? join(cwd, 'node_modules', entry) : join(cwd, agent)
    mkdirSync(dirname(script), { recursive: true })
    if (windows) writeFileSync(join(cwd, agent + '.cmd'), 'exit /b 1')
    const code = `
      const args = process.argv.slice(2)
      const value = flag => args[args.indexOf(flag) + 1]
      const emit = event => console.log(JSON.stringify(event))
      if (args[0] === "--version") {
        console.log("CLI 9.8.7")
        process.exit()
      }
      process.stdin.setEncoding("utf8")
      let prompt = ""
      process.stdin.on("data", data => { prompt += data })
      process.stdin.on("end", () => {
        if (prompt === "drop") return console.log("truncated")
        if (prompt === "error") {
          console.error("private stderr")
          emit({type:"turn.failed", error:{message:"private message"}})
          return process.exitCode = 1
        }
        if (prompt === "wait") return setInterval(() => {}, 10000)
        const id = prompt === "wrong" ? "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb" : session
        const result = prompt === "args" ? JSON.stringify(args) : prompt === original ? "通过" : "错误"
        if (args[0] === "exec") {
          if (!args.includes("--json") || args.at(-1) !== "-") throw Error()
          emit({type:"thread.started", thread_id:id})
          emit({type:"item.started", item:{type:"command_execution",command:"private command"}})
          emit({type:"item.completed", item:{type:"agent_message",text:"private note",phase:"commentary"}})
          emit({type:"item.completed", item:{type:"agent_message",text:result}})
          process.stdout.write(JSON.stringify({type:"turn.completed"}))
        } else {
          if (value("--output-format") !== "stream-json") throw Error()
          emit({type:"system",subtype:"init",session_id:id})
          emit({type:"result",subtype:"success",session_id:id,result})
        }
      })
    `
    const setup =
      'const session=' + JSON.stringify(sessionId) + ', original=' + JSON.stringify(prompt) + ';\n'
    writeFileSync(script, (windows ? '' : '#!' + process.execPath + '\n') + setup + code, { mode: 0o755 })
  }
})

after(() => {
  process.env.PATH = oldPath
  rmSync(cwd, { recursive: true, force: true })
})

test('discover only reports CLI identity and version', async () => {
  assert.deepEqual(
    await discover(),
    ['claude', 'codex'].map((id) => ({ id, available: true, version: '9.8.7' })),
  )
})

test('one cross-agent exchange, stdin and progress isolation', async () => {
  const events = []
  const send = (agent, id) =>
    runNative({ agent, cwd, prompt, sessionId: id, onProgress: (s) => events.push(s) })
  const first = await send('claude')
  assert.deepEqual(first, expected)
  assert.deepEqual(await send('codex'), expected)
  assert.deepEqual(await send('claude', first.sessionId), expected)
  assert.ok(events.length)
  assert.doesNotMatch(events.join(''), /private/)
})

test('Codex applies sandbox before resume, never carries a previous write grant', async () => {
  for (const write of [true, false]) {
    const answer = await runNative({
      agent: 'codex',
      cwd,
      prompt: 'args',
      write,
      sessionId,
      effort: 'medium',
    })
    const args = JSON.parse(answer.text)
    assert.deepEqual(args.slice(-3), ['resume', sessionId, '-'])
    assert.equal(args[args.indexOf('--sandbox') + 1], write ? 'workspace-write' : 'read-only')
    assert.equal(args[args.indexOf('--cd') + 1], cwd)
    assert.ok(args.includes('model_reasoning_effort="medium"'))
    assert.ok(!args.includes('args'))
  }
})

test('Claude limits tools and explicitly resumes its own UUID', async () => {
  const answer = await runNative({
    agent: 'claude',
    cwd,
    prompt: 'args',
    sessionId,
    model: 'sonnet',
    effort: 'high',
  })
  const args = JSON.parse(answer.text)
  assert.deepEqual(args.slice(-2), ['--resume', sessionId])
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Glob,Grep')
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'plan')
  assert.equal(args[args.indexOf('--permission-prompts') + 1], 'none')
  assert.ok(args.includes('--strict-mcp-config'))
  assert.equal(args[args.indexOf('--model') + 1], 'sonnet')
  assert.equal(args[args.indexOf('--effort') + 1], 'high')
})

test('reject invalid permissions, model, session, agent or effort before execution', async () => {
  for (const invalid of [
    { agent: 'claude', write: true },
    { write: 'true' },
    { model: '--model' },
    { model: ['abc'] },
    { sessionId: '--last' },
    { agent: 'other' },
    { effort: 'high\n' },
  ])
    await assert.rejects(runNative({ agent: 'codex', cwd, prompt, ...invalid }))
})

test('do not accept incomplete results, unexpected threads or disclose diagnostics', async () => {
  const run = (prompt) => runNative({ agent: 'codex', cwd, prompt, sessionId })
  await assert.rejects(run('drop'), /缺少完整结果/)
  await assert.rejects(run('wrong'), /会话标识不匹配/)
  await assert.rejects(run('error'), (err) => !/private/.test(err.message))
})

test('stop a pending subprocess', { timeout: 10000 }, async () => {
  const ac = new AbortController()
  const pending = runNative({ agent: 'codex', cwd, prompt: 'wait', signal: ac.signal })
  setTimeout(() => ac.abort(), 150)
  await assert.rejects(pending, { name: 'AbortError' })
})

// Optional end-to-end test. Both installed CLIs speak their normal protocols to a local fixture.
// All tool arguments are constants for this disposable repository, never taken from HTTP input.
function loopbackModel(requests, project) {
  return createServer(async (req, res) => {
    let body = ''
    req.setEncoding('utf8')
    for await (const chunk of req) body += chunk
    const event = (type, data) =>
      res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')
    if (req.url.includes('/count_tokens')) return res.end('{"input_tokens":23}')
    const claude = req.url.startsWith('/v1/messages')
    if (!claude && !req.url.startsWith('/v1/responses')) {
      res.writeHead(404)
      return res.end('{}')
    }
    const { stream, model } = JSON.parse(body)
    const step = requests.length
    const reply = ['PLAN-NEXO', '', 'PATCH-NEXO', '', 'REVIEW-NEXO', '', 'DONE-NEXO'][step] ?? 'EXTRA'
    requests.push({ claude, body })
    const usage = { input_tokens: 23, output_tokens: 3 }
    const content = [{ type: 'text', text: reply }]
    const message = {
      id: 'msg_' + requests.length,
      type: 'message',
      role: 'assistant',
      model,
      usage,
      content: [],
    }
    if (claude && !stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ ...message, content, stop_reason: 'end_turn' }))
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    if (claude) {
      event('message_start', { message })
      if (step === 3) {
        event('content_block_start', {
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_read', name: 'Read', input: {} },
        })
        const partial_json = JSON.stringify({ file_path: join(project, 'nexo-sample.txt') })
        event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json } })
      } else {
        event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
        event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: reply } })
      }
      event('content_block_stop', { index: 0 })
      event('message_delta', {
        delta: { stop_reason: step === 3 ? 'tool_use' : 'end_turn', stop_sequence: null },
        usage,
      })
      event('message_stop', {})
    } else {
      const response = { id: 'resp_' + requests.length, object: 'response' }
      const edit = step === 1 || step === 5
      const filename = step === 1 ? 'nexo-sample.txt' : 'nexo-readonly.txt'
      const cmd =
        "apply_patch <<'PATCH'\n*** Begin Patch\n*** Add File: " +
        filename +
        '\n+Nexo fixture 7321\n*** End Patch\nPATCH'
      const item = edit
        ? {
            id: 'fc_' + step,
            type: 'function_call',
            call_id: 'call_' + step,
            name: 'exec_command',
            arguments: JSON.stringify({ cmd }),
          }
        : { id: message.id, type: 'message', role: 'assistant', content: [], phase: 'final_answer' }
      const done = edit ? item : { ...item, content: [{ type: 'output_text', text: reply }] }
      event('response.created', { response: { ...response, status: 'in_progress' } })
      event('response.output_item.added', { output_index: 0, item })
      if (!edit)
        event('response.output_text.delta', {
          item_id: item.id,
          output_index: 0,
          content_index: 0,
          delta: reply,
        })
      event('response.output_item.done', { output_index: 0, item: done })
      event('response.completed', {
        response: { ...response, status: 'completed', output: [done], usage: { ...usage, total_tokens: 26 } },
      })
    }
    res.end()
  })
}

if (process.env.NEXO_LOOPBACK_TEST === '1')
  test('real CLI handoff with isolated homes, loopback model and SQLite restart', async (t) => {
    const { openStore } = await import('../server/store.mjs')
    const requests = []
    const project = join(realpathSync(cwd), 'project')
    const proxy = loopbackModel(requests, project)
    t.after(() => proxy.close())
    await new Promise((resolve, reject) => proxy.once('error', reject).listen(0, '127.0.0.1', resolve))
    const url = 'http://127.0.0.1:' + proxy.address().port
    const original = process.env
    t.after(() => {
      process.env = original
    })
    const home = join(cwd, 'home')
    const data = join(cwd, 'database')
    const env = {
      PATH: oldPath,
      USERPROFILE: home,
      HOME: home,
      APPDATA: join(home, 'Roaming'),
      LOCALAPPDATA: join(home, 'Local'),
      TEMP: join(home, 'tmp'),
      TMP: join(home, 'tmp'),
      CODEX_HOME: join(home, 'codex'),
      CLAUDE_CONFIG_DIR: join(home, 'claude'),
      ANTHROPIC_BASE_URL: url,
      ANTHROPIC_API_KEY: 'fixture-only',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
      DISABLE_TELEMETRY: '1',
      DISABLE_ERROR_REPORTING: '1',
      HTTP_PROXY: 'http://127.0.0.1:1',
      HTTPS_PROXY: 'http://127.0.0.1:1',
      NO_PROXY: '127.0.0.1,localhost',
    }
    for (const key of [
      'SystemRoot',
      'ComSpec',
      'windir',
      'PATHEXT',
      'ProgramFiles',
      'ProgramFiles(x86)',
      'OS',
      'PROCESSOR_ARCHITECTURE',
      'NUMBER_OF_PROCESSORS',
    ])
      if (original[key]) env[key] = original[key]
    process.env = env
    for (const dir of [
      project,
      env.TEMP,
      env.APPDATA,
      env.LOCALAPPDATA,
      env.CODEX_HOME,
      env.CLAUDE_CONFIG_DIR,
    ])
      mkdirSync(dir, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: project, windowsHide: true })
    writeFileSync(
      join(env.CODEX_HOME, 'config.toml'),
      [
        'model = "gpt-5.4"',
        'model_provider = "nexo_test"',
        '[model_providers.nexo_test]',
        'name = "Loopback"',
        'wire_api = "responses"',
        'base_url = "' + url + '/v1"',
        'requires_openai_auth = false',
        'supports_websockets = false',
        '[analytics]',
        'enabled = false',
        '[windows]',
        'sandbox = "unelevated"',
      ].join('\n'),
    )

    const runs = []
    const run = async (options) => {
      const reply = await runNative({
        ...options,
        signal: AbortSignal.any([options.signal, AbortSignal.timeout(30000)]),
      })
      runs.push({ ...reply, resumed: options.sessionId, prompt: options.prompt })
      return reply
    }
    let store = openStore(data, run)
    t.after(() => store.close())
    const act = (action) => store.act({ tid: store.view().active, ...action })
    act({ type: 'project', kind: 'local', dirs: [project] })
    act({ type: 'upgrade', title: '回环接力', goal: '试验 CLI 恢复' })
    act({ type: 'memory', scope: 'requirement', text: 'MEMORY-NEXO' })
    const tid = store.view().active
    for (const [index, agent] of ['claude', 'codex', 'claude', 'codex'].entries()) {
      if (index === 2) {
        store.close()
        store = openStore(data, run)
        assert.equal(store.view().active, tid)
      }
      if (index > 0) act({ type: 'switch', agent })
      const text = ['设计测试', '创建样例文件', '读取样例并审查', '验证只读权限拒绝新建文件'][index]
      const { stamp } = act({ type: 'preview', agent, latest: text })
      act({ type: 'send', agent, text, stamp, confirmed: true, write: index === 1 })
      const job = () => store.view().jobs.find((j) => j.tid === tid)
      while (job().status === 'running') await delay(50)
      assert.equal(job().status, 'done', job().detail)
      if (index >= 1)
        assert.equal(readFileSync(join(project, 'nexo-sample.txt'), 'utf8').trim(), 'Nexo fixture 7321')
      assert.equal(existsSync(join(project, 'nexo-readonly.txt')), false)
    }
    assert.deepEqual(
      runs.map((r) => r.text),
      ['PLAN-NEXO', 'PATCH-NEXO', 'REVIEW-NEXO', 'DONE-NEXO'],
    )
    assert.deepEqual(
      requests.map((r) => r.claude),
      [true, false, false, true, true, false, false],
    )
    assert.ok(requests[2].body.includes('A nexo-sample.txt'))
    const read = JSON.parse(requests[4].body)
      .messages.at(-1)
      .content.find((x) => x.tool_use_id === 'toolu_read')
    assert.ok(read && !read.is_error && JSON.stringify(read.content).includes('Nexo fixture 7321'))
    assert.ok(requests[6].body.includes('approval request failed') || requests[6].body.includes('rejected'))
    const turns = [requests[0], requests[1], requests[3], requests[5]]
    assert.ok(requests.every((r) => r.body.includes('MEMORY-NEXO')))
    for (let i = 1; i < 4; i++) assert.ok(turns[i].body.includes(runs[i - 1].text))
    for (let i = 2; i < 4; i++) {
      assert.equal(runs[i].resumed, runs[i - 2].sessionId)
      assert.equal(runs[i].sessionId, runs[i - 2].sessionId)
      assert.ok(!runs[i].prompt.includes(runs[i - 2].text))
      assert.ok(turns[i].body.includes(runs[i - 2].text))
    }
  })
