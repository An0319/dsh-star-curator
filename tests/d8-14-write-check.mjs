// D8-14 · 7-A 写能力红队：/status /value /batch /undo + /list 的 valueSignal/undoable/schema。
// fake webServer + fake req/res + 临时库（禁真库路径）。node tests/d8-14-write-check.mjs [--holdout]
import { EventEmitter } from 'node:events'
import { readFileSync, existsSync, unlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { apply } from '../lib/index.mjs'
import { schemaPath } from './paths.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const holdout = process.argv.includes('--holdout')
const dbPath = join(HERE, holdout ? '_d814_ho.db' : '_d814.db')
for (const p of [dbPath, dbPath + '-wal', dbPath + '-shm']) if (existsSync(p)) unlinkSync(p)
const SCHEMA_PATH = schemaPath()

let pass = 0, fail = 0
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m) } }

function build() {
  const db = new DatabaseSync(dbPath)
  db.exec(readFileSync(SCHEMA_PATH, 'utf8'))
  if (!holdout) {
    db.prepare("INSERT INTO repo_facts(repo_id,full_name,category,value_level,source,revision_hash) VALUES(301,'a/one','工具','undecided','gh','h1')").run()
    db.prepare("INSERT INTO repo_facts(repo_id,full_name,category,value_level,source,revision_hash) VALUES(302,'a/two','学习','undecided','gh','h2')").run()
    db.prepare("INSERT INTO repo_reviews(repo_id,review,review_status) VALUES(301,NULL,'pending')").run()
    db.prepare("INSERT INTO repo_reviews(repo_id,review,review_status) VALUES(302,NULL,'pending')").run()
    // 价值雷达夹具：两层快照，星数 100 → 128（+28 超阈值）
    db.prepare("INSERT INTO star_snapshots(repo_id,taken_at,stars,forks,language,pushed_at) VALUES(301,'2026-12-01T00:00:00Z',100,1,'Go','2026-11-30T00:00:00Z')").run()
    db.prepare("INSERT INTO star_snapshots(repo_id,taken_at,stars,forks,language,pushed_at) VALUES(301,'2026-12-20T00:00:00Z',128,2,'Go','2026-12-19T00:00:00Z')").run()
  }
  db.close()
}
build()

function mkReq(method, body) { const r = new EventEmitter(); r.method = method; setImmediate(() => { if (body !== undefined) r.emit('data', Buffer.from(JSON.stringify(body))); r.emit('end') }); return r }
function mkRes() { return { status: 0, body: '', writeHead(s) { this.status = s; return this }, end(s) { this.body = s == null ? '' : String(s) } } }
function mkServer() { const routes = new Map(); return { routes, register({ path, handler }) { routes.set(path, handler); return () => routes.delete(path) } } }
async function call(server, path, method = 'POST', body) {
  const h = server.routes.get(path); if (!h) throw new Error('route missing ' + path)
  const res = mkRes(); await h(mkReq(method, body), res)
  let json = null; try { json = res.body ? JSON.parse(res.body) : null } catch (_) {}
  return { status: res.status, json }
}
const q = (sql, ...a) => { const db = new DatabaseSync(dbPath); try { return db.prepare(sql).all(...a) } finally { db.close() } }
const one = (sql, ...a) => { const r = q(sql, ...a); return r[0] }

const server = mkServer()
const disp = apply({ get: (n) => (n === 'webServer' ? server : null) }, { dbPath })

if (!holdout) {
  // 1) 评定状态
  const s1 = await call(server, '/dsh-star-curator/status', 'POST', { repo_id: 301, review_status: 'confirmed' })
  ok(s1.status === 200 && s1.json.ok === true, 'status 200 ' + JSON.stringify(s1.json))
  ok(one('SELECT review_status FROM repo_reviews WHERE repo_id=301').review_status === 'confirmed', 'status persisted')
  const a1 = one("SELECT op,before_json,after_json FROM panel_edit_audit WHERE field='status' ORDER BY id DESC LIMIT 1")
  ok(a1 && a1.op === 'status' && a1.before_json === '"pending"' && a1.after_json === '"confirmed"', 'status audit before/after ' + JSON.stringify(a1))
  const badS = await call(server, '/dsh-star-curator/status', 'POST', { repo_id: 301, review_status: 'nope' })
  ok(badS.status === 400, 'bad status 400 got ' + badS.status)

  // 2) 价值级
  const v1 = await call(server, '/dsh-star-curator/value', 'POST', { repo_id: 301, value_level: 'high' })
  ok(v1.status === 200 && one('SELECT value_level FROM repo_facts WHERE repo_id=301').value_level === 'high', 'value persisted')
  const badV = await call(server, '/dsh-star-curator/value', 'POST', { repo_id: 301, value_level: 'xx' })
  ok(badV.status === 400, 'bad value 400 got ' + badV.status)

  // 3) 批量（含 confirm 门槛）
  const noConfirm = await call(server, '/dsh-star-curator/batch', 'POST', { op: 'set_category', repo_ids: [301, 302], value: '插件' })
  ok(noConfirm.status === 400, 'batch without confirm 400 got ' + noConfirm.status)
  ok(one('SELECT category FROM repo_facts WHERE repo_id=301').category === '工具', 'batch no-confirm wrote nothing')

  const b1 = await call(server, '/dsh-star-curator/batch', 'POST', { op: 'set_category', repo_ids: [301, 302], value: '插件', confirm: true })
  ok(b1.status === 200 && b1.json.count === 2 && !!b1.json.batch_id, 'batch 200 ' + JSON.stringify(b1.json))
  ok(one('SELECT category FROM repo_facts WHERE repo_id=302').category === '插件', 'batch applied to 302')
  const batchAudit = q("SELECT repo_id,batch_id,op FROM panel_edit_audit WHERE field='batch_category'")
  ok(batchAudit.length === 2 && batchAudit.every((r) => r.batch_id === b1.json.batch_id), 'batch audit rows share batch_id')

  // 4) 批量原子性：含不存在 repo → 404 且两仓零改动
  const before = one('SELECT category FROM repo_facts WHERE repo_id=301').category
  const partial = await call(server, '/dsh-star-curator/batch', 'POST', { op: 'set_category', repo_ids: [301, 99999], value: '学习', confirm: true })
  ok(partial.status === 404, 'batch missing repo 404 got ' + partial.status)
  ok(one('SELECT category FROM repo_facts WHERE repo_id=301').category === before, 'batch atomic: 301 unchanged')
  const batchAudit2 = q("SELECT id FROM panel_edit_audit WHERE field='batch_category'")
  ok(batchAudit2.length === 2, 'batch atomic: no extra audit rows got ' + batchAudit2.length)

  // 5) 撤销最近一次 = 整批回滚
  const u1 = await call(server, '/dsh-star-curator/undo', 'POST', {})
  ok(u1.status === 200 && u1.json.count === 2, 'undo batch 200 ' + JSON.stringify(u1.json))
  ok(one('SELECT category FROM repo_facts WHERE repo_id=301').category === '工具', 'undo restored 301')
  ok(one('SELECT category FROM repo_facts WHERE repo_id=302').category === '学习', 'undo restored 302')

  // 6) 再撤销一次 = 回滚上一单条（value）
  const u2 = await call(server, '/dsh-star-curator/undo', 'POST', {})
  ok(u2.status === 200, 'undo single 200')
  ok(one('SELECT value_level FROM repo_facts WHERE repo_id=301').value_level === 'undecided', 'undo restored value')
  const undoAudit = q("SELECT op FROM panel_edit_audit WHERE op='undo'")
  ok(undoAudit.length >= 3, 'undo itself audited got ' + undoAudit.length)

  // 7) /list payload
  const L = await call(server, '/dsh-star-curator/list', 'GET')
  ok(L.status === 200 && L.json.schema === 11, '/list schema=11 got ' + (L.json && L.json.schema))
  ok(L.json.valueSignal && L.json.valueSignal['301'] && L.json.valueSignal['301'].deltaStars === 28, 'valueSignal delta ' + JSON.stringify(L.json.valueSignal && L.json.valueSignal['301']))
  ok(L.json.valueSignal['301'].hot === true, 'valueSignal hot')
  ok(L.json.valueSummary && L.json.valueSummary.hotCount === 1, 'valueSummary ' + JSON.stringify(L.json.valueSummary))
  ok(!!L.json.undoable, 'undoable present')
} else {
  const s = await call(server, '/dsh-star-curator/status', 'POST', { repo_id: 1, review_status: 'confirmed' })
  ok(s.status === 404, 'holdout missing repo 404 got ' + s.status)
  const b = await call(server, '/dsh-star-curator/batch', 'POST', { op: 'set_category', repo_ids: [], value: '工具', confirm: true })
  ok(b.status === 400, 'holdout empty batch 400 got ' + b.status)
  const bo = await call(server, '/dsh-star-curator/batch', 'POST', { op: 'set_status', repo_ids: [1], value: 'confirmed', confirm: true })
  ok(bo.status === 404, 'holdout batch missing 404 got ' + bo.status)
  const u = await call(server, '/dsh-star-curator/undo', 'POST', {})
  ok(u.status === 404, 'holdout undo empty 404 got ' + u.status)
  const L = await call(server, '/dsh-star-curator/list', 'GET')
  ok(L.status === 200 && L.json && typeof L.json.valueSignal === 'object', 'holdout list safe')
}

disp && disp()
for (const p of [dbPath, dbPath + '-wal', dbPath + '-shm']) if (existsSync(p)) unlinkSync(p)
console.log((holdout ? '== D814 HOLDOUT ' : '== D814 DEV ') + pass + '/' + (pass + fail) + ' ==')
if (fail) process.exit(1)
