// End-to-end route test: fake webServer + fake req/res + fake fetch（不碰外网）. Self-builds a temp DB.
import { EventEmitter } from 'node:events'
import { readFileSync, existsSync, unlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { apply } from '../lib/index.mjs'
import { schemaPath } from './paths.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const holdout = process.argv.includes('--holdout')
const dbPath = join(__dirname, holdout ? '_http_holdout.db' : '_http.db')
const SCHEMA_PATH = schemaPath()

function buildDb() {
  if (existsSync(dbPath)) unlinkSync(dbPath)
  const db = new DatabaseSync(dbPath)
  db.exec(readFileSync(SCHEMA_PATH, 'utf8'))
  if (!holdout) {
    db.prepare("INSERT INTO repo_facts(repo_id,full_name,category,value_level,source,revision_hash,description) VALUES(101,'octo/alpha','插件','A','github','h1','Alpha 项目')").run()
    db.prepare("INSERT INTO repo_facts(repo_id,full_name,category,value_level,source,revision_hash,description) VALUES(102,'octo/beta','工具','B','github','h2','Beta 项目')").run()
    db.prepare("INSERT INTO owned_facts(repo_id,full_name,visibility,stargazers_count) VALUES(101,'octo/alpha','public',10)").run()
    db.prepare("INSERT INTO sync_state(scope,state,last_ok_at) VALUES('starred','fresh','2026-12-21T00:00:00Z')").run()
  }
  db.close()
}
buildDb()

let pass = 0, fail = 0
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m) } }
function mkReq(method, body) {
  const req = new EventEmitter(); req.method = method
  setImmediate(() => { if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end') })
  return req
}
function mkRes() { return { status: 0, headers: null, body: '', writeHead(s, h) { this.status = s; this.headers = h || null; return this }, end(s) { this.body = s == null ? '' : String(s) } } }
function mkServer() { const routes = new Map(); return { routes, register({ path, handler }) { routes.set(path, handler); return () => routes.delete(path) } } }
async function call(server, path, method, body) {
  const h = server.routes.get(path); if (!h) throw new Error('route missing ' + path)
  const res = mkRes(); await h(mkReq(method, body), res)
  let json = null; try { json = res.body ? JSON.parse(res.body) : null } catch (_) {}
  return { status: res.status, json }
}

const server = mkServer()
const disposer = apply({ get: (n) => (n === 'webServer' ? server : null) }, { dbPath })

if (!holdout) {
  const r = await call(server, '/dsh-star-curator/list', 'GET')
  ok(r.status === 200, 'GET 200 got ' + r.status)
  ok(r.json && r.json.total === 2, 'total=2 got ' + (r.json && r.json.total))
  ok(r.json && Array.isArray(r.json.owned) && r.json.owned.length === 1, 'owned=1')
  ok(r.json && Array.isArray(r.json.suggestions), 'suggestions array')
  ok(r.json && r.json.syncs && r.json.syncs.length >= 1, 'syncs present')
  const s = await call(server, '/dsh-star-curator/suggest', 'POST', { repo: 'octo/beta', reason: '很少用', actor: 'T' })
  ok(s.status === 200 && s.json && s.json.status === 'proposed', 'suggest proposed')
  const sid = s.json && s.json.id
  const a = await call(server, '/dsh-star-curator/action', 'POST', { id: sid, action: 'agree' })
  ok(a.status === 200 && a.json && a.json.status === 'agreed', 'agree got ' + JSON.stringify(a.json))
  const s2 = await call(server, '/dsh-star-curator/suggest', 'POST', { repo: 'octo/alpha', reason: '重复' })
  const p2 = await call(server, '/dsh-star-curator/action', 'POST', { id: s2.json.id, action: 'postpone' })
  ok(p2.status === 200 && p2.json.status === 'postponed', 'postpone got ' + JSON.stringify(p2.json))
  const w = await call(server, '/dsh-star-curator/withdraw', 'POST', { id: 99999 })
  ok(w.status === 404, 'withdraw missing -> 404 got ' + w.status)
  const bad = await call(server, '/dsh-star-curator/suggest', 'POST', { repo: '../evil', reason: 'x' })
  ok(bad.status === 400, 'bad repo -> 400 got ' + bad.status)
  const wm = await call(server, '/dsh-star-curator/list', 'POST', {})
  ok(wm.status === 405, 'list POST -> 405 got ' + wm.status)
  // D8-19-8：私有仓抓取路由必须在位；没令牌时 400 且不发网络
  const of = await call(server, '/dsh-star-curator/owned/fetch', 'POST', {})
  ok(of.status === 400 && of.json && of.json.code === 2, 'owned/fetch no token -> 400 got ' + of.status + ' ' + JSON.stringify(of.json))
  // D8-22-3：刷新星标路由必须在位；没令牌也放行——走免登录公开模式（公开星标是公开数据），
  // 但必须自报 mode=public，且绝不冒充全量对账。
  // 2026-12-26：这一调用真会走网络（匿名 GET /users/:user/starred）——CI 共享出口 IP 会被 GitHub 403 限流，
  // 同一份代码在 GitHub Actions 上时绿时红。测试必须自己兜住 fetch：只验路由行为，不碰外网。
  const realFetch = globalThis.fetch
  const fetched = []
  globalThis.fetch = async (url) => {
    fetched.push(String(url))
    return new Response('[]', { status: 200, headers: { 'content-type': 'application/json', 'x-ratelimit-remaining': '59' } })
  }
  let rf
  try {
    rf = await call(server, '/dsh-star-curator/refresh', 'POST', {})
  } finally {
    globalThis.fetch = realFetch
  }
  ok(rf.status === 200 && rf.json && rf.json.mode === 'public', 'refresh no token -> public mode got ' + rf.status + ' ' + JSON.stringify(rf.json && rf.json.mode))
  ok(fetched.length >= 1 && /\/users\/.+\/starred/.test(fetched[0]) && fetched.every((u) => u.startsWith('https://api.github.com/')), '匿名公开模式只打公开端点：' + JSON.stringify(fetched))
  const db = new DatabaseSync(dbPath)
  const n = db.prepare('SELECT COUNT(*) AS n FROM unstar_audit').get().n
  ok(n >= 2, 'audit rows >=2 got ' + n)
  db.close()
} else {
  const r = await call(server, '/dsh-star-curator/list', 'GET')
  ok(r.status === 200 && r.json.total === 0, 'holdout empty GET ok')
  const s = await call(server, '/dsh-star-curator/suggest', 'POST', { repo: 'octo/beta', reason: 'x' })
  ok(s.status === 404, 'holdout suggest unknown repo -> 404 got ' + s.status)
}

disposer && disposer()
console.log(holdout ? `== HOLDOUT ${pass}/${pass + fail} ==` : `== DEV ${pass}/${pass + fail} ==`)
if (fail) process.exit(1)
