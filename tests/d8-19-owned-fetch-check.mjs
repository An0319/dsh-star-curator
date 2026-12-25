/**
 * D8-19-8 / D8-19-9 验收：私有仓只读抓取 + 额度与失败面
 *   node tests/d8-19-owned-fetch-check.mjs [--json]
 */
import { DatabaseSync } from 'node:sqlite'
import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { mkdtempSync } from 'node:fs'
import { schemaSql } from './paths.mjs'
import {
  buildUrl, mapRepoRow, isUsableRow, upsertOwned, fetchAllOwned,
  describeStatus, summarizeOwned, OWNED_COLUMNS,
} from '../lib/owned_fetch.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const jsonOut = process.argv.includes('--json')
const store = []
let n = 0
function check(name, fn) {
  n += 1
  try { fn(); store.push({ name, ok: true }) } catch (e) { store.push({ name, ok: false, error: (e && e.message) || String(e) }) }
}
async function checkAsync(name, fn) {
  n += 1
  try { await fn(); store.push({ name, ok: true }) } catch (e) { store.push({ name, ok: false, error: (e && e.message) || String(e) }) }
}
function eq(a, b, l) { if (a !== b) throw new Error((l || 'value') + ': 期望 ' + JSON.stringify(b) + '，实际 ' + JSON.stringify(a)) }
function ok(v, l) { if (!v) throw new Error(l || '断言失败') }
function has(s, frag, l) { if (!String(s || '').includes(frag)) throw new Error((l || 'text') + ': 缺 ' + JSON.stringify(frag) + '，实际 ' + JSON.stringify(s)) }

const T = 'github_pat_11AAA_' + 'z'.repeat(40)

function repo(id, name, extra) {
  return Object.assign({
    id, full_name: name, private: false, description: 'd', topics: ['a'],
    stargazers_count: 1, language: 'JS', pushed_at: '2026-12-01T00:00:00Z',
    archived: false, forks_count: 2, open_issues_count: 3,
    license: { spdx_id: 'MIT' }, homepage: '',
  }, extra || {})
}

function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), 'd8-owned-'))
  const p = join(dir, 'star_ledger.db')
  const db = new DatabaseSync(p)
  db.exec(schemaSql())
  return { db, path: p }
}

/** 假 fetch：pages 是 {page: {status, body, headers}} */
function fakeFetch(pages, log) {
  return async (url, init) => {
    if (log) log.push({ url, init })
    const m = /[?&]page=(\d+)/.exec(url)
    const page = m ? Number(m[1]) : 1
    const spec = pages[page] || { status: 200, body: [] }
    return {
      status: spec.status,
      headers: spec.headers || { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4990', 'x-ratelimit-reset': '1790000000' },
      async json() {
        if (spec.throwJson) throw new Error('bad json')
        return spec.body === undefined ? { message: 'err' } : spec.body
      },
    }
  }
}

async function main() {
  // —— 列与 URL
  check('URL 带 visibility=all & affiliation=owner & per_page', () => {
    const u = buildUrl(3)
    has(u, 'visibility=all'); has(u, 'affiliation=owner'); has(u, 'per_page=100'); has(u, 'page=3')
    has(u, '/user/repos')
  })
  check('列清单里没有令牌类字段', () => ok(!OWNED_COLUMNS.some((c) => /token|secret|auth/i.test(c))))
  check('列清单与 schema 的 owned_facts 字段一致（不含 created_at 等默认列）', () => {
    for (const c of ['repo_id', 'full_name', 'visibility', 'license_spdx', 'pushed_at', 'archived']) ok(OWNED_COLUMNS.includes(c), c)
  })

  // —— 映射
  check('mapRepoRow 完整映射', () => {
    const r = mapRepoRow(repo(1, 'a/b', { private: true }), '2026-12-24T00:00:00Z')
    eq(r.repo_id, 1); eq(r.full_name, 'a/b'); eq(r.visibility, 'private')
    eq(r.topics, JSON.stringify(['a'])); eq(r.archived, 0); eq(r.license_spdx, 'MIT')
    eq(r.fetched_at, '2026-12-24T00:00:00Z'); eq(r.source, 'api:user/repos')
    eq(r.homepage, null)
  })
  check('mapRepoRow 容错：NOASSERTION → null', () => eq(mapRepoRow(repo(2, 'a/c', { license: { spdx_id: 'NOASSERTION' } })).license_spdx, null))
  check('mapRepoRow 容错：无 license → null', () => eq(mapRepoRow(repo(3, 'a/d', { license: null })).license_spdx, null))
  check('mapRepoRow 容错：无 topics → null', () => eq(mapRepoRow(repo(4, 'a/e', { topics: undefined })).topics, null))
  check('mapRepoRow 容错：archived true → 1', () => eq(mapRepoRow(repo(5, 'a/f', { archived: true })).archived, 1))
  check('isUsableRow 拒无 id', () => ok(!isUsableRow({ repo_id: NaN, full_name: 'a/b' })))
  check('isUsableRow 拒无斜杠名', () => ok(!isUsableRow({ repo_id: 1, full_name: 'nope' })))

  // —— 分页成功路径
  await checkAsync('两页拉全：100 + 3 = 103，方法只 GET，令牌只在头里', async () => {
    const p1 = Array.from({ length: 100 }, (_, i) => repo(1000 + i, 'u/r' + i))
    const p2 = [repo(2001, 'u/p1', { private: true }), repo(2002, 'u/p2', { private: true }), repo(2003, 'u/p3')]
    const log = []
    const out = await fetchAllOwned({ fetchImpl: fakeFetch({ 1: { status: 200, body: p1 }, 2: { status: 200, body: p2 } }, log), token: T })
    eq(out.ok, true, 'ok'); eq(out.rows.length, 103, 'rows'); eq(out.pages, 2, 'pages')
    eq(log.length, 2, '请求数')
    for (const l of log) {
      eq(l.init.method, 'GET', 'method')
      has(l.init.headers.authorization, 'Bearer ', 'auth 头')
      ok(!l.url.includes(T), '令牌出现在 URL 里')
    }
    eq(out.rate.remaining, 4990, 'rate')
    ok(!JSON.stringify(out.rows).includes(T), '令牌进了行数据')
  })

  // —— 失败面（每页都失败）
  const cases = [
    ['401 → 令牌失效或过期', { status: 401, body: { message: 'Bad credentials' } }, '过期'],
    ['403 且额度 0 → 说清多久后重试', { status: 403, body: { message: 'rate limited' }, headers: { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1790000000', 'retry-after': '60' } }, '60 秒'],
    ['403 非限流 → 指向 PAT 勾选范围', { status: 403, body: { message: 'Forbidden' }, headers: { 'x-ratelimit-remaining': '100' } }, 'Repository access'],
    ['404 → fine-grained 看不到未勾选的仓', { status: 404, body: { message: 'Not Found' } }, 'fine-grained'],
    ['500 → 不是你的配置问题', { status: 500, body: { message: 'boom' } }, '服务端'],
  ]
  for (const [name, spec, frag] of cases) {
    await checkAsync('失败面：' + name, async () => {
      const out = await fetchAllOwned({ fetchImpl: fakeFetch({ 1: spec }), token: T })
      eq(out.ok, false, 'ok'); eq(out.rows.length, 0, '失败时 rows 必须为空（绝不半截写库）')
      has(out.error, frag)
    })
  }
  await checkAsync('网络异常 → 失败且不返回行', async () => {
    const out = await fetchAllOwned({ fetchImpl: async () => { throw new Error('ECONNRESET') }, token: T })
    eq(out.ok, false); eq(out.rows.length, 0); has(out.error, '网络失败')
  })
  await checkAsync('未登录 → 明确阻断', async () => {
    const out = await fetchAllOwned({ fetchImpl: fakeFetch({ 1: { status: 200, body: [] } }), token: '' })
    eq(out.ok, false); has(out.error, '未登录')
  })
  await checkAsync('响应不是数组 → 失败', async () => {
    const out = await fetchAllOwned({ fetchImpl: fakeFetch({ 1: { status: 200, body: { oops: 1 } } }), token: T })
    eq(out.ok, false); has(out.error, '不是数组')
  })
  await checkAsync('页数超上限 → 停下人工看', async () => {
    const full = Array.from({ length: 100 }, (_, i) => repo(5000 + i, 'u/x' + i))
    const pages = {}
    for (let p = 1; p <= 3; p += 1) pages[p] = { status: 200, body: full.map((r, i) => ({ ...r, id: r.id * 10 + p * 1000 + i })) }
    const out = await fetchAllOwned({ fetchImpl: fakeFetch(pages), token: T, perPage: 100, maxPages: 3 })
    eq(out.ok, false); has(out.error, '上限')
  })
  check('describeStatus 直测：429 带 retry-after', () => has(describeStatus(429, { retryAfter: 30 }), '30 秒'))
  check('describeStatus 直测：403 额度 0 说重置时间', () => has(describeStatus(403, { remaining: 0, reset: 1790000000 }), 'T'))

  // —— 写库
  check('upsertOwned 空数组不做事', () => {
    const r = upsertOwned(null, [])
    eq(r.ok, true); eq(r.total, 0); eq(r.inserted, 0)
  })
  check('upsertOwned 过滤无用行', () => {
    const { db } = tempDb()
    const r = upsertOwned(db, [{ repo_id: NaN, full_name: 'x' }, { repo_id: 9, full_name: 'no-slash' }])
    eq(r.total, 0)
    eq(db.prepare('SELECT COUNT(*) AS c FROM owned_facts').get().c, 0)
    db.close()
  })
  check('upsertOwned 首次插入 + 二次更新 + 私有标记与协议落库', () => {
    const { db } = tempDb()
    const rows = [
      mapRepoRow(repo(11, 'u/a', { private: true }), '2026-12-24T01:00:00Z'),
      mapRepoRow(repo(12, 'u/b'), '2026-12-24T01:00:00Z'),
    ]
    const r1 = upsertOwned(db, rows)
    eq(r1.ok, true); eq(r1.inserted, 2); eq(r1.updated, 0)
    const row = db.prepare('SELECT visibility,license_spdx,source FROM owned_facts WHERE full_name=?').get('u/a')
    eq(row.visibility, 'private'); eq(row.license_spdx, 'MIT'); eq(row.source, 'api:user/repos')
    const r2 = upsertOwned(db, rows.map((x) => ({ ...x, stargazers_count: 99 })))
    eq(r2.inserted, 0); eq(r2.updated, 2)
    eq(db.prepare('SELECT COUNT(*) AS c FROM owned_facts').get().c, 2)
    eq(db.prepare('SELECT stargazers_count AS s FROM owned_facts WHERE repo_id=11').get().s, 99)
    db.close()
  })
  check('upsertOwned 写失败 → 回滚且 ok:false', () => {
    const { db } = tempDb()
    db.close() // 关掉的库 → 任何 exec 都抛
    const r = upsertOwned(db, [mapRepoRow(repo(21, 'u/z'))])
    eq(r.ok, false); ok(!!r.error)
  })

  // —— 摘要
  check('summarizeOwned 统计私有/公开与最近推送', () => {
    const s = summarizeOwned([
      { visibility: 'private', full_name: 'u/b', pushed_at: '2026-12-02T00:00:00Z' },
      { visibility: 'public', full_name: 'u/a', pushed_at: '2026-12-09T00:00:00Z' },
    ])
    eq(s.total, 2); eq(s.privateCount, 1); eq(s.publicCount, 1)
    eq(s.latestPushAt, '2026-12-09T00:00:00Z'); eq(s.privateNames.join(','), 'u/b')
  })

  // —— 源码守卫
  {
    const lib = readFileSync(join(ROOT, 'lib', 'owned_fetch.mjs'), 'utf8')
    const cliPath = join(ROOT, 'tools', 'owned-fetch.mjs')
    const cli = existsSync(cliPath) ? readFileSync(cliPath, 'utf8') : null
    check('lib 没有写型 HTTP 方法', () => {
      ok(!/method:\s*['"](POST|PATCH|PUT|DELETE)['"]/i.test(lib))
      ok(!/['"](POST|PATCH|PUT|DELETE)['"]\s*[,)]/.test(lib))
    })
    check('lib 不碰文件系统与凭据文件', () => ok(!/node:fs|hosts\.yml|\.config\/gh/.test(lib)))
    if (cli) {
      check('CLI 只从环境变量取令牌', () => {
        has(cli, 'GH_TOKEN'); has(cli, 'GITHUB_TOKEN')
        ok(!/hosts\.yml|\.config\/gh/.test(cli), 'CLI 读了 gh 凭据文件')
      })
      check('CLI 要求 --yes', () => has(cli, '--yes'))
      check('CLI 失败即退出、不写库', () => has(cli, '未写库'))
    } else {
      console.log('SKIP CLI 三项源码守卫（tools/owned-fetch.mjs 不在本仓）')
    }
  }

  const failed = store.filter((x) => !x.ok)
  const passed = store.length - failed.length
  if (jsonOut) console.log(JSON.stringify({ total: store.length, passed, failed: failed.length, store }, null, 2))
  else {
    for (const x of store) console.log((x.ok ? '  ok   ' : '  FAIL ') + x.name + (x.ok ? '' : ' → ' + x.error))
    console.log('\n== D8-19-8/9 私有仓抓取与失败面 · ' + passed + '/' + store.length + ' 通过 ==')
    if (failed.length) console.log('失败项：\n' + failed.map((f) => ' - ' + f.name + ' → ' + f.error).join('\n'))
  }
  process.exit(failed.length ? 1 : 0)
}

main()
