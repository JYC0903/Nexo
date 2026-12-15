import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { discover, runNative } from './native.mjs'
import { pickFolder } from './folder.mjs'
import { openStore } from './store.mjs'
const port = Number(process.env.NEXO_PORT || 4317)
const host = '127.0.0.1:' + port
const root = process.env.NEXO_HOME || join(process.env.LOCALAPPDATA || homedir(), 'Nexo', 'local-v1')
const assets = {
  '/': ['text/html', 'web/index.html'],
  '/app.js': ['text/javascript', 'dist/app.js'],
  '/app.css': ['text/css', 'dist/app.css'],
  '/mark.svg': ['image/svg+xml', 'web/mark.svg'],
  '/manifest.webmanifest': ['application/manifest+json', 'web/manifest.webmanifest'],
}
let store,
  agents = []
const reload = async () => {
  agents = await discover()
}
const server = createServer(async (req, res) => {
  const fail = (code, error) => {
    res.writeHead(code)
    res.end(JSON.stringify({ error }))
  }
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; style-src 'self' 'unsafe-inline'",
  )
  try {
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== 'http://' + host))
      return fail(403, '仅限本机')
    if (req.method === 'GET' && Object.hasOwn(assets, req.url)) {
      const [mime, path] = assets[req.url]
      const body = readFileSync(new URL('../' + path, import.meta.url))
      res.setHeader('Content-Type', mime + '; charset=utf-8')
      return res.end(body)
    }
    if (
      req.url !== '/api' ||
      req.method !== 'POST' ||
      req.headers.origin !== 'http://' + host ||
      req.headers['content-type'] !== 'application/json'
    )
      return fail(404, '无法访问')
    const chunks = []
    let size = 0
    for await (const buf of req) {
      if ((size += buf.length) > 64000) return fail(413, '内容过长')
      chunks.push(buf)
    }
    const a = JSON.parse(Buffer.concat(chunks).toString())
    if (a.type === 'pickFolder') return res.end(JSON.stringify({ path: await pickFolder() }))
    if (a.type === 'send' && a.confirmed === true && !a.stamp) return fail(400, '请核对本轮交接预览')
    if (a.type === 'discover') await reload()
    const state = store.view()
    if (a.type === 'poll' && a.revision === state.revision) return res.end('{}')
    const data = ['state', 'discover', 'poll'].includes(a.type) ? state : store.act(a)
    res.end(JSON.stringify({ ...data, agents }))
  } catch (e) {
    fail(400, e.code ? '请检查目录、访问权限与本机数据存储。' : e.message)
  }
})
server.listen(port, '127.0.0.1', () => {
  store = openStore(root, runNative)
  reload().then(() => {
    store.bump()
  })
  console.log('Nexo http://' + host)
})
