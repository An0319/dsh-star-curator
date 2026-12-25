// D8-18-10 红队：可调项（panel_settings）/ 健康计数 / 自有仓富字段。临时库，禁真库路径。
// node tests/settings-check.mjs [--holdout]
import { EventEmitter } from 'node:events'
import { readFileSync, existsSync, unlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { apply } from '../lib/index.mjs'
import { schemaPath } from './paths.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const holdout = process.argv.includes('--holdout')
const dbPath = join(HERE, holdout ? '_settings_ho.db' : '_settings.db')
for (const p of [dbPath, dbPath + '-wal', dbPath + '-shm']) if (existsSync(p)) unlinkSync(p)

let pass = 0, fail = 0
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m) } }

{
  const db = new DatabaseSync(dbPath)
  db.exec(readFileSync(schemaPath(), 'utf8'))
  if (!holdout) {
    db.prepare("INSERT INTO repo_facts(repo_id,full_name,category,value_level,source,revision_hash,description) VALUES(501,'t/gamma','工具','undecided','gh','h1','a tool')").run()
    db.prepare("INSERT INTO owned_facts(repo_id,full_name,visibility,stargazers_count,forks_count,open_issues_count,license_spdx,homepage,language,pushed_at,archived) VALUES(601,'me/mine','public',12,3,2,'MIT','https://x.y','Python','2026-12-20T00:00:00Z',0)").run()
  }
  db.close()
}

function mkReq(method, body) { const r = new EventEmitter(); r.method = method; setImmediate(() => { if (body !== undefined) r.emit('data', Buffer.from(JSON.stringify(body))); r.emit('end') }); return r }
function mkRes() { return { status: 0, body: '', writeHead(s) { this.status = s; return this }, end(s) { this.body = s == null ? '' : String(s) } } }
const routes = new Map()
const server = { register({ path, handler }) { routes.set(path, handler); return () => {} } }
async function post(path, body) {
  const h = routes.get(path); if (!h) throw new Error('route missing ' + path)
  const res = mkRes(); await h(mkReq('POST', body), res)
  let json = null; try { json = res.body ? JSON.parse(res.body) : null } catch (_) {}
  return { status: res.status, json }
}
async function list() {
  const h = routes.get('/dsh-star-curator/list'); if (!h) throw new Error('list route missing')
  const res = mkRes(); await h(mkReq('GET'), res)
  return JSON.parse(res.body)
}
const one = (sql, ...a) => { const db = new DatabaseSync(dbPath); try { return db.prepare(sql).get(...a) } finally { db.close() } }

const disp = apply({ get: (n) => (n === 'webServer' ? server : null) }, { dbPath })

if (!holdout) {
  // ── 1. /list 暴露设置（缺行时回落默认值）──
  const a = await list()
  ok(a.settings && a.settings.starThreshold === 5, 'settings.starThreshold default 5')
  ok(a.settings.undoWindowHours === 24, 'settings.undoWindowHours default 24')
  ok(a.settings.backupKeep === 3, 'settings.backupKeep default 3')
  ok(a.settings.auditKeep === 500, 'settings.auditKeep default 500')
  // D8-21：多了一项文本型（OAuth App Client ID），数值项仍是 4 项
  ok(Array.isArray(a.settingsSpec) && a.settingsSpec.filter((s) => s.type !== 'text').length === 4, 'settingsSpec 4 numeric items')
  ok(a.settingsSpec.every((s) => s.key && s.label && (s.type === 'text' ? s.maxLen != null : (s.min != null && s.max != null))), 'settingsSpec fields complete')

  // ── 2. 健康计数自证（库体积/备份/标签/审计都给得出来）──
  ok(a.health && typeof a.health.dbBytes === 'number' && a.health.dbBytes > 0, 'health.dbBytes > 0')
  ok(a.health.schema === 11, 'health.schema 11（D8-22-2 取消对账）')
  ok(a.health.repos === 1, 'health.repos counts repo_facts')
  ok(a.health.owned === 1, 'health.owned counts owned_facts')
  ok(a.health.backups && typeof a.health.backups.count === 'number', 'health.backups.count number')
  ok(a.health.auditRows != null, 'health.auditRows present')

  // ── 3. 自有仓富字段落进 viewModel ──
  const own = (a.owned || [])[0]
  ok(own && own.forks_count === 3, 'owned.forks_count exposed')
  ok(own && own.open_issues_count === 2, 'owned.open_issues_count exposed')
  ok(own && own.license_spdx === 'MIT', 'owned.license_spdx exposed')
  ok(own && own.homepage === 'https://x.y', 'owned.homepage exposed')

  // ── 4. POST /settings 写入并回读 ──
  const w = await post('/dsh-star-curator/settings', { settings: { starThreshold: 9 } })
  ok(w.status === 200 && w.json && w.json.ok, 'POST /settings ok')
  ok(w.json && w.json.settings && w.json.settings.starThreshold === 9, 'POST /settings echoes 9')
  const b = await list()
  ok(b.settings.starThreshold === 9, '/list reflects new threshold')
  ok(String(one("SELECT value FROM panel_settings WHERE key='starThreshold'").value) === '9', 'panel_settings row written')

  // ── 5. 非法值 / 未知键整批拒，不留半截设置 ──
  const bad1 = await post('/dsh-star-curator/settings', { settings: { starThreshold: 999 } })
  ok(bad1.status === 400, 'out-of-range rejected 400')
  ok((await list()).settings.starThreshold === 9, 'reject leaves value untouched')
  const bad2 = await post('/dsh-star-curator/settings', { settings: { nope: 1 } })
  ok(bad2.status === 400, 'unknown key rejected 400')
  const bad3 = await post('/dsh-star-curator/settings', { settings: { auditKeep: 1 } })
  ok(bad3.status === 400, 'auditKeep below min rejected')
  const mixed = await post('/dsh-star-curator/settings', { settings: { backupKeep: 5, undoWindowHours: 0 } })
  ok(mixed.status === 400, 'one bad value rejects whole batch')
  const after = await list()
  ok(after.settings.backupKeep === 3 && after.settings.undoWindowHours === 24, 'partial batch not written (both still default)')

  // ── 6. 阈值真的接到雷达判定上（降到 1 时 delta 2 也算 hot）──
  {
    const db = new DatabaseSync(dbPath)
    db.prepare("INSERT INTO star_snapshots(repo_id,taken_at,stars) VALUES(501,'2026-12-01T00:00:00Z',10)").run()
    db.prepare("INSERT INTO star_snapshots(repo_id,taken_at,stars) VALUES(501,'2026-12-20T00:00:00Z',12)").run()
    db.close()
  }
  const c = await list()
  ok(!c.valueSignal || !c.valueSignal['501'] || !c.valueSignal['501'].hot, 'delta 2 not hot at threshold 9')
  await post('/dsh-star-curator/settings', { settings: { starThreshold: 1 } })
  const d = await list()
  ok(d.valueSignal && d.valueSignal['501'] && d.valueSignal['501'].hot === true, 'delta 2 hot at threshold 1')
} else {
  // holdout：空库默认值 + 改一项 + 范围边界
  const a = await list()
  ok(a.settings.starThreshold === 5 && a.settings.auditKeep === 500, 'holdout defaults intact')
  ok(a.health && a.health.repos === 0, 'holdout health.repos 0 on empty db')
  const w = await post('/dsh-star-curator/settings', { settings: { auditKeep: 50 } })
  ok(w.status === 200 && w.json.settings.auditKeep === 50, 'holdout set auditKeep 50 (min)')
  const e = await post('/dsh-star-curator/settings', { settings: { auditKeep: 49 } })
  ok(e.status === 400, 'holdout below min rejected')
  const f = await post('/dsh-star-curator/settings', { settings: { undoWindowHours: 168 } })
  ok(f.status === 200 && f.json.settings.undoWindowHours === 168, 'holdout set undoWindowHours 168 (max)')
  const g = await post('/dsh-star-curator/settings', { settings: { undoWindowHours: 1.5 } })
  ok(g.status === 400, 'holdout non-integer rejected')
}

try { disp && disp() } catch (_) {}
console.log((fail ? 'FAIL' : 'PASS') + ' settings-check ' + (holdout ? 'holdout ' : '') + pass + '/' + (pass + fail))
process.exit(fail ? 1 : 0)
