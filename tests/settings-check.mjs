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
  ok(a.settings && a.settings.hotPct === 10, 'settings.hotPct default 10')
  // D2：三个假旋钮改为只读披露——不再出现在可编辑 settings 里，改以顶层常量 + 披露文案给真实值
  ok(a.settings.undoWindowHours === undefined && a.settings.backupKeep === undefined && a.settings.auditKeep === undefined, 'fake knobs not in editable settings')
  ok(a.undoWindowHours === 24 && a.auditKeep === 500 && a.backupKeep === 3, 'read-only policy values 24/500/3 exposed')
  ok(Array.isArray(a.settingsPolicy) && a.settingsPolicy.length === 3, 'settingsPolicy lists 3 fixed policies')
  ok(a.settingsPolicy.some((p) => p.key === 'undoWindowHours' && p.value === 24)
    && a.settingsPolicy.some((p) => p.key === 'auditKeep' && p.value === 500)
    && a.settingsPolicy.some((p) => p.key === 'backupKeep' && p.value === 3), 'settingsPolicy values 24/500/3')
  ok(typeof a.settingsDisclosure === 'string' && /24\s*小时/.test(a.settingsDisclosure)
    && /500\s*条/.test(a.settingsDisclosure) && /3\s*份/.test(a.settingsDisclosure), 'disclosure text carries 24h/500/3')
  ok(Array.isArray(a.settingsSpec) && a.settingsSpec.length === 6
    && a.settingsSpec.some((s) => s.key === 'hotPct' && s.type === 'int' && s.def === 10)
    && a.settingsSpec.some((s) => s.key === 'githubOauthClientId' && s.type === 'text')
    && a.settingsSpec.some((s) => s.key === 'starsGrowth' && s.type === 'bool' && s.def === 0)
    && a.settingsSpec.some((s) => s.key === 'ownedGrowth' && s.type === 'bool' && s.def === 0)
    && a.settingsSpec.some((s) => s.key === 'autoSnapshot' && s.type === 'bool' && s.def === 1)
    && a.settingsSpec.some((s) => s.key === 'devBorrowHint' && s.type === 'bool' && s.def === 1), 'settingsSpec = 2 原有 + 3 涨幅开关（默认关/关/开）+ 1 开发借鉴提醒（默认开）')
  ok(!a.settingsSpec.some((s) => ['undoWindowHours', 'auditKeep', 'backupKeep'].includes(s.key)), 'fake knobs not in settingsSpec')
  ok(a.settingsSpec.every((s) => s.key && s.label && (s.type === 'text' ? s.maxLen != null : (s.type === 'bool' ? s.def != null : (s.min != null && s.max != null)))), 'settingsSpec fields complete')

  // ── 2. 健康计数自证（库体积/备份/标签/审计都给得出来）──
  ok(a.health && typeof a.health.dbBytes === 'number' && a.health.dbBytes > 0, 'health.dbBytes > 0')
  ok(a.health.schema === 13, 'health.schema 13（v0.4.21 该一眼 v2 archived）')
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
  const w = await post('/dsh-star-curator/settings', { settings: { hotPct: 9 } })
  ok(w.status === 200 && w.json && w.json.ok, 'POST /settings ok')
  ok(w.json && w.json.settings && w.json.settings.hotPct === 9, 'POST /settings echoes 9')
  const b = await list()
  ok(b.settings.hotPct === 9, '/list reflects new hotPct')
  ok(String(one("SELECT value FROM panel_settings WHERE key='hotPct'").value) === '9', 'panel_settings row written')

  // ── 5. 非法值 / 未知键整批拒，不留半截设置 ──
  const bad1 = await post('/dsh-star-curator/settings', { settings: { hotPct: 999 } })
  ok(bad1.status === 400, 'out-of-range rejected 400')
  ok((await list()).settings.hotPct === 9, 'reject leaves value untouched')
  const bad2 = await post('/dsh-star-curator/settings', { settings: { nope: 1 } })
  ok(bad2.status === 400, 'unknown key rejected 400')
  const bad3 = await post('/dsh-star-curator/settings', { settings: { auditKeep: 1 } })
  ok(bad3.status === 400, 'auditKeep rejected (read-only policy)')
  const bad4 = await post('/dsh-star-curator/settings', { settings: { backupKeep: 5 } })
  ok(bad4.status === 400, 'backupKeep rejected (read-only policy)')
  const bad5 = await post('/dsh-star-curator/settings', { settings: { undoWindowHours: 24 } })
  ok(bad5.status === 400, 'undoWindowHours rejected (read-only policy)')
  const mixed = await post('/dsh-star-curator/settings', { settings: { backupKeep: 5, undoWindowHours: 0 } })
  ok(mixed.status === 400, 'one bad value rejects whole batch')
  const after = await list()
  ok(after.settings.hotPct === 9 && after.settings.undoWindowHours === undefined && after.auditKeep === 500 && after.backupKeep === 3, 'rejected batch writes nothing')
  ok(!one("SELECT value FROM panel_settings WHERE key='backupKeep'") && !one("SELECT value FROM panel_settings WHERE key='auditKeep'") && !one("SELECT value FROM panel_settings WHERE key='undoWindowHours'"), 'no policy rows written to panel_settings')

  // ── 6. 分位真的接到雷达判定上（v0.4.21 B3：「升温」= 在涨仓里取前 pct%，自适应分位）──
  {
    const db = new DatabaseSync(dbPath)
    db.prepare("INSERT INTO star_snapshots(repo_id,taken_at,stars) VALUES(501,'2026-12-01T00:00:00Z',10)").run()
    db.prepare("INSERT INTO star_snapshots(repo_id,taken_at,stars) VALUES(501,'2026-12-20T00:00:00Z',12)").run()
    db.prepare("INSERT INTO star_snapshots(repo_id,taken_at,stars) VALUES(502,'2026-12-01T00:00:00Z',10)").run()
    db.prepare("INSERT INTO star_snapshots(repo_id,taken_at,stars) VALUES(502,'2026-12-20T00:00:00Z',20)").run()
    db.prepare("INSERT INTO star_snapshots(repo_id,taken_at,stars) VALUES(503,'2026-12-01T00:00:00Z',10)").run()
    db.prepare("INSERT INTO star_snapshots(repo_id,taken_at,stars) VALUES(503,'2026-12-20T00:00:00Z',15)").run()
    db.close()
  }
  await post('/dsh-star-curator/settings', { settings: { hotPct: 1 } })
  const d = await list()
  ok(d.valueSignal && d.valueSignal['502'] && d.valueSignal['502'].hot === true, 'hotPct=1 → 涨最多的 502 升温')
  ok(d.valueSignal['501'] && d.valueSignal['501'].hot === false && d.valueSignal['503'].hot === false, 'hotPct=1 → 501/503 不升温（但仍有增量信号）')
  await post('/dsh-star-curator/settings', { settings: { hotPct: 50 } })
  const d2 = await list()
  ok(d2.valueSignal['503'].hot === true && d2.valueSignal['501'].hot === false, 'hotPct=50 → 502/503 升温，501 不升温')
} else {
  // holdout：空库默认值 + 只读策略拒写 + 可编辑项边界
  const a = await list()
  ok(a.settings.hotPct === 10 && a.auditKeep === 500 && a.backupKeep === 3 && a.undoWindowHours === 24, 'holdout defaults intact')
  ok(a.health && a.health.repos === 0, 'holdout health.repos 0 on empty db')
  const w = await post('/dsh-star-curator/settings', { settings: { auditKeep: 50 } })
  ok(w.status === 400, 'holdout auditKeep is read-only (rejected)')
  const f = await post('/dsh-star-curator/settings', { settings: { undoWindowHours: 168 } })
  ok(f.status === 400, 'holdout undoWindowHours is read-only (rejected)')
  const g = await post('/dsh-star-curator/settings', { settings: { hotPct: 1.5 } })
  ok(g.status === 400, 'holdout non-integer rejected')
  const t = await post('/dsh-star-curator/settings', { settings: { githubOauthClientId: 'Iv1.0123456789abcdef' } })
  ok(t.status === 200 && t.json.settings.githubOauthClientId === 'Iv1.0123456789abcdef', 'holdout text setting writable')
  const tl = await post('/dsh-star-curator/settings', { settings: { githubOauthClientId: 'x'.repeat(81) } })
  ok(tl.status === 400, 'holdout text over maxLen rejected')
  const ts = await post('/dsh-star-curator/settings', { settings: { githubOauthClientId: 'has space' } })
  ok(ts.status === 400, 'holdout text with whitespace rejected')
}

try { disp && disp() } catch (_) {}
console.log((fail ? 'FAIL' : 'PASS') + ' settings-check ' + (holdout ? 'holdout ' : '') + pass + '/' + (pass + fail))
process.exit(fail ? 1 : 0)
