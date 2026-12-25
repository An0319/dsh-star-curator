// V1.1 写路由端到端红队：fake webServer + fake req/res，自建临时库，验证 /note /category。
import { EventEmitter } from 'node:events'
import { readFileSync, existsSync, unlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { apply } from '../lib/index.mjs'
import { schemaPath } from './paths.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const holdout = process.argv.includes('--holdout')
const dbPath = join(HERE, holdout ? '_v11_ho.db' : '_v11.db')
const SCHEMA_PATH = schemaPath()

function build() {
  if (existsSync(dbPath)) unlinkSync(dbPath)
  const db = new DatabaseSync(dbPath)
  db.exec(readFileSync(SCHEMA_PATH, 'utf8'))
  if (!holdout) {
    db.prepare("INSERT INTO repo_facts(repo_id,full_name,category,source,revision_hash,description) VALUES(201,'octo/alpha','插件','github','h1','Alpha')").run()
    db.prepare("INSERT INTO repo_facts(repo_id,full_name,category,source,revision_hash,description) VALUES(202,'octo/beta','工具','github','h2','Beta')").run()
  }
  db.close()
}
build()

let pass = 0, fail = 0
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m) } }
function mkReq(method, body) { const r = new EventEmitter(); r.method = method; setImmediate(() => { if (body !== undefined) r.emit('data', Buffer.from(JSON.stringify(body))); r.emit('end') }); return r }
function mkRes() { return { status: 0, body: '', writeHead(s) { this.status = s; return this }, end(s) { this.body = s == null ? '' : String(s) } } }
function mkServer() { const routes = new Map(); return { routes, register({ path, handler }) { routes.set(path, handler); return () => routes.delete(path) } } }
async function call(server, path, method, body) { const h = server.routes.get(path); if (!h) throw new Error('route missing ' + path); const res = mkRes(); await h(mkReq(method, body), res); let json = null; try { json = res.body ? JSON.parse(res.body) : null } catch (_) {} return { status: res.status, json } }

const server = mkServer()
const disp = apply({ get: (n) => (n === 'webServer' ? server : null) }, { dbPath })

if (!holdout) {
  const n1 = await call(server, '/dsh-star-curator/note', 'POST', { repo_id: 201, note: '我的一句话定位' })
  ok(n1.status === 200 && n1.json && n1.json.ok === true, 'note set 200 ' + JSON.stringify(n1.json))
  const db = new DatabaseSync(dbPath)
  const row = db.prepare('SELECT user_note,note_updated_at FROM repo_facts WHERE repo_id=201').get()
  ok(row && row.user_note === '我的一句话定位' && !!row.note_updated_at, 'user_note persisted ' + JSON.stringify(row))
  const n2 = await call(server, '/dsh-star-curator/note', 'POST', { repo_id: 201, note: '' })
  ok(n2.status === 200, 'note clear 200')
  const c1 = await call(server, '/dsh-star-curator/category', 'POST', { repo_id: 202, category: '学习' })
  ok(c1.status === 200, 'category set 200 ' + JSON.stringify(c1.json))
  const c2 = db.prepare('SELECT category FROM repo_facts WHERE repo_id=202').get()
  ok(c2 && c2.category === '学习', 'category persisted ' + JSON.stringify(c2))
  const badCat = await call(server, '/dsh-star-curator/category', 'POST', { repo_id: 202, category: '乱写' })
  ok(badCat.status === 400, 'bad category 400 got ' + badCat.status)
  const miss = await call(server, '/dsh-star-curator/note', 'POST', { repo_id: 99999, note: 'x' })
  ok(miss.status === 404, 'missing repo 404 got ' + miss.status)
  const audit = db.prepare('SELECT COUNT(*) AS n FROM panel_edit_audit').get().n
  ok(audit >= 3, 'audit rows >=3 got ' + audit)
  db.close()
} else {
  const n = await call(server, '/dsh-star-curator/note', 'POST', { repo_id: 1, note: 'x' })
  ok(n.status === 404, 'holdout missing repo 404 got ' + n.status)
  const c = await call(server, '/dsh-star-curator/category', 'POST', { repo_id: 1, category: '' })
  ok(c.status === 400, 'holdout empty category 400 got ' + c.status)
}

disp && disp()
console.log((holdout ? '== V11ROUTE HOLDOUT ' : '== V11ROUTE DEV ') + pass + '/' + (pass + fail) + ' ==')
if (fail) process.exit(1)
