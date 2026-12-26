/**
 * D8-22 验收：① 取消 star 要对账（v11 starred/unstared_at）② 重新收藏可逆
 *   ③ 收藏页只读「还在星标集合里」的 ④ 汇总话术带上「取消 N」
 *   node tests/d8-22-sync-check.mjs [--holdout] [--json]
 *
 * 铁律（本套件唯一目的）：
 *  1) 「这次没拉到」≠ 删除行：只把 starred 置 0，备注/标签/意图全部保留。
 *  2) 对账只发生在一次**完整**拉取之后（partial/error 绝不能把全库标成已取消）。
 *  3) 重新点回 star 必须能回来（starred=1、unstared_at 清空）。
 */
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { schemaSql } from './paths.mjs'
import { upsertStars, markUnstarred, reconcileAnon, summarizeRefresh, fetchAllStarred } from '../lib/star_fetch.mjs'

const holdout = process.argv.includes('--holdout')
const jsonOut = process.argv.includes('--json')
const store = []
function check(name, fn) {
  try { fn(); store.push({ name, ok: true }) } catch (e) { store.push({ name, ok: false, error: (e && e.message) || String(e) }) }
}
function eq(a, b, l) { if (a !== b) throw new Error((l || 'value') + ': 期望 ' + JSON.stringify(b) + '，实际 ' + JSON.stringify(a)) }
function ok(v, l) { if (!v) throw new Error(l || '断言失败') }

function mkDb() {
  const dir = mkdtempSync(join(tmpdir(), 'd8-sync-'))
  const p = join(dir, 'l.db')
  const db = new DatabaseSync(p)
  db.exec(schemaSql())
  return db
}

function item(id, name) {
  return {
    starred_at: '2026-12-01T00:00:00Z',
    repo: {
      id, full_name: name, description: name + ' desc', topics: ['x'],
      stargazers_count: 10, language: 'JavaScript', pushed_at: '2026-11-01T00:00:00Z',
      owner: { login: String(name).split('/')[0] },
    },
  }
}

// ---------- 1. v11 结构 ----------
{
  const db = mkDb()
  const cols = db.prepare('PRAGMA table_info(repo_facts)').all().map((r) => r.name)
  check('v11 有 starred 列', () => ok(cols.includes('starred'), 'columns=' + cols.join(',')))
  check('v11 有 unstared_at 列', () => ok(cols.includes('unstared_at'), 'columns=' + cols.join(',')))
  const v = db.prepare('SELECT version FROM schema_version').get()
  eq(Number(v.version), 13, 'schema_version')
  db.close()
}

// ---------- 2. 取消对账 ----------
{
  const db = mkDb()
  upsertStars(db, [item(1, 'a/keep'), item(2, 'b/gone'), item(3, 'c/keep')], '2026-12-20T00:00:00Z')
  // 维护者给 b/gone 写了备注和意图：取消 star 也不许丢
  db.prepare("UPDATE repo_facts SET user_note='当初为 X 收的', intent='做 Y 时用' WHERE repo_id=2").run()

  const un = markUnstarred(db, [1, 3], '2026-12-24T00:00:00Z')
  check('对账认得消失的那一个', () => { ok(un.ok === true, 'ok'); eq(un.unstarred, 1, 'unstarred'); eq(un.ids.join(','), '2', 'ids') })
  const row = db.prepare('SELECT repo_id, starred, unstared_at, user_note, intent FROM repo_facts WHERE repo_id=2').get()
  check('消失的那行保留、只打标', () => { eq(Number(row.starred), 0, 'starred'); eq(row.unstared_at, '2026-12-24T00:00:00Z', 'unstared_at') })
  check('取消不销毁人工字段', () => { eq(row.user_note, '当初为 X 收的', 'note'); eq(row.intent, '做 Y 时用', 'intent') })
  const still = db.prepare('SELECT SUM(CASE WHEN COALESCE(starred,1)=1 THEN 1 ELSE 0 END) n FROM repo_facts').get()
  eq(Number(still.n), 2, '仍在星标里的数量')

  // 幂等：再跑一次不该重复计
  const again = markUnstarred(db, [1, 3], '2026-12-25T00:00:00Z')
  eq(again.unstarred, 0, '重复对账不再增数')
  db.close()
}

// ---------- 3. 重新收藏可逆 ----------
{
  const db = mkDb()
  upsertStars(db, [item(1, 'a/one'), item(2, 'b/two')], '2026-12-20T00:00:00Z')
  markUnstarred(db, [1], '2026-12-24T00:00:00Z')
  eq(Number(db.prepare('SELECT starred FROM repo_facts WHERE repo_id=2').get().starred), 0, '先取消')
  upsertStars(db, [item(1, 'a/one'), item(2, 'b/two')], '2026-12-25T00:00:00Z')
  const back = db.prepare('SELECT starred, unstared_at FROM repo_facts WHERE repo_id=2').get()
  check('重新收藏把 starred 复位、清掉取消时间', () => { eq(Number(back.starred), 1, 'starred'); eq(back.unstared_at, null, 'unstared_at') })
  db.close()
}

// ---------- 4. 收藏页/计数只看还在的 ----------
{
  const db = mkDb()
  upsertStars(db, [item(1, 'a/one'), item(2, 'b/two'), item(3, 'c/three')], '2026-12-20T00:00:00Z')
  markUnstarred(db, [1, 3], '2026-12-24T00:00:00Z')
  const live = db.prepare('SELECT repo_id FROM repo_facts WHERE COALESCE(starred,1)=1 ORDER BY repo_id').all().map((r) => Number(r.repo_id))
  eq(live.join(','), '1,3', '列表只剩还在星标里的')
  db.close()
}

// ---------- 5. 汇总话术 ----------
{
  const noUn = summarizeRefresh({ inserted: 2, updated: 127, snapshots: 129, closed: 0, pages: 2 })
  check('没有取消时不挂「取消 0」', () => ok(!noUn.includes('取消'), noUn))
  const withUn = summarizeRefresh({ inserted: 0, updated: 128, snapshots: 128, closed: 1, pages: 2, unstarred: 1 })
  check('有取消时说出来', () => ok(withUn.includes('取消 1'), withUn))
}

// ---------- 6. 没有 starred 列的老库：明确报错，不改库 ----------
{
  const db = new DatabaseSync(join(mkdtempSync(join(tmpdir(), 'd8-sync-old-')), 'o.db'))
  db.exec(schemaSql())
  db.exec('ALTER TABLE repo_facts DROP COLUMN starred')
  db.exec('ALTER TABLE repo_facts DROP COLUMN unstared_at')
  db.exec("INSERT INTO repo_facts(repo_id,full_name,category) VALUES(9,'old/repo','学习')")
  const r = markUnstarred(db, [], '2026-12-24T00:00:00Z')
  check('老库明确拒绝并给下一步', () => {
    ok(r.ok === false, 'ok')
    ok(String(r.error || '').includes('v10'), 'error=' + r.error)
  })
  const n = db.prepare('SELECT COUNT(*) n FROM repo_facts').get()
  eq(Number(n.n), 1, '老库行数不变')
  db.close()
}

// ---------- 7. 免登录对账（D8-22-3）：只有「公开仓 + 不在公开列表」才判取消 ----------
{
  const mkFake = (table) => async (url) => {
    const name = String(url).replace(/^.*\/repos\//, '')
    if (!(name in table)) return { status: 404, ok: false, json: async () => ({}) }
    const v = table[name]
    if (typeof v === 'number') return { status: v, ok: false, json: async () => ({}) }
    return { status: 200, ok: true, json: async () => ({ full_name: name, private: v }) }
  }

  const db = mkDb()
  const keep = item(1, 'a/keep')
  const pubGone = item(2, 'a/public-gone')
  const privGone = item(3, 'a/private-gone')
  const renamed = item(4, 'a/renamed-away')
  upsertStars(db, [keep, pubGone, privGone, renamed], '2026-12-01T00:00:00Z')
  const fake = mkFake({ 'a/public-gone': false, 'a/private-gone': true, 'a/renamed-away': 500 })
  const r = await reconcileAnon(db, [1], { fetchImpl: fake, takenAt: '2026-12-24T00:00:00Z' })
  check('免登录：公开仓不在列表 → 判取消', () => ok(r.ok === true && r.unstarred === 1, JSON.stringify(r)))
  check('免登录：私有仓不判（看不见不代表取消）', () => ok(!r.ids.includes(3), JSON.stringify(r.ids)))
  check('免登录：查不到/报错的不判', () => ok(!r.ids.includes(4), JSON.stringify(r.ids)))
  check('免登录：被跳过的都写清为什么', () => {
    const names = r.skipped.map((s) => s.full_name)
    ok(names.includes('a/private-gone'), JSON.stringify(names))
    ok(names.includes('a/renamed-away'), JSON.stringify(names))
  })
  const row = db.prepare('SELECT starred, unstared_at FROM repo_facts WHERE repo_id=2').get()
  check('免登录：判取消只打标，行还在', () => eq(Number(row.starred), 0) && ok(row.unstared_at))
  const pv = db.prepare('SELECT starred FROM repo_facts WHERE repo_id=3').get()
  check('免登录：私有仓那行原样不动', () => eq(Number(pv.starred), 1))
  db.close()
}

// ---------- 8. 免登录额度用完：说的是「去登录」，不是「令牌权限不足」 ----------
{
  const fake403 = async () => ({ status: 403, ok: false, headers: { get: () => '0' }, json: async () => ({}) })
  const r = await fetchAllStarred({ user: 'x', fetchImpl: fake403 })
  check('匿名 403 指向登录（不是令牌权限）', () => {
    ok(r.ok === false, 'ok')
    ok(String(r.error).includes('免登录额度'), 'error=' + r.error)
    ok(!String(r.error).includes('令牌缺'), 'error 不该提令牌权限')
  })
}

const bad = store.filter((x) => !x.ok)
if (jsonOut) {
  console.log(JSON.stringify({ suite: 'd8-22-sync', holdout, total: store.length, failed: bad.length, store }, null, 2))
} else {
  for (const r of store) console.log((r.ok ? 'ok   ' : 'FAIL ') + r.name + (r.ok ? '' : ' — ' + r.error))
  console.log('\n' + (store.length - bad.length) + '/' + store.length + ' passed')
}
process.exit(bad.length ? 1 : 0)
