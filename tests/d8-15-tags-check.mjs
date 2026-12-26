// D8-15 · 7-E 红队：标签 / 翻译 / 审计保留与撤销窗口。临时库（禁真库路径）。
// node tests/d8-15-tags-check.mjs [--holdout]
import { EventEmitter } from 'node:events'
import { readFileSync, existsSync, unlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { apply } from '../lib/index.mjs'
import { schemaPath } from './paths.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const holdout = process.argv.includes('--holdout')
const dbPath = join(HERE, holdout ? '_d815_ho.db' : '_d815.db')
for (const p of [dbPath, dbPath + '-wal', dbPath + '-shm']) if (existsSync(p)) unlinkSync(p)
const SCHEMA_PATH = schemaPath()

let pass = 0, fail = 0
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m) } }

{
  const db = new DatabaseSync(dbPath)
  db.exec(readFileSync(SCHEMA_PATH, 'utf8'))
  if (!holdout) {
    db.prepare("INSERT INTO repo_facts(repo_id,full_name,category,value_level,source,revision_hash,description) VALUES(401,'t/alpha','工具','undecided','gh','h1','A fast image viewer built with Rust')").run()
    db.prepare("INSERT INTO repo_facts(repo_id,full_name,category,value_level,source,revision_hash,description) VALUES(402,'t/beta','学习','undecided','gh','h2',NULL)").run()
  }
  db.close()
}

function mkReq(method, body) { const r = new EventEmitter(); r.method = method; setImmediate(() => { if (body !== undefined) r.emit('data', Buffer.from(JSON.stringify(body))); r.emit('end') }); return r }
function mkRes() { return { status: 0, body: '', writeHead(s) { this.status = s; return this }, end(s) { this.body = s == null ? '' : String(s) } } }
const routes = new Map()
const server = { register({ path, handler }) { routes.set(path, handler); return () => {} } }
async function call(path, body) {
  const h = routes.get(path); if (!h) throw new Error('route missing ' + path)
  const res = mkRes(); await h(mkReq('POST', body), res)
  let json = null; try { json = res.body ? JSON.parse(res.body) : null } catch (_) {}
  return { status: res.status, json }
}
const q = (sql, ...a) => { const db = new DatabaseSync(dbPath); try { return db.prepare(sql).all(...a) } finally { db.close() } }
const one = (sql, ...a) => q(sql, ...a)[0]

const disp = apply({ get: (n) => (n === 'webServer' ? server : null) }, { dbPath })

if (!holdout) {
  // --- 标签：加/重复/上限/删/改名/合并 ---
  const a1 = await call('/dsh-star-curator/tags/add', { repo_id: 401, tag: '图像' })
  ok(a1.status === 200 && a1.json.tags.includes('图像'), 'tag add ' + JSON.stringify(a1.json))
  const a2 = await call('/dsh-star-curator/tags/add', { repo_id: 401, tag: '图像' })
  ok(a2.status === 200 && a2.json.noop === true, 'tag add idempotent')
  const a3 = await call('/dsh-star-curator/tags/add', { repo_id: 401, tag: '  Rust  ' })
  ok(a3.status === 200 && a3.json.tags.includes('Rust'), 'tag normalized ' + JSON.stringify(a3.json.tags))
  const bad = await call('/dsh-star-curator/tags/add', { repo_id: 401, tag: '   ' })
  ok(bad.status === 400, 'empty tag 400 got ' + bad.status)
  const miss = await call('/dsh-star-curator/tags/add', { repo_id: 9999, tag: 'x' })
  ok(miss.status === 404, 'missing repo 404 got ' + miss.status)
  const noTag = await call('/dsh-star-curator/tags/remove', { repo_id: 401, tag: '不存在' })
  ok(noTag.status === 404, 'remove absent 404 got ' + noTag.status)

  // 上限 8
  for (const t of ['t1', 't2', 't3', 't4', 't5', 't6', 't7']) await call('/dsh-star-curator/tags/add', { repo_id: 402, tag: t })
  const eighth = await call('/dsh-star-curator/tags/add', { repo_id: 402, tag: 't8' })
  ok(eighth.status === 200, '8th tag allowed got ' + eighth.status)
  const over = await call('/dsh-star-curator/tags/add', { repo_id: 402, tag: 't9' })
  ok(over.status === 400, 'tag cap 8 → 9th 400 got ' + over.status)
  ok(q('SELECT tag FROM repo_tags WHERE repo_id=402').length === 8, 'still 8 tags')

  // 改名 + 合并
  const rn = await call('/dsh-star-curator/tags/rename', { from: '图像', to: '图片' })
  ok(rn.status === 200 && rn.json.changed === 1, 'rename ' + JSON.stringify(rn.json))
  ok(one("SELECT COUNT(*) AS n FROM repo_tags WHERE tag='图片'").n === 1, 'renamed row exists')
  const mg = await call('/dsh-star-curator/tags/merge', { from: ['t1', 't2'], to: 't3' })
  ok(mg.status === 200, 'merge 200 ' + JSON.stringify(mg.json))
  ok(one("SELECT COUNT(*) AS n FROM repo_tags WHERE repo_id=402 AND tag='t3'").n === 1, 'merge dedupe ok')

  // --- 审计保留 + 撤销窗口 ---
  const keep = one('SELECT COUNT(*) AS n FROM panel_edit_audit').n
  ok(keep > 0, 'audit rows exist ' + keep)
  ok(one('SELECT COUNT(*) AS n FROM panel_edit_audit').n <= 500, 'audit within cap')

  // /list 载荷
  const L = await (async () => {
    const h = routes.get('/dsh-star-curator/list'); const res = mkRes()
    const req = new EventEmitter(); req.method = 'GET'; setImmediate(() => req.emit('end'))
    await h(req, res); return { status: res.status, json: JSON.parse(res.body) }
  })()
  ok(L.status === 200 && L.json.schema === 12, '/list schema 12 got ' + L.json.schema)
  ok(L.json.tags && Array.isArray(L.json.tags['401']) && L.json.tags['401'].length >= 1, 'list tags map ' + JSON.stringify(L.json.tags))
  ok(Array.isArray(L.json.tagIndex) && L.json.tagIndex.length >= 1, 'list tagIndex ' + JSON.stringify(L.json.tagIndex && L.json.tagIndex.slice(0, 3)))
  ok(L.json.auditKeep === 500 && L.json.undoWindowHours === 24, 'list exposes retention policy')
} else {
  const a = await call('/dsh-star-curator/tags/add', { repo_id: 1, tag: 'x' })
  ok(a.status === 404, 'holdout tag missing repo 404 got ' + a.status)
  const rn = await call('/dsh-star-curator/tags/rename', { from: 'nope', to: 'x' })
  ok(rn.status === 404, 'holdout rename absent 404 got ' + rn.status)
  const bad = await call('/dsh-star-curator/tags/add', { repo_id: 'x', tag: 'y' })
  ok(bad.status === 400, 'holdout bad repo_id 400 got ' + bad.status)
}

disp && disp()
for (const p of [dbPath, dbPath + '-wal', dbPath + '-shm']) if (existsSync(p)) unlinkSync(p)
console.log((holdout ? '== D815 HOLDOUT ' : '== D815 DEV ') + pass + '/' + (pass + fail) + ' ==')
if (fail) process.exit(1)
