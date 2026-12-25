/**
 * D8-20-1 验收：面板内「刷新星标」——只读拉星标 + 落库 + 写快照 + 结案对齐
 *   node tests/d8-20-refresh-check.mjs [--holdout] [--json]
 *
 * 铁律（本套件唯一目的）：
 *  1) 只发 GET；绝不出现 DELETE/PUT/PATCH，绝不替维护者取消任何星标。
 *  2) 刷新只改「客观字段」（full_name/description/topics/stars/language/pushed_at/revision_hash），
 *     **绝不覆盖人工字段**（category / value_level / user_note / intent / 标签）。
 *  3) 结案只在「完整 fresh」后发生；partial/error 一律不结案。
 */
import { DatabaseSync } from 'node:sqlite'
import { readFileSync, mkdtempSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { schemaSql } from './paths.mjs'
import {
  buildStarredUrl, revHash, mapStarRow, fetchAllStarred, upsertStars,
  closeResolvedSuggestions, summarizeRefresh, AUTO_CLOSE_TAG, hasWriteVerb,
} from '../lib/star_fetch.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const holdout = process.argv.includes('--holdout')
const jsonOut = process.argv.includes('--json')
const store = []
function check(name, fn) {
  try { fn(); store.push({ name, ok: true }) } catch (e) { store.push({ name, ok: false, error: (e && e.message) || String(e) }) }
}
async function checkAsync(name, fn) {
  try { await fn(); store.push({ name, ok: true }) } catch (e) { store.push({ name, ok: false, error: (e && e.message) || String(e) }) }
}
function eq(a, b, l) { if (a !== b) throw new Error((l || 'value') + ': 期望 ' + JSON.stringify(b) + '，实际 ' + JSON.stringify(a)) }
function ok(v, l) { if (!v) throw new Error(l || '断言失败') }
function has(s, frag, l) { if (!String(s == null ? '' : s).includes(frag)) throw new Error((l || 'text') + ': 缺 ' + JSON.stringify(frag) + '，实际 ' + JSON.stringify(s)) }

function mkDb() {
  const dir = mkdtempSync(join(tmpdir(), 'd8-refresh-'))
  const p = join(dir, 'l.db')
  const db = new DatabaseSync(p)
  db.exec(schemaSql())
  return { db, path: p }
}

/** GitHub /users/{user}/starred 的单条（带 star+json 时外面裹一层 starred_at） */
function item(id, name, extra) {
  const repo = Object.assign({
    id, full_name: name, description: 'd', topics: ['t'], stargazers_count: 10,
    forks_count: 2, language: 'Python', pushed_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-02T00:00:00Z', archived: false,
    license: { spdx_id: 'MIT' }, homepage: '',
  }, extra || {})
  return { starred_at: '2026-11-01T00:00:00Z', repo }
}

function fakeFetch(pages, log, opts) {
  const o = opts || {}
  return async (url, init) => {
    if (log) log.push({ url, method: (init && init.method) || 'GET', headers: (init && init.headers) || {} })
    const m = /[?&]page=(\d+)/.exec(url)
    const page = m ? Number(m[1]) : 1
    const spec = pages[page]
    if (!spec) return { status: 200, ok: true, headers: new Map(), json: async () => [] }
    if (spec.throws) throw new Error(spec.throws)
    const hdrs = new Map(Object.entries(Object.assign({ 'x-ratelimit-remaining': '4999' }, spec.headers || {})))
    return { status: spec.status || 200, ok: (spec.status || 200) >= 200 && (spec.status || 200) < 300, headers: hdrs, json: async () => spec.body }
  }
}

const TOKEN = 'github_pat_11AAA_' + 'y'.repeat(40)

async function main() {
  // —— A. 地址与哈希（纯函数）
  check('地址含用户、per_page、page', () => {
    const u = buildStarredUrl('An0319', 2, 100)
    has(u, 'https://api.github.com/users/An0319/starred')
    has(u, 'per_page=100')
    has(u, 'page=2')
  })
  check('用户名做 URL 转义（防注入）', () => {
    ok(!buildStarredUrl('a b/..', 1).includes(' '), '空格未转义')
  })
  check('revHash 与字段顺序无关', () => {
    const a = { id: 1, full_name: 'x/y', description: 'd' }
    const b = { description: 'd', full_name: 'x/y', id: 1 }
    eq(revHash(a), revHash(b))
  })
  check('revHash 对内容敏感', () => {
    ok(revHash({ id: 1, full_name: 'x/y' }) !== revHash({ id: 1, full_name: 'x/z' }), '哈希未变化')
  })

  // —— B. 行映射（只挑客观字段）
  check('mapStarRow 取出 starred_at 与客观字段', () => {
    const r = mapStarRow(item(7, 'a/b'))
    eq(r.row.repo_id, 7)
    eq(r.row.full_name, 'a/b')
    eq(r.row.stargazed_at, '2026-11-01T00:00:00Z')
    eq(r.row.stargazers_count, 10)
    eq(r.row.language, 'Python')
    ok(r.row.revision_hash && r.row.revision_hash.length >= 16, '缺 revision_hash')
  })
  check('mapStarRow 把 topics 存成 JSON 文本', () => {
    const r = mapStarRow(item(8, 'c/d', { topics: ['x', 'y'] }))
    eq(r.row.topics, '["x","y"]')
  })
  check('mapStarRow 容忍缺字段（不抛）', () => {
    const r = mapStarRow({ starred_at: null, repo: { id: 9, full_name: 'e/f' } })
    eq(r.row.repo_id, 9)
    eq(r.row.stargazers_count, null)
  })
  check('快照行与主行分离（快照只存可变量）', () => {
    const r = mapStarRow(item(7, 'a/b'))
    ok(r.snap && r.snap.stars === 10 && r.snap.forks === 2, '快照字段不对')
  })

  // —— C. 分页拉取
  await checkAsync('两页合并、按 repo_id 去重', async () => {
    const log = []
    const f = fakeFetch({
      1: { body: [item(1, 'a/one'), item(2, 'a/two')] },
      2: { body: [item(2, 'a/two'), item(3, 'a/three')] },
      3: { body: [] },
    }, log)
    const r = await fetchAllStarred({ user: 'u', token: TOKEN, fetchImpl: f })
    ok(r.ok, r.error)
    eq(r.items.length, 3, '去重后条数')
    eq(r.pages, 3, '页数')
  })
  await checkAsync('请求一律 GET，且只带只读头', async () => {
    const log = []
    await fetchAllStarred({ user: 'u', token: TOKEN, fetchImpl: fakeFetch({ 1: { body: [item(1, 'a/b')] }, 2: { body: [] } }, log) })
    ok(log.length >= 1)
    for (const l of log) {
      eq(l.method, 'GET')
      ok(!hasWriteVerb(l.url, l.method), '出现写动词：' + l.url + ' ' + l.method)
      has(String(l.headers.authorization || ''), 'Bearer ')
      has(String(l.headers.accept || ''), 'star+json')
    }
  })
  await checkAsync('401 给可读中文，不假装成功', async () => {
    const r = await fetchAllStarred({ user: 'u', token: 'bad', fetchImpl: fakeFetch({ 1: { status: 401, body: { message: 'Bad credentials' } } }) })
    ok(!r.ok)
    has(r.error, '令牌')
  })
  await checkAsync('限流剩 0 时停下并说明（不硬撞）', async () => {
    const r = await fetchAllStarred({
      user: 'u', token: TOKEN,
      fetchImpl: fakeFetch({ 1: { body: [item(1, 'a/b')], headers: { 'x-ratelimit-remaining': '0' } } }),
    })
    ok(!r.ok, '限流为 0 仍报成功')
    has(r.error, '额度')
  })
  await checkAsync('网络异常如实报错', async () => {
    const r = await fetchAllStarred({ user: 'u', token: TOKEN, fetchImpl: fakeFetch({ 1: { throws: 'ECONNRESET' } }) })
    ok(!r.ok)
    has(r.error, '网络')
  })
  await checkAsync('翻页上限保护（不是死循环）', async () => {
    const pages = {}
    for (let i = 1; i <= 40; i += 1) pages[i] = { body: [item(i, 'a/r' + i)] }
    const r = await fetchAllStarred({ user: 'u', token: TOKEN, fetchImpl: fakeFetch(pages), maxPages: 5 })
    ok(r.pages <= 5, '页数越界：' + r.pages)
  })

  // —— D. 落库：绝不覆盖人工字段
  await checkAsync('新仓插入主行 + 复核行(pending) + 快照', async () => {
    const { db } = mkDb()
    const r = upsertStars(db, [item(11, 'n/one', { stargazers_count: 5 })], '2026-12-24T00:00:00Z')
    ok(r.ok, r.error)
    eq(r.inserted, 1)
    const f = db.prepare('SELECT * FROM repo_facts WHERE repo_id=11').get()
    eq(f.full_name, 'n/one')
    eq(f.stargazers_count, 5)
    const rv = db.prepare('SELECT review_status FROM repo_reviews WHERE repo_id=11').get()
    eq(rv.review_status, 'pending')
    eq(db.prepare('SELECT COUNT(*) AS n FROM star_snapshots WHERE repo_id=11').get().n, 1)
    db.close()
  })
  await checkAsync('老仓只更新客观字段，人工字段原样保留', async () => {
    const { db } = mkDb()
    upsertStars(db, [item(12, 'o/two')], '2026-12-20T00:00:00Z')
    db.exec("UPDATE repo_facts SET category='我的分类', value_level='A', user_note='我的备注' WHERE repo_id=12")
    db.exec("INSERT INTO repo_tags(repo_id,tag,source) VALUES(12,'我的标签','user')")
    const r = upsertStars(db, [item(12, 'o/two', { stargazers_count: 99 })], '2026-12-24T00:00:00Z')
    eq(r.updated, 1)
    const f = db.prepare('SELECT category,value_level,user_note,stargazers_count FROM repo_facts WHERE repo_id=12').get()
    eq(f.category, '我的分类', '分类被覆盖')
    eq(f.value_level, 'A', '价值被覆盖')
    eq(f.user_note, '我的备注', '备注被覆盖')
    eq(f.stargazers_count, 99, '客观字段没更新')
    eq(db.prepare("SELECT COUNT(*) AS n FROM repo_tags WHERE repo_id=12").get().n, 1, '标签被删')
    db.close()
  })
  await checkAsync('两次刷新产生两层快照（趋势才有料）', async () => {
    const { db } = mkDb()
    upsertStars(db, [item(13, 'p/three', { stargazers_count: 100 })], '2026-12-22T00:00:00Z')
    upsertStars(db, [item(13, 'p/three', { stargazers_count: 112 })], '2026-12-24T00:00:00Z')
    const rows = db.prepare('SELECT stars FROM star_snapshots WHERE repo_id=13 ORDER BY taken_at').all()
    eq(rows.length, 2, '快照层数')
    eq(rows[0].stars, 100)
    eq(rows[1].stars, 112)
    db.close()
  })
  await checkAsync('同一时刻重复写快照不炸（INSERT OR IGNORE）', async () => {
    const { db } = mkDb()
    upsertStars(db, [item(14, 'q/four')], '2026-12-24T00:00:00Z')
    upsertStars(db, [item(14, 'q/four')], '2026-12-24T00:00:00Z')
    eq(db.prepare('SELECT COUNT(*) AS n FROM star_snapshots WHERE repo_id=14').get().n, 1)
    db.close()
  })

  // —— E. 结案对齐（D8-19-3 的 JS 侧同语义）
  await checkAsync('不在星标的 open 建议 → resolved + 附注 auto', async () => {
    const { db } = mkDb()
    upsertStars(db, [item(21, 's/keep'), item(22, 's/gone')], '2026-12-20T00:00:00Z')
    db.exec("INSERT INTO unstar_suggestions(repo_id,full_name,reason,status,note) VALUES(22,'s/gone','不再用','agreed','原备注')")
    const closed = closeResolvedSuggestions(db, [21], '2026-12-24T00:00:00Z')
    eq(closed, 1)
    const s = db.prepare('SELECT status,note FROM unstar_suggestions WHERE repo_id=22').get()
    eq(s.status, 'resolved')
    has(s.note, AUTO_CLOSE_TAG, '缺 auto 附注')
    has(s.note, '原备注', '原备注被丢掉')
    db.close()
  })
  await checkAsync('仍在星标的建议原样不动', async () => {
    const { db } = mkDb()
    upsertStars(db, [item(23, 't/stay')], '2026-12-20T00:00:00Z')
    db.exec("INSERT INTO unstar_suggestions(repo_id,full_name,reason,status) VALUES(23,'t/stay','x','proposed')")
    eq(closeResolvedSuggestions(db, [23], '2026-12-24T00:00:00Z'), 0)
    eq(db.prepare('SELECT status FROM unstar_suggestions WHERE repo_id=23').get().status, 'proposed')
    db.close()
  })
  await checkAsync('结案幂等（第二次不重复计数）', async () => {
    const { db } = mkDb()
    upsertStars(db, [item(24, 'u/gone')], '2026-12-20T00:00:00Z')
    db.exec("INSERT INTO unstar_suggestions(repo_id,full_name,reason,status) VALUES(24,'u/gone','x','postponed')")
    eq(closeResolvedSuggestions(db, [], '2026-12-24T00:00:00Z'), 1)
    eq(closeResolvedSuggestions(db, [], '2026-12-24T00:00:01Z'), 0)
    db.close()
  })
  {
    const pyPath = join(HERE, '..', '..', 'D8 星策', 'refresh_stars.py')
    if (existsSync(pyPath)) {
      await checkAsync('auto 附注与 Python 侧字符串一致（防两套实现分叉）', async () => {
        const py = readFileSync(pyPath, 'utf8')
        has(py, AUTO_CLOSE_TAG, 'Python 与 JS 的 auto 附注不一致')
      })
    } else {
      console.log('SKIP auto 附注与 Python 侧字符串一致（工作区脚本 refresh_stars.py 不在本仓）')
    }
  }

  // —— F. 汇总口径
  check('summarizeRefresh 给出人话（新增/更新/快照/结案）', () => {
    const s = summarizeRefresh({ inserted: 2, updated: 3, snapshots: 5, closed: 1, pages: 2 })
    has(s, '新增 2')
    has(s, '更新 3')
    has(s, '快照 5')
    has(s, '结案 1')
  })

  // —— G. holdout（不同形状：只有一页、0 星、缺 starred_at）
  if (holdout) {
    await checkAsync('HO：单页 0 星也能正常收工', async () => {
      const r = await fetchAllStarred({ user: 'u', token: TOKEN, fetchImpl: fakeFetch({ 1: { body: [] } }) })
      ok(r.ok, r.error)
      eq(r.items.length, 0)
    })
    await checkAsync('HO：缺 starred_at 的条目照样入库', async () => {
      const { db } = mkDb()
      const it = item(31, 'h/nostar')
      delete it.starred_at
      const r = upsertStars(db, [it], '2026-12-24T00:00:00Z')
      ok(r.ok, r.error)
      eq(r.inserted, 1)
      db.close()
    })
  }

  const failed = store.filter((x) => !x.ok)
  const passed = store.length - failed.length
  if (jsonOut) console.log(JSON.stringify({ total: store.length, passed, failed: failed.length, store }, null, 2))
  else {
    for (const x of store) console.log((x.ok ? '  ok   ' : '  FAIL ') + x.name + (x.ok ? '' : ' → ' + x.error))
    console.log('\n== D8-20-1 刷新星标 · ' + (holdout ? 'HOLDOUT ' : 'DEV ') + passed + '/' + store.length + ' 通过 ==')
    if (failed.length) console.log('失败项：\n' + failed.map((f) => ' - ' + f.name + ' → ' + f.error).join('\n'))
  }
  process.exit(failed.length ? 1 : 0)
}

main()
