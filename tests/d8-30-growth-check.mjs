/**
 * v0.4.21 热度感知 / 历史涨幅（方案 10 v3）——全临时库 / 假 fetch，不联网不碰真库。
 *
 * 覆盖：
 *  A. lib/growth.mjs 纯函数：按天去重、精确/≈估算/区间/均速兜底、榜单排序
 *  B. settings bool 开关：默认 0/0/1、校验、describeSettings
 *  C. schema v13：owned_snapshots / repo_created_at / archived；旧库（无新列）仍能 upsert
 *  D. 采集：upsertStars 写 repo_created_at；owned_fetch 写 repo_created_at；recordOwnedSnapshots 幂等/缺表不抛
 *  E. /list 路由：开关开才算（关=null）、榜单与行内文案、ownedFetchedAt
 *  F. /owned/fetch 路由：ownedGrowth 开才记自有仓快照，关不记
 *  G. 界面静态护栏：GrowthBoard / 开关渲染 / 自动补抓条件 / 契约登记
 */
import { EventEmitter } from 'node:events'
import { readFileSync, existsSync, unlinkSync, mkdtempSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'

const HERE = dirname(fileURLToPath(import.meta.url))
process.env.D8_STAR_DIR = mkdtempSync(join(tmpdir(), 'd8growth-'))
const G = await import(pathToFileURL(join(HERE, '..', 'lib', 'growth.mjs')).href)
const SET = await import(pathToFileURL(join(HERE, '..', 'lib', 'settings.mjs')).href)
const SF = await import(pathToFileURL(join(HERE, '..', 'lib', 'star_fetch.mjs')).href)
const OF = await import(pathToFileURL(join(HERE, '..', 'lib', 'owned_fetch.mjs')).href)
const { apply, readPanelData } = await import(pathToFileURL(join(HERE, '..', 'lib', 'index.mjs')).href)
const { schemaPath } = await import(pathToFileURL(join(HERE, 'paths.mjs')).href)
const SCHEMA = readFileSync(schemaPath(), 'utf8').replace(/\r\n/g, '\n')
const SRC = readFileSync(join(HERE, '..', 'client.js'), 'utf8')

let pass = 0, fail = 0
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m) } }
const eq = (a, b, m) => ok(a === b, m + '（期望 ' + JSON.stringify(b) + ' 实际 ' + JSON.stringify(a) + '）')
const has = (s, sub, m) => ok(String(s == null ? '' : s).includes(sub), m + '：缺 ' + JSON.stringify(sub))
const DAY = 86400000
const NOW = Date.parse('2026-12-26T12:00:00Z')
const iso = (msAgo) => new Date(NOW - msAgo).toISOString().replace(/\.\d{3}Z$/, 'Z')

// ── A. growth 纯函数 ──
{
  // 同一天两次抓取 → 一层（取当天最后一层）；乱序输入也能排好
  const series = G.dailySeries([
    { repo_id: 1, taken_at: iso(10 * DAY), stars: 100 },
    { repo_id: 1, taken_at: iso(10 * DAY - 3600000), stars: 102 },
    { repo_id: 1, taken_at: iso(0), stars: 130 },
    { repo_id: 2, taken_at: iso(5 * DAY), stars: 10 },
    { repo_id: 2, taken_at: iso(1 * DAY), stars: 12 },
    { repo_id: 3, taken_at: iso(2 * DAY), stars: null },
    { repo_id: 4, taken_at: 'not-a-date', stars: 5 },
  ])
  eq(series[1].length, 2, 'A1 同一天两次抓取按天去重成一层')
  eq(series[1][0].stars, 102, 'A2 同一天取当天最后一层（时间更晚的那条覆盖旧的）')
  eq(series[2].length, 2, 'A3 乱序仍升序成两层')
  ok(series[2][0].t < series[2][1].t, 'A4 升序')
  eq(series[3], undefined, 'A5 stars=null 的层被跳过')
  eq(series[4], undefined, 'A6 时间不可解析的层被跳过')
}
{
  // 只有一层 + 有创建时间 → 只有均速（按仓库年龄）
  const g = G.computeRepoGrowth([{ t: NOW - DAY, day: 'x', stars: 50 }], { nowMs: NOW, createdAt: iso(100 * DAY) })
  eq(g.layers, 1, 'A7 layers=1')
  eq(g.windows[7], null, 'A8 一层没有周涨幅')
  eq(g.interval, null, 'A9 一层没有区间')
  eq(g.avgBasis, 'age', 'A10 均速按仓库年龄')
  ok(Math.abs(g.avgPerDay - 0.5) < 0.02, 'A11 均速 50/100 天 = 0.5，得 ' + g.avgPerDay)
  const g2 = G.computeRepoGrowth([{ t: NOW - DAY, day: 'x', stars: 50 }], { nowMs: NOW })
  eq(g2.avgPerDay, null, 'A12 一层且无创建时间 → 均速 null')
  // 两层 10 天前→现在，最老 10 天：周精确、月/季估算
  const g3 = G.computeRepoGrowth([{ t: NOW - 10 * DAY, day: 'a', stars: 100 }, { t: NOW, day: 'b', stars: 130 }], { nowMs: NOW, createdAt: iso(100 * DAY) })
  eq(g3.windows[7].delta, 30, 'A13 周精确：10 天前那层 100 → 现在 130')
  eq(g3.windows[7].est, false, 'A14 够老（≥7 天）不带 ≈')
  eq(g3.windows[30].est, true, 'A15 不够 30 天 → 估算')
  eq(g3.windows[30].delta, 90, 'A16 基准层日均 3/天 × 30 = 90')
  eq(g3.windows[90].delta, 270, 'A17 季估算 3/天 × 90 = 270')
  eq(g3.interval.days, 10, 'A18 区间 10 天')
  eq(g3.interval.delta, 30, 'A19 区间 +30')
  eq(g3.interval.perDay, 3, 'A20 区间日均 3')
  // 三层都够老：周/月/季都用「目标日之前最近的一层」
  const s4 = [
    { t: NOW - 120 * DAY, day: 'a', stars: 10 },
    { t: NOW - 40 * DAY, day: 'b', stars: 60 },
    { t: NOW - 20 * DAY, day: 'c', stars: 90 },
    { t: NOW, day: 'd', stars: 150 },
  ]
  const g4 = G.computeRepoGrowth(s4, { nowMs: NOW })
  eq(g4.windows[7].delta, 60, 'A21 周精确：7 天前之前最近层是 20 天前（90）→ +60')
  eq(g4.windows[30].delta, 90, 'A22 月精确：30 天前之前最近层是 40 天前（60）→ +90')
  eq(g4.windows[90].delta, 140, 'A23 季精确：90 天前之前最近层是 120 天前（10）→ +140')
  ok(g4.windows[7].est === false && g4.windows[30].est === false && g4.windows[90].est === false, 'A24 三窗口都精确')
  // 无创建时间时均速退回观测区间日均
  eq(g4.avgBasis, 'snapshots', 'A25 无创建时间 → 均速用观测区间日均')
  eq(g4.avgPerDay, g4.interval.perDay, 'A26 均速 == 区间日均')
}
{
  // 榜单：按周涨幅降序、limit、带 ≈ 文案
  const snaps = [
    { repo_id: 11, taken_at: iso(10 * DAY), stars: 100 }, { repo_id: 11, taken_at: iso(0), stars: 140 },
    { repo_id: 12, taken_at: iso(10 * DAY), stars: 50 }, { repo_id: 12, taken_at: iso(0), stars: 70 },
    { repo_id: 13, taken_at: iso(0), stars: 5 },
  ]
  const g = G.computeGrowth(snaps, { nowMs: NOW, names: { 11: 'a/big', 12: 'b/mid' }, limit: 10 })
  eq(g.board[7].length, 2, 'A27 只有两层以上的仓进榜（一层不进）')
  eq(g.board[7][0].repo_id, 11, 'A28 第一名按周涨幅降序')
  eq(g.board[7][0].full_name, 'a/big', 'A29 带 full_name')
  eq(g.board[7][0].text, '+40', 'A30 精确文案 +40')
  ok(/周 \+40/.test(g.perRepo[11].line), 'A31 行内文案含 周 +40：' + g.perRepo[11].line)
  ok(/均速 \+/.test(g.perRepo[11].line), 'A32 行内文案含均速')
  eq(g.perRepo[13].windows[7], null, 'A33 一层仓 windows 为空')
  eq(g.board[30][0].text, '≈ +120', 'A34 估算文案带 ≈：' + g.board[30][0].text)
  eq(g.board[7].length, 2, 'A35 limit 生效')
  const lim = G.computeGrowth(snaps, { nowMs: NOW, names: {}, limit: 1 })
  eq(lim.board[7].length, 1, 'A36 limit=1')
  ok(G.growthTitle(g.perRepo[11]).length > 0, 'A37 悬停说明非空')
  eq(G.growthLine(null), '', 'A38 null → 空串')
}

// ── B. settings bool ──
{
  const p = join(mkdtempSync(join(tmpdir(), 'd8g-set-')), 's.db')
  const db = new DatabaseSync(p)
  db.exec(SCHEMA)
  const d0 = SET.getSettings(db)
  eq(d0.starsGrowth, 0, 'B1 starsGrowth 默认关')
  eq(d0.ownedGrowth, 0, 'B2 ownedGrowth 默认关')
  eq(d0.autoSnapshot, 1, 'B3 autoSnapshot 默认开')
  const r1 = SET.setSettings(db, { starsGrowth: 1, ownedGrowth: true, autoSnapshot: '0' })
  ok(r1.ok === true, 'B4 保存 bool（1/true/"0"）成功')
  const d1 = SET.getSettings(db)
  ok(d1.starsGrowth === 1 && d1.ownedGrowth === 1 && d1.autoSnapshot === 0, 'B5 回读 1/1/0：' + JSON.stringify(d1))
  const r2 = SET.setSettings(db, { starsGrowth: 'yes' })
  ok(r2.ok === false && r2.errors.length > 0, 'B6 非法 bool 拒收')
  eq(SET.getSettings(db).starsGrowth, 1, 'B7 拒收后旧值不动')
  const r3 = SET.setSettings(db, { starsGrowth: 2 })
  ok(r3.ok === false, 'B8 bool 2 拒收')
  const spec = SET.describeSettings()
  ok(spec.some((s) => s.key === 'starsGrowth' && s.type === 'bool' && s.def === 0), 'B9 describeSettings 含 bool 项')
  ok(spec.some((s) => s.key === 'autoSnapshot' && s.type === 'bool' && s.def === 1), 'B10 autoSnapshot def=1')
  db.close()
}

// ── C. schema v13 与旧库兼容 ──
{
  const p = join(mkdtempSync(join(tmpdir(), 'd8g-sch-')), 'l.db')
  const db = new DatabaseSync(p)
  db.exec(SCHEMA)
  eq(db.prepare('SELECT version FROM schema_version').get().version, 13, 'C1 schema_version=13')
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name)
  ok(tables.includes('owned_snapshots'), 'C2 owned_snapshots 表存在')
  const fcols = db.prepare('PRAGMA table_info(repo_facts)').all().map((r) => r.name)
  ok(fcols.includes('repo_created_at'), 'C3 repo_facts.repo_created_at 存在')
  const ocols = db.prepare('PRAGMA table_info(owned_facts)').all().map((r) => r.name)
  ok(ocols.includes('repo_created_at'), 'C4 owned_facts.repo_created_at 存在')
  db.close()

  // 旧库（v11 结构：无 repo_created_at / 无 owned_snapshots）仍能 upsert，不抛
  const oldSchema = SCHEMA
    .replace(/\n  repo_created_at TEXT,[^\n]*/g, '')
    .replace(/CREATE TABLE owned_snapshots[\s\S]*?CREATE INDEX idx_owned_snapshots_taken ON owned_snapshots\(taken_at\);\n/, '')
    .replace('VALUES (13)', 'VALUES (11)').replace(/\n  archived      INTEGER NOT NULL DEFAULT 0,[^\n]*/g, '')
  const p2 = join(mkdtempSync(join(tmpdir(), 'd8g-old-')), 'l.db')
  const db2 = new DatabaseSync(p2)
  db2.exec(oldSchema)
  const item = (id, name) => ({ starred_at: iso(DAY), repo: { id, full_name: name, stargazers_count: 5, created_at: iso(200 * DAY) } })
  const r = SF.upsertStars(db2, [item(1, 'a/one'), item(2, 'a/two')], iso(0))
  ok(r.ok === true && r.inserted === 2, 'C5 旧库（无新列）upsert 不抛：' + JSON.stringify(r))
  const r2 = SF.upsertStars(db2, [item(1, 'a/one')], iso(DAY))
  ok(r2.ok === true && r2.updated === 1, 'C6 旧库更新也不抛')
  const ow = OF.upsertOwned(db2, [OF.mapRepoRow({ id: 9, full_name: 'me/x', private: false, stargazers_count: 3, created_at: iso(50 * DAY) }, iso(0))])
  ok(ow.ok === true, 'C7 旧库 owned_facts upsert 不抛：' + JSON.stringify(ow))
  const sn = OF.recordOwnedSnapshots(db2, [{ repo_id: 9, full_name: 'me/x', stargazers_count: 3 }], iso(0))
  ok(sn.ok === false && typeof sn.error === 'string', 'C8 旧库缺 owned_snapshots 表 → ok:false 不抛')
  db2.close()
}

// ── D. 采集写入 ──
{
  const p = join(mkdtempSync(join(tmpdir(), 'd8g-wr-')), 'l.db')
  const db = new DatabaseSync(p)
  db.exec(SCHEMA)
  const item = { starred_at: iso(30 * DAY), repo: { id: 501, full_name: 'o/r', stargazers_count: 20, created_at: '2024-01-02T03:04:05Z' } }
  SF.upsertStars(db, [item], iso(0))
  eq(db.prepare('SELECT repo_created_at FROM repo_facts WHERE repo_id=501').get().repo_created_at, '2024-01-02T03:04:05Z', 'D1 upsertStars 写入 repo_created_at')
  // 新一层没带 created_at（缺字段）→ 保留旧值（COALESCE）
  SF.upsertStars(db, [{ starred_at: iso(0), repo: { id: 501, full_name: 'o/r', stargazers_count: 25 } }], iso(DAY))
  eq(db.prepare('SELECT repo_created_at FROM repo_facts WHERE repo_id=501').get().repo_created_at, '2024-01-02T03:04:05Z', 'D2 缺 created_at 不覆盖旧值')
  const row = OF.mapRepoRow({ id: 601, full_name: 'me/own', private: false, stargazers_count: 7, forks_count: 1, created_at: '2023-05-06T00:00:00Z', pushed_at: iso(2 * DAY) }, iso(0))
  eq(row.repo_created_at, '2023-05-06T00:00:00Z', 'D3 mapRepoRow 取 created_at')
  const up = OF.upsertOwned(db, [row])
  ok(up.ok === true && up.inserted === 1, 'D4 upsertOwned 写入')
  eq(db.prepare('SELECT repo_created_at FROM owned_facts WHERE repo_id=601').get().repo_created_at, '2023-05-06T00:00:00Z', 'D5 owned_facts 存 repo_created_at')
  const s1 = OF.recordOwnedSnapshots(db, [row], iso(0))
  ok(s1.ok === true && s1.written === 1, 'D6 自有仓快照写入 1 条')
  const s2 = OF.recordOwnedSnapshots(db, [row], iso(0))
  ok(s2.ok === true && s2.written === 0, 'D7 同 taken_at 幂等（重复写 0 条）')
  const s3 = OF.recordOwnedSnapshots(db, [{ ...row, stargazers_count: 9 }], iso(DAY))
  ok(s3.ok === true && s3.written === 1, 'D8 新一层可写入')
  eq(db.prepare('SELECT COUNT(*) AS n FROM owned_snapshots').get().n, 2, 'D9 共 2 层')
  db.close()
}

// ── E. /list 路由：开关开才算 ──
function mkDb(path, opts) {
  const o = opts || {}
  if (existsSync(path)) unlinkSync(path)
  const db = new DatabaseSync(path)
  db.exec(SCHEMA)
  db.prepare("INSERT INTO repo_facts(repo_id,full_name,category,source,revision_hash,stargazers_count,repo_created_at,starred) VALUES(?,?,?,?,?,?,?,1)")
    .run(700, 'o/star', '工具', 'github', 'h', 130, iso(200 * DAY))
  db.prepare("INSERT INTO star_snapshots(repo_id,taken_at,stars) VALUES(700,?,100)").run(iso(10 * DAY))
  db.prepare("INSERT INTO star_snapshots(repo_id,taken_at,stars) VALUES(700,?,130)").run(iso(0))
  db.prepare("INSERT INTO owned_facts(repo_id,full_name,visibility,stargazers_count,repo_created_at,fetched_at) VALUES(?,?,?,?,?,?)")
    .run(800, 'me/proj', 'public', 45, iso(90 * DAY), iso(3 * DAY))
  db.prepare("INSERT INTO owned_snapshots(repo_id,taken_at,stars) VALUES(800,?,40)").run(iso(10 * DAY))
  db.prepare("INSERT INTO owned_snapshots(repo_id,taken_at,stars) VALUES(800,?,45)").run(iso(0))
  if (o.settings) {
    const st = db.prepare("INSERT INTO panel_settings(key,value) VALUES(?,?)")
    for (const [k, v] of Object.entries(o.settings)) st.run(k, String(v))
  }
  db.close()
}
{
  const p = join(mkdtempSync(join(tmpdir(), 'd8g-vm-')), 'l.db')
  mkDb(p, {})
  const vm0 = readPanelData(p)
  eq(vm0.starGrowth, null, 'E1 开关关着 → starGrowth=null（不算不显示）')
  eq(vm0.ownedGrowth, null, 'E2 开关关着 → ownedGrowth=null')
  eq(vm0.ownedFetchedAt, iso(3 * DAY), 'E3 ownedFetchedAt 有值')

  mkDb(p, { settings: { starsGrowth: 1, ownedGrowth: 1 } })
  const vm = readPanelData(p)
  ok(vm.starGrowth && vm.starGrowth.perRepo && vm.starGrowth.perRepo[700], 'E4 starsGrowth=1 → 有 700 的涨幅')
  const g = vm.starGrowth.perRepo[700]
  ok(/周 \+30/.test(g.line), 'E5 行内文案 周 +30：' + g.line)
  ok(vm.starGrowth.board[7] && vm.starGrowth.board[7].length === 1 && vm.starGrowth.board[7][0].full_name === 'o/star', 'E6 周榜有 o/star')
  ok(vm.ownedGrowth && vm.ownedGrowth.perRepo && vm.ownedGrowth.perRepo[800], 'E7 ownedGrowth=1 → 有 800 的涨幅')
  ok(/周 \+5/.test(vm.ownedGrowth.perRepo[800].line), 'E8 自有仓行内 周 +5：' + vm.ownedGrowth.perRepo[800].line)
  ok(/均速 \+/.test(vm.ownedGrowth.perRepo[800].line), 'E9 自有仓有均速')
  // 旧库（无 owned_snapshots / 无 repo_created_at）开着开关也不炸
  const oldSchema = SCHEMA
    .replace(/\n  repo_created_at TEXT,[^\n]*/g, '')
    .replace(/CREATE TABLE owned_snapshots[\s\S]*?CREATE INDEX idx_owned_snapshots_taken ON owned_snapshots\(taken_at\);\n/, '')
  const p2 = join(mkdtempSync(join(tmpdir(), 'd8g-vmold-')), 'l.db')
  const db = new DatabaseSync(p2)
  db.exec(oldSchema)
  db.prepare("INSERT INTO repo_facts(repo_id,full_name,category,source,revision_hash,stargazers_count,starred) VALUES(700,'o/star','工具','github','h',130,1)").run()
  db.prepare("INSERT INTO star_snapshots(repo_id,taken_at,stars) VALUES(700,?,100)").run(iso(10 * DAY))
  db.prepare("INSERT INTO star_snapshots(repo_id,taken_at,stars) VALUES(700,?,130)").run(iso(0))
  db.prepare("INSERT INTO owned_facts(repo_id,full_name,visibility,stargazers_count) VALUES(800,'me/proj','public',45)").run()
  db.prepare("INSERT INTO panel_settings(key,value) VALUES('starsGrowth','1'),('ownedGrowth','1')").run()
  db.close()
  const vmOld = readPanelData(p2)
  ok(vmOld.starGrowth && vmOld.starGrowth.perRepo[700], 'E10 旧库开 starsGrowth 不炸（仍能用已有快照）')
  ok(vmOld.ownedGrowth && Object.keys(vmOld.ownedGrowth.perRepo || {}).length === 0, 'E11 旧库无 owned_snapshots → 自有仓涨幅空表不炸')
}

// ── F. /owned/fetch 路由：ownedGrowth 开才记快照 ──
const ORIG_FETCH = globalThis.fetch
function fakeCtx(init) {
  const m = new Map(Object.entries(init || {}))
  const creds = {
    async resolve(ref) { return m.has(ref) ? { value: m.get(ref), source: 'store' } : undefined },
    async describe(ref) { return { configured: m.has(ref), writable: true } },
    async set(ref, v) { m.set(ref, String(v)) },
    async unset(ref) { m.delete(ref) },
  }
  return { get: (n) => (n === 'credentials' ? creds : undefined), credentials: creds, _m: m }
}
function mkReq(method, body) {
  const req = new EventEmitter(); req.method = method
  setImmediate(() => { if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end') })
  return req
}
function mkRes() { return { status: 0, body: '', writeHead(s) { this.status = s; return this }, end(s) { this.body = s == null ? '' : String(s) } } }
function mkServer() { const routes = new Map(); return { routes, register({ path, handler }) { routes.set(path, handler); return () => routes.delete(path) } } }
async function call(server, path, method, body) {
  const h = server.routes.get(path); if (!h) throw new Error('route missing ' + path)
  const res = mkRes(); await h(mkReq(method, body), res)
  let json = null; try { json = res.body ? JSON.parse(res.body) : null } catch (_) {}
  return { status: res.status, json }
}
const TOKEN = 'gho_' + 'G'.repeat(36)
async function ownedRoute(opts) {
  const p = join(mkdtempSync(join(tmpdir(), 'd8g-route-')), 'l.db')
  const db = new DatabaseSync(p)
  db.exec(SCHEMA)
  if (opts && opts.ownedGrowth != null) db.prepare("INSERT INTO panel_settings(key,value) VALUES('ownedGrowth',?)").run(String(opts.ownedGrowth))
  db.close()
  globalThis.fetch = async (url) => {
    const page = Number((/[?&]page=(\d+)/.exec(String(url)) || [0, '1'])[1])
    const body = page === 1 ? [{ id: 901, full_name: 'me/one', private: false, stargazers_count: 12, forks_count: 2, created_at: '2024-02-02T00:00:00Z', pushed_at: iso(DAY), description: 'd', topics: [] }] : []
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', 'x-ratelimit-remaining': '4999' } })
  }
  const server = mkServer()
  apply({ get: (n) => (n === 'webServer' ? server : null), credentials: fakeCtx({ D8_GH_TOKEN: TOKEN }).credentials }, { dbPath: p })
  const r = await call(server, '/dsh-star-curator/owned/fetch', 'POST', {})
  const db2 = new DatabaseSync(p, { readOnly: true })
  const snaps = db2.prepare('SELECT COUNT(*) AS n FROM owned_snapshots WHERE repo_id=901').get().n
  const created = db2.prepare('SELECT repo_created_at FROM owned_facts WHERE repo_id=901').get().repo_created_at
  db2.close()
  return { r, snaps, created }
}
try {
  const off = await ownedRoute({ ownedGrowth: 0 })
  ok(off.r.status === 200 && off.r.json.ok === true, 'F1 路由成功（默认关）')
  eq(off.snaps, 0, 'F2 ownedGrowth=0 → 不记自有仓快照（不替用户攒历史）')
  eq(off.created, '2024-02-02T00:00:00Z', 'F3 抓取仍写 repo_created_at')
  const on = await ownedRoute({ ownedGrowth: 1 })
  ok(on.r.status === 200 && on.r.json.ok === true, 'F4 路由成功（开关开）')
  eq(on.snaps, 1, 'F5 ownedGrowth=1 → 记一层自有仓快照')
  eq(on.r.json.ownedSnapshots, 1, 'F6 响应带 ownedSnapshots 计数')
} finally { globalThis.fetch = ORIG_FETCH }

// ── G. 界面静态护栏 + __test ──
const ReactStub = {
  Fragment: 'Fragment',
  createElement(type, props, ...kids) {
    const p = props || {}
    const children = []
    const push = (k) => { if (Array.isArray(k)) k.forEach(push); else if (k != null && k !== false) children.push(k) }
    push(kids)
    if (children.length && p.children === undefined) p.children = children.length === 1 ? children[0] : children
    return { type, props: p, children }
  },
  useState(init) { return [typeof init === 'function' ? init() : init, () => {}] },
  useRef(v) { return { current: v } },
  useEffect() {},
  useId() { return 'uid' },
  Component: class { constructor(p) { this.props = p || {} } setState() {} },
}
let cfg = null
globalThis.window = { __ModuleLoader__: { load(c) { cfg = c } } }
globalThis.document = { createElement: () => ({ setAttribute() {}, appendChild() {}, textContent: '' }), head: { appendChild() {} } }
try {
  await import(pathToFileURL(join(HERE, '..', 'client.js')).href)
  const T = cfg.factory((n) => { if (n === 'react') return ReactStub; throw new Error('unexpected ' + n) }).__test
  ok(typeof T.GrowthBoard === 'function', 'G1 __test 暴露 GrowthBoard')
  ok(T.frontRegistry().GrowthBoard === T.GrowthBoard, 'G2 运行时自检注册表含 GrowthBoard')
  const table = T.FEATURE_CONTRACT
  ok(table.some((f) => f.id === 'stars.growth' && f.front === 'GrowthBoard' && f.test === 'd8-30-growth-check'), 'G3 契约登记 stars.growth')
  ok(table.some((f) => f.id === 'owned.growth' && f.back === '/dsh-star-curator/owned/fetch' && f.test === 'd8-30-growth-check'), 'G4 契约登记 owned.growth')
  eq(T.selfCheck().length, 0, 'G5 自检无缺失')

  // bool 开关渲染：role=switch，onChange 回传 1/0
  let got = null
  const field = T.renderSettingField({ key: 'starsGrowth', label: '星标涨幅记录', type: 'bool', def: 0 }, 0, (k, v) => { got = [k, v] })
  const findInput = (node, acc = []) => {
    if (!node || typeof node !== 'object') return acc
    if (Array.isArray(node)) { node.forEach((n) => findInput(n, acc)); return acc }
    if (node.type === 'input' && node.props && node.props.role === 'switch') acc.push(node)
    ;(node.children || []).forEach((n) => findInput(n, acc))
    return acc
  }
  const sw = findInput(field)[0]
  ok(!!sw, 'G6 bool 设置渲染成开关（role=switch）')
  eq(sw.props.checked, false, 'G7 值 0 → 关')
  sw.props.onChange({ target: { checked: true } })
  eq(got && got[0], 'starsGrowth', 'G8 onChange 带 key')
  eq(got && got[1], 1, 'G9 onChange 开 → 1')
  const fieldOn = T.renderSettingField({ key: 'autoSnapshot', label: 'x', type: 'bool', def: 1 }, 1, () => {})
  eq(findInput(fieldOn)[0].props.checked, true, 'G10 值 1 → 开')

  // 榜单组件：空数据不渲染；有数据出周/月/季按钮 + 行
  const empty = T.GrowthBoard({ growth: { board: { 7: [], 30: [], 90: [] }, perRepo: {} } })
  eq(empty, null, 'G11 空榜单不渲染')
  const board = T.GrowthBoard({ growth: { board: { 7: [{ repo_id: 1, full_name: 'a/b', delta: 5, est: false, stars: 10, text: '+5' }], 30: [], 90: [] }, perRepo: {} }, title: '涨幅榜' })
  const textOf = (node, acc = []) => {
    if (node == null) return acc
    if (typeof node === 'string' || typeof node === 'number') { acc.push(String(node)); return acc }
    if (Array.isArray(node)) { node.forEach((n) => textOf(n, acc)); return acc }
    ;(node.children || []).forEach((n) => textOf(n, acc))
    return acc
  }
  const txt = textOf(board).join(' ')
  ok(/涨幅榜/.test(txt) && /周/.test(txt) && /月/.test(txt) && /季/.test(txt), 'G12 榜单有标题与周/月/季切换：' + txt)
  ok(/a\/b/.test(txt) && /\+5/.test(txt), 'G13 榜单行有仓库名与涨幅：' + txt)
} catch (e) {
  fail++; console.log('  FAIL: G client.js 载入/渲染 ::', String((e && e.message) || e))
}

// 源码护栏
ok(/function GrowthBoard\(props\)/.test(SRC), 'G14 GrowthBoard 定义在稳定位置（不在 StarsPage 内部）')
ok(/const growthBoard = vm && vm\.starGrowth/.test(SRC), 'G15 StarsPage 按 vm.starGrowth 决定是否显示榜单')
ok(/growth: gp \? gp\.line : ''/.test(SRC), 'G16 行内/详情透传涨幅文案')
ok(/props\.growth \? h\('span', \{ className: 'gs-badge gs-growth'/.test(SRC), 'G17 LedgerRow 行内显示涨幅')
ok(/ogAll \? h\(GrowthBoard, \{ growth: ogAll/.test(SRC), 'G18 OwnedPage 显示自有仓涨幅榜')
ok(/if \(!st\.autoSnapshot \|\| !\(st\.starsGrowth \|\| st\.ownedGrowth\)\) return/.test(SRC), 'G19 自动补抓受 autoSnapshot + 开关约束')
ok(/20 \* 3600 \* 1000/.test(SRC) && /vm\.sync && vm\.sync\.last_ok_at/.test(SRC) && /vm\.ownedFetchedAt/.test(SRC), 'G20 自动补抓按 20 小时判定（星标看 sync，自有仓看 fetched_at）')
ok(/\.gs-growthboard\{/.test(SRC) && /\.gs-growth-win\.gs-on\{/.test(SRC), 'G21 涨幅榜样式在位')
ok(/if \(s && s\.type === 'bool'\)/.test(SRC), 'G22 renderSettingField 支持 bool 开关')
ok(!/按需现查|stargazers\?per_page/.test(SRC), 'G23 不预埋按需现查（方案 10 Q6 结论：不进第一批）')

console.log((fail ? 'FAIL' : 'PASS') + ' d8-30-growth-check ' + pass + '/' + (pass + fail))
process.exit(fail ? 1 : 0)
