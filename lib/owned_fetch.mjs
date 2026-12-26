/**
 * D8-19-8：私有仓抓取（只读）
 *
 * 清单原文：`GET /user/repos?visibility=all&affiliation=owner` 只读拉取，填 owned_facts.visibility。
 *
 * 纪律：
 *   ① 只 GET，本模块没有任何写型 HTTP 方法（测试守卫会查）；
 *   ② 令牌只在 Authorization 头里出现，**不进任何数据库列、不进返回值**；
 *   ③ "绝不半截写库"：先把所有页拉完，全部成功才允许调用方写；任一页失败 → ok:false 且 rows 为空数组。
 */

export const OWNED_ENDPOINT = 'https://api.github.com/user/repos'
export const PAGE_SIZE = 100
export const MAX_PAGES = 30 // 30×100=3000 个自有仓，超过就是异常，停下来让人看

export const OWNED_COLUMNS = [
  'repo_id', 'full_name', 'visibility', 'description', 'topics',
  'stargazers_count', 'language', 'pushed_at', 'archived',
  'forks_count', 'open_issues_count', 'license_spdx', 'homepage',
  'fetched_at', 'source',
]

export function buildUrl(page, perPage = PAGE_SIZE) {
  const p = Math.max(1, Math.floor(Number(page) || 1))
  const n = Math.min(100, Math.max(1, Math.floor(Number(perPage) || PAGE_SIZE)))
  return OWNED_ENDPOINT
    + '?visibility=all&affiliation=owner&sort=pushed&direction=desc'
    + '&per_page=' + n + '&page=' + p
}

function isoNow() {
  return new Date().toISOString()
}

/** GitHub repo 对象 → owned_facts 一行（缺字段一律 null，不编造） */
export function mapRepoRow(api, fetchedAt) {
  const a = api || {}
  const spdx = a.license && a.license.spdx_id && a.license.spdx_id !== 'NOASSERTION'
    ? a.license.spdx_id
    : null
  return {
    repo_id: Number(a.id),
    full_name: String(a.full_name || ''),
    visibility: a.private ? 'private' : 'public',
    description: a.description == null ? null : String(a.description),
    topics: Array.isArray(a.topics) ? JSON.stringify(a.topics) : null,
    stargazers_count: Number.isFinite(a.stargazers_count) ? a.stargazers_count : null,
    language: a.language == null ? null : String(a.language),
    pushed_at: a.pushed_at == null ? null : String(a.pushed_at),
    repo_created_at: a.created_at == null ? null : String(a.created_at),
    archived: a.archived ? 1 : 0,
    forks_count: Number.isFinite(a.forks_count) ? a.forks_count : null,
    open_issues_count: Number.isFinite(a.open_issues_count) ? a.open_issues_count : null,
    license_spdx: spdx,
    homepage: a.homepage ? String(a.homepage) : null,
    fetched_at: fetchedAt || isoNow(),
    source: 'api:user/repos',
  }
}

/** 行是否像一条真记录（repo_id 为正整数、full_name 含 /） */
export function isUsableRow(r) {
  return !!r && Number.isInteger(r.repo_id) && r.repo_id > 0
    && typeof r.full_name === 'string' && r.full_name.includes('/')
}

function tableCols(db, table) {
  try { return new Set(db.prepare('PRAGMA table_info(' + table + ')').all().map((r) => String(r.name))) } catch { return new Set() }
}

function upsertOwnedSql(cols) {
  return 'INSERT INTO owned_facts (' + cols.join(',') + ') VALUES ('
    + cols.map(() => '?').join(',') + ')'
    + ' ON CONFLICT(repo_id) DO UPDATE SET '
    + cols.filter((c) => c !== 'repo_id').map((c) => c + '=excluded.' + c).join(', ')
    + ", updated_at=datetime('now')"
}

/** v12 新列（repo_created_at）只在库里有这列时才写；旧库照旧写老列 */
function ownedColsFor(db) {
  const have = tableCols(db, 'owned_facts')
  if (have.size === 0) return OWNED_COLUMNS.slice()
  const cols = OWNED_COLUMNS.filter((c) => have.has(c))
  if (have.has('repo_created_at')) cols.push('repo_created_at')
  return cols
}

/**
 * 一次事务写进 owned_facts。空数组＝什么都不做（不当成成功也不当失败）。
 * @returns {{ok:boolean, inserted:number, updated:number, total:number, error?:string}}
 */
export function upsertOwned(db, rows) {
  const list = (rows || []).filter(isUsableRow)
  if (!list.length) return { ok: true, inserted: 0, updated: 0, total: 0 }
  let inserted = 0
  let updated = 0
  try {
    db.exec('BEGIN IMMEDIATE')
    const exists = db.prepare('SELECT 1 AS x FROM owned_facts WHERE repo_id=?')
    const cols = ownedColsFor(db)
    const stmt = db.prepare(upsertOwnedSql(cols))
    for (const r of list) {
      if (exists.get(r.repo_id)) updated += 1
      else inserted += 1
      stmt.run(...cols.map((c) => (r[c] === undefined ? null : r[c])))
    }
    db.exec('COMMIT')
    return { ok: true, inserted, updated, total: list.length }
  } catch (e) {
    try { db.exec('ROLLBACK') } catch { /* ignore */ }
    return { ok: false, inserted: 0, updated: 0, total: 0, error: String((e && e.message) || e) }
  }
}

/**
 * v0.4.21 热度感知：自有仓快照（只有 ownedGrowth=1 时调用方才会调）。
 * 表不存在（旧库未迁移）→ 返回 { ok:false, error } 不抛，不阻塞抓取。
 * 同一 taken_at 已存在则忽略（幂等）。
 */
export function recordOwnedSnapshots(db, rows, takenAt) {
  const at = takenAt || isoNow()
  const list = (rows || []).filter(isUsableRow)
  if (!list.length) return { ok: true, written: 0 }
  try {
    const have = tableCols(db, 'owned_snapshots')
    if (!have.has('repo_id')) return { ok: false, written: 0, error: 'owned_snapshots table missing' }
    const stmt = db.prepare('INSERT OR IGNORE INTO owned_snapshots (repo_id,taken_at,stars,forks,pushed_at) VALUES (?,?,?,?,?)')
    let written = 0
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const r of list) {
        const res = stmt.run(r.repo_id, at, r.stargazers_count == null ? null : r.stargazers_count,
          r.forks_count == null ? null : r.forks_count, r.pushed_at == null ? null : r.pushed_at)
        if (res && res.changes) written += Number(res.changes)
      }
      db.exec('COMMIT')
    } catch (e) {
      try { db.exec('ROLLBACK') } catch (_) {}
      throw e
    }
    return { ok: true, written: written }
  } catch (e) {
    return { ok: false, written: 0, error: String((e && e.message) || e) }
  }
}

function readRate(headers) {
  const g = (k) => {
    if (!headers) return null
    if (typeof headers.get === 'function') return headers.get(k)
    const hit = Object.keys(headers).find((x) => x.toLowerCase() === k.toLowerCase())
    return hit ? headers[hit] : null
  }
  const num = (k) => { const v = g(k); const n = Number(v); return Number.isFinite(n) ? n : null }
  return {
    limit: num('x-ratelimit-limit'),
    remaining: num('x-ratelimit-remaining'),
    reset: num('x-ratelimit-reset'),
    retryAfter: num('retry-after'),
  }
}

/**
 * 拉全量自有仓。**全成功才给 rows**；任何一页失败 → { ok:false, rows:[], error }。
 * @param {{fetchImpl:Function, token:string, perPage?:number, maxPages?:number, apiBase?:string}} opt
 */
export async function fetchAllOwned(opt) {
  const o = opt || {}
  if (typeof o.fetchImpl !== 'function') return { ok: false, rows: [], pages: 0, error: '没有可用的 fetch' }
  if (!o.token) return { ok: false, rows: [], pages: 0, error: '未登录：没有可用令牌（先做 D8-19-7）' }
  const perPage = o.perPage || PAGE_SIZE
  const maxPages = o.maxPages || MAX_PAGES
  const fetchedAt = isoNow()
  const rows = []
  const seen = new Set()
  let pages = 0
  let rate = null
  for (let page = 1; page <= maxPages; page += 1) {
    const url = o.apiBase ? o.apiBase + '/user/repos?visibility=all&affiliation=owner&per_page=' + perPage + '&page=' + page : buildUrl(page, perPage)
    let res
    try {
      res = await o.fetchImpl(url, {
        method: 'GET',
        headers: {
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          authorization: 'Bearer ' + o.token,
          'user-agent': 'd8-star-panel',
        },
      })
    } catch (e) {
      return { ok: false, rows: [], pages, rate, error: '网络失败：' + String((e && e.message) || e) }
    }
    const hdrs = res && res.headers
    const r = readRate(hdrs)
    if (r.limit != null) rate = r
    const status = res && typeof res.status === 'number' ? res.status : 0
    if (status !== 200) {
      let detail = ''
      try { const b = await res.json(); detail = (b && b.message) || '' } catch { /* ignore */ }
      return {
        ok: false,
        rows: [],
        pages,
        rate,
        status,
        error: describeStatus(status, r, detail),
      }
    }
    let body
    try { body = await res.json() } catch (e) {
      return { ok: false, rows: [], pages, rate, error: '响应不是 JSON：' + String((e && e.message) || e) }
    }
    if (!Array.isArray(body)) {
      return { ok: false, rows: [], pages, rate, error: '响应不是数组（期望 repo 列表）' }
    }
    pages += 1
    for (const item of body) {
      const row = mapRepoRow(item, fetchedAt)
      if (!isUsableRow(row)) continue
      if (seen.has(row.repo_id)) continue
      seen.add(row.repo_id)
      rows.push(row)
    }
    if (body.length < perPage) break
    if (page === maxPages) {
      return { ok: false, rows: [], pages, rate, error: '页数超过上限 ' + maxPages + ' 仍未拉完，停下来人工看' }
    }
  }
  return { ok: true, rows, pages, rate, fetchedAt, error: '' }
}

/** 状态码 → 人话（fine-grained PAT 的坑单独说） */
export function describeStatus(status, rate, detail) {
  const extra = detail ? '（GitHub 说：' + detail + '）' : ''
  if (status === 401) return '令牌无效或已过期：去设置页重贴一个' + extra
  if (status === 403) {
    if (rate && rate.remaining === 0) {
      return '额度用完了：' + (rate.retryAfter ? rate.retryAfter + ' 秒后重试' : '等到 ' + (rate.reset ? new Date(rate.reset * 1000).toISOString() : '额度重置'))
    }
    return '权限不足：fine-grained PAT 要在 Repository access 里勾上这些仓，并给 Metadata:Read' + extra
  }
  if (status === 404) return '看不到：可能是私有仓没在 PAT 的授权范围里（fine-grained PAT 默认看不到未勾选的仓）' + extra
  if (status === 429) return '被限流：' + (rate && rate.retryAfter ? rate.retryAfter + ' 秒后重试' : '稍后再试')
  if (status >= 500) return 'GitHub 服务端错误 ' + status + '：这不是你的配置问题，稍后再试' + extra
  return '请求失败 HTTP ' + status + extra
}

/** 私有仓摘要：给页面用的几个数字，不含敏感信息 */
export function summarizeOwned(rows) {
  const list = rows || []
  const priv = list.filter((r) => r.visibility === 'private')
  const pub = list.filter((r) => r.visibility !== 'private')
  const pushed = list.map((r) => r.pushed_at).filter(Boolean).sort()
  return {
    total: list.length,
    privateCount: priv.length,
    publicCount: pub.length,
    latestPushAt: pushed.length ? pushed[pushed.length - 1] : null,
    privateNames: priv.map((r) => r.full_name).sort(),
  }
}
