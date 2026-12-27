/**
 * dsh-star-curator — 面板内「刷新星标」（D8-20-1）
 *
 * 为什么要有这个模块：refresh_stars.py 一直是唯一刷新入口，且必须维护者开终端手动跑。
 * 结果就是 star_snapshots 只有一天的数据（趋势恒为空），而"涨星/停滞"这类唯一能
 * 自我发现价值变化的信号，全都算不出来。本模块把同一件事搬进面板：一键即采集。
 *
 * 三条铁律（与 tests/d8-20-refresh-check.mjs 一一对应）：
 *  1) 只发 GET。绝不 DELETE/PUT/PATCH —— 本插件永远不替维护者取消任何星标。
 *  2) 只写「客观字段」。category / value_level / user_note / intent / 标签是人的判断，
 *     刷新撞到它们就是事故，所以 UPDATE 语句里根本不出现这些列。
 *  3) 结案只在「完整 fresh」后发生。partial/error 一律不结案（否则会把还在的星误判成已取消）。
 */
import { createHash } from 'node:crypto'

export const API_BASE = 'https://api.github.com'
export const UA = 'dsh-star-curator/0.2 (D8-20 in-panel refresh)'
export const DEFAULT_PER_PAGE = 100
export const MAX_PAGES = 40
/** 与 D8 星策/refresh_stars.py 的 close_resolved_suggestions 同语义；改一处必须改两处。 */
export const AUTO_CLOSE_TAG = 'auto: 刷新后已不在星标'
export const HASH_KEYS = ['id', 'full_name', 'description', 'stargazers_count', 'forks_count',
  'language', 'pushed_at', 'updated_at', 'archived', 'topics', 'license', 'homepage']

/** 只读动词白名单：任何非 GET 都视为越界（测试会拿它守每一行） */
export function hasWriteVerb(url, method) {
  const m = String(method || 'GET').toUpperCase()
  if (m !== 'GET') return true
  return /\/git\/|\/star\b|method=(POST|PUT|PATCH|DELETE)/i.test(String(url || '')) && !/\/starred/.test(String(url || ''))
}

export function buildStarredUrl(user, page = 1, perPage = DEFAULT_PER_PAGE) {
  const p = Math.max(1, Math.trunc(Number(page) || 1))
  const pp = Math.min(100, Math.max(1, Math.trunc(Number(perPage) || DEFAULT_PER_PAGE)))
  const u = user == null ? '' : String(user).trim()
  // 给了用户名 → 公开星标（匿名可拉）；没给 → 认证用户自己的星标（需令牌，能覆盖私有仓收藏）
  const base = u === '' ? `${API_BASE}/user/starred` : `${API_BASE}/users/${encodeURIComponent(u)}/starred`
  return `${base}?per_page=${pp}&page=${p}`
}

function canon(v) {
  if (v === undefined) return null
  if (v && typeof v === 'object' && !Array.isArray(v)) return v.spdx_id || null
  return v
}

export function revHash(repo) {
  const src = repo || {}
  const payload = {}
  for (const k of HASH_KEYS) payload[k] = canon(src[k])
  const blob = JSON.stringify(payload, Object.keys(payload).sort())
  return createHash('sha256').update(blob, 'utf8').digest('hex')
}

function txt(v, max = 300) {
  if (v == null) return null
  const s = String(v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max)
  return s === '' ? null : s
}

/** GitHub 条目 → { row: 主行, snap: 快照行 }；容错缺字段，绝不抛 */
export function mapStarRow(item) {
  const it = item || {}
  const repo = it.repo && typeof it.repo === 'object' ? it.repo : it
  const topics = Array.isArray(repo.topics) ? repo.topics : []
  const row = {
    repo_id: Number(repo.id),
    full_name: String(repo.full_name || ''),
    stargazed_at: txt(it.starred_at, 40) || txt(it.created_at, 40),
    stargazers_count: Number.isFinite(Number(repo.stargazers_count)) ? Number(repo.stargazers_count) : null,
    language: txt(repo.language, 40),
    pushed_at: txt(repo.pushed_at, 40),
    archived: repo.archived ? 1 : 0,
    repo_created_at: txt(repo.created_at, 40),
    description: txt(repo.description, 600),
    topics: JSON.stringify(topics),
    revision_hash: revHash(repo),
  }
  const snap = {
    stars: row.stargazers_count,
    forks: Number.isFinite(Number(repo.forks_count)) ? Number(repo.forks_count) : null,
    language: row.language,
    pushed_at: row.pushed_at,
  }
  return { row, snap }
}

function headerNum(headers, name) {
  if (!headers) return null
  let v = null
  if (typeof headers.get === 'function') v = headers.get(name)
  else if (headers[name] != null) v = headers[name]
  else if (headers[String(name).toLowerCase()] != null) v = headers[String(name).toLowerCase()]
  if (v == null) return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function headerStr(headers, name) {
  if (!headers) return null
  let v = null
  if (typeof headers.get === 'function') v = headers.get(name)
  else if (headers[name] != null) v = headers[name]
  else if (headers[String(name).toLowerCase()] != null) v = headers[String(name).toLowerCase()]
  return v == null ? null : String(v)
}

/**
 * GitHub 在响应头 `X-OAuth-Scopes` 里列出经典 OAuth App / classic PAT 的授权范围。
 * `repo` 才是能读私有仓收藏的完整范围；`public_repo` 只覆盖公开仓。
 * 细粒度 PAT 不返回该头（scopeKnown=false）——没证据就不能冤枉它缺权限。
 */
export function readOAuthScopes(headers, token) {
  // 细粒度 PAT / GitHub App 令牌不走经典 OAuth scope 体系；有的网关会给空头，不能当成「没权限」。
  if (typeof token === 'string' && token && !/^(?:ghp_|gho_)/.test(token)) {
    return { scopeKnown: false, scopes: [], hasRepoScope: null, missingRepoScope: false }
  }
  const raw = headerStr(headers, 'x-oauth-scopes')
  if (raw == null) return { scopeKnown: false, scopes: [], hasRepoScope: null, missingRepoScope: false }
  const scopes = raw.split(',').map((s) => s.trim()).filter(Boolean)
  const hasRepoScope = scopes.includes('repo')
  return { scopeKnown: true, scopes, hasRepoScope, missingRepoScope: !hasRepoScope }
}

/**
 * 分页拉取（只读）。返回 { ok, items, pages, rate, error, warn }
 * 终止：拿到空页 / 触到 maxPages。缺一页都不算 fresh。
 */
export async function fetchAllStarred(opts) {
  const o = opts || {}
  const fetchImpl = o.fetchImpl || (typeof fetch === 'function' ? fetch : null)
  const user = o.user
  const token = o.token
  // 免登录（无令牌）时额度只有 60 次/小时，403 的成因和「令牌权限不足」完全不同，话要分开说
  const anon = !token
  const perPage = o.perPage || DEFAULT_PER_PAGE
  const maxPages = Math.min(MAX_PAGES, Math.max(1, Math.trunc(Number(o.maxPages) || MAX_PAGES)))
  if (!fetchImpl) return { ok: false, items: [], pages: 0, error: '这个运行环境没有 fetch，无法抓取' }
  if (!user && !token) return { ok: false, items: [], pages: 0, error: '既没有令牌也没有用户名，无从抓取' }

  const seen = new Set()
  const items = []
  let pages = 0
  let rate = null
  let scopeInfo = { scopeKnown: false, scopes: [], hasRepoScope: null, missingRepoScope: false }
  for (let p = 1; p <= maxPages; p += 1) {
    // 有令牌就走 /user/starred：只有这个端点会带上私有仓收藏。
    // /users/:user/starred 是公开端点，即便带令牌也只回公开星标（这就是「登录了仍看不到私有库」的路径坑）。
    const url = buildStarredUrl(anon ? user : '', p, perPage)
    const headers = {
      'user-agent': UA,
      accept: 'application/vnd.github.star+json',
    }
    // 匿名请求不要带空的 Authorization 头：有些网关会把「Bearer 空串」当坏凭据而不是匿名。
    if (token) headers.authorization = 'Bearer ' + token
    const init = {
      method: 'GET',
      // 头名用小写：HTTP 头大小写不敏感，但测试与日志都按小写键断言，统一一种写法
      headers,
    }
    let res
    try {
      res = await fetchImpl(url, init)
    } catch (e) {
      return { ok: false, items, pages, error: '网络失败：' + ((e && e.message) || String(e)) + '（稍后重试，已拉到的数据未写入库）' }
    }
    pages += 1
    rate = headerNum(res && res.headers, 'x-ratelimit-remaining')
    const sc = token ? readOAuthScopes(res && res.headers, token) : { scopeKnown: false, scopes: [], hasRepoScope: null, missingRepoScope: false }
    if (sc.scopeKnown) scopeInfo = sc
    const status = res && res.status
    if (status === 401 || status === 403) {
      const missingRepo = !anon && scopeInfo.missingRepoScope
      const why = status === 401
        ? '令牌被 GitHub 拒绝（401）：请到「数据与健康 → GitHub 登录」重新粘贴 PAT'
        : (missingRepo
          ? 'GitHub 拒绝访问（403）：当前令牌授权为 ' + (scopeInfo.scopes.join(', ') || '不含 repo') + '，缺 repo 权限，私有仓收藏看不到——请到「数据与健康 → GitHub 登录」点重新授权并授予 repo scope，或改用有私有仓读取权限的细粒度 PAT'
          : (anon
          ? '免登录额度用完了（匿名 60 次/小时）：点【用 GitHub 登录】后是 5000 次/小时，还能看到私有仓收藏'
          : 'GitHub 拒绝访问（403）：额度用尽或令牌权限不足；请稍后重试，或到「数据与健康 → GitHub 登录」重新授权'))
      return { ok: false, status, items, pages, rate, ...scopeInfo, needsReauth: status === 401 || missingRepo, error: why + '（已拉到的数据未写入库）' }
    }
    if (status && (status < 200 || status >= 300)) {
      return { ok: false, status, items, pages, rate, ...scopeInfo, needsReauth: false, error: '抓取失败：GitHub 返回 ' + status + '（已拉到的数据未写入库）' }
    }
    let body
    try {
      body = await res.json()
    } catch (e) {
      return { ok: false, items, pages, rate, ...scopeInfo, needsReauth: false, error: '返回内容不是 JSON，抓取中止（未写入库）' }
    }
    if (!Array.isArray(body)) {
      return { ok: false, items, pages, rate, ...scopeInfo, needsReauth: false, error: '返回结构异常（不是数组），抓取中止（未写入库）' }
    }
    for (const it of body) {
      const r = mapStarRow(it)
      if (!Number.isFinite(r.row.repo_id)) continue
      if (seen.has(r.row.repo_id)) continue
      seen.add(r.row.repo_id)
      items.push(it)
    }
    if (body.length === 0) {
      return { ok: true, items, pages, rate, ...scopeInfo, needsReauth: false }
    }
    if (rate != null && rate <= 0) {
      return {
        ok: false, items, pages, rate, ...scopeInfo, needsReauth: false,
        error: 'GitHub 额度用尽（限流剩余 0）：本次不写库，等额度恢复（通常每小时重置）再来',
      }
    }
  }
  return { ok: false, items, pages, rate, ...scopeInfo, needsReauth: false, error: '翻到 ' + maxPages + ' 页仍未收工，疑似分页异常（未写入库）' }
}

function factColumns(db) {
  try {
    return new Set(db.prepare('PRAGMA table_info(repo_facts)').all().map((r) => String(r.name)))
  } catch {
    return new Set()
  }
}

const SNAP = `INSERT OR IGNORE INTO star_snapshots
  (repo_id, taken_at, stars, forks, language, pushed_at) VALUES (?,?,?,?,?,?)`

/**
 * v0.4.21：按当前库实际列拼 upsert SQL（旧库不升级也能用：缺哪列就不写哪列）。
 *   · starred / unstared_at：v11 才有——有则写（重新收藏复位 starred=1）；
 *   · repo_created_at：v12 才有——有则写（热度感知的均速兜底要仓库年龄）。
 */
function upsertSqlFor(db) {
  const cols = factColumns(db)
  const hasStarred = cols.has('starred')
  const hasCreated = cols.has('repo_created_at')
  // v0.4.21 该一眼 v2：archived 以前只读不写（永远 0），归档信号是死的——有列就写
  const hasArchived = cols.has('archived')
  const insCols = ['repo_id', 'full_name', 'stargazed_at', 'category', 'source', 'revision_hash',
    'description', 'topics', 'stargazers_count', 'language', 'pushed_at']
  if (hasArchived) insCols.push('archived')
  if (hasCreated) insCols.push('repo_created_at')
  const insert = `INSERT INTO repo_facts (${insCols.join(',')}) VALUES (${insCols.map(() => '?').join(',')})`
  const set = ['full_name=?', 'stargazed_at=COALESCE(?,stargazed_at)', 'revision_hash=?', 'description=?',
    'topics=?', 'stargazers_count=?', 'language=?', 'pushed_at=?']
  if (hasArchived) set.push('archived=?')
  if (hasCreated) set.push('repo_created_at=COALESCE(?,repo_created_at)')
  if (hasStarred) set.push('starred=1', 'unstared_at=NULL')
  const update = `UPDATE repo_facts SET ${set.join(', ')}, updated_at=datetime('now') WHERE repo_id=?`
  return { insert, update, hasCreated, hasArchived }
}

/**
 * 落库（单事务）。失败整体回滚，绝不留半截。
 * 返回 { ok, inserted, updated, snapshots, error }
 */
export function upsertStars(db, items, takenAt) {
  const at = takenAt || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
  const list = Array.isArray(items) ? items : []
  let inserted = 0
  let updated = 0
  let snapshots = 0
  try {
    db.exec('BEGIN IMMEDIATE')
    const sel = db.prepare('SELECT repo_id FROM repo_facts WHERE repo_id=?')
    const sql = upsertSqlFor(db)
    const ins = db.prepare(sql.insert)
    const upd = db.prepare(sql.update)
    for (const it of list) {
      const { row, snap } = mapStarRow(it)
      if (!Number.isFinite(row.repo_id) || !row.full_name) continue
      if (sel.get(row.repo_id)) {
        const vals = [row.full_name, row.stargazed_at, row.revision_hash, row.description, row.topics,
          row.stargazers_count, row.language, row.pushed_at]
        if (sql.hasArchived) vals.push(row.archived)
        if (sql.hasCreated) vals.push(row.repo_created_at)
        vals.push(row.repo_id)
        upd.run(...vals)
        updated += 1
      } else {
        const vals = [row.repo_id, row.full_name, row.stargazed_at, '待评定', 'github-star-api',
          row.revision_hash, row.description, row.topics, row.stargazers_count, row.language, row.pushed_at]
        if (sql.hasArchived) vals.push(row.archived)
        if (sql.hasCreated) vals.push(row.repo_created_at)
        ins.run(...vals)
        db.prepare('INSERT OR IGNORE INTO repo_reviews(repo_id,review,review_status) VALUES(?,?,?)')
          .run(row.repo_id, null, 'pending')
        inserted += 1
      }
      db.prepare(SNAP).run(row.repo_id, at, snap.stars, snap.forks, snap.language, snap.pushed_at)
      snapshots += 1
    }
    db.exec('COMMIT')
  } catch (e) {
    try { db.exec('ROLLBACK') } catch { /* 已回滚或未开启 */ }
    return { ok: false, inserted: 0, updated: 0, snapshots: 0, error: '写库失败，已整体回滚：' + ((e && e.message) || String(e)) }
  }
  return { ok: true, inserted, updated, snapshots }
}

/**
 * v0.4.21：刷新成功后写 sync_state（与 D8 星策/sync_state.py 同口径）。
 *   fresh   = 完整拉取（有令牌、未降级、未缺 repo 权限）且 items>0 → 只有 fresh 更新 last_ok_at
 *   partial = 匿名公开模式 / 缺 repo 权限 / 令牌降级 → 只改 state，保留旧 last_ok_at
 *   error   = 0 条（正常路径到不了这里，由调用方给 state）
 * 以前面板刷新不写这条 → 界面「上次完整拉取」永远停在旧时间（真机 2026-12-26 实证）。
 * v0.4.22：新增可选 scope（默认 'starred'）——抓取自有仓写 scope='owned'，
 * 否则 owned 的 last_ok_at 永远停在旧日期（真机 2026-12-28 实证：owned_facts 已更新、sync_state 仍 12-23）。
 */
export function recordSync(db, o) {
  const opt = o || {}
  const scope = opt.scope === 'owned' ? 'owned' : 'starred'
  const state = opt.state === 'fresh' ? 'fresh' : (opt.state === 'partial' ? 'partial' : 'error')
  const at = opt.at || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
  try {
    if (state === 'fresh') {
      db.prepare("INSERT INTO sync_state(scope,state,last_ok_at,error) VALUES(?, 'fresh', ?, NULL) "
        + "ON CONFLICT(scope) DO UPDATE SET state='fresh', last_ok_at=excluded.last_ok_at, error=NULL").run(scope, at)
    } else {
      db.prepare("INSERT INTO sync_state(scope,state,last_ok_at,error) VALUES(?, ?, NULL, ?) "
        + "ON CONFLICT(scope) DO UPDATE SET state=excluded.state, error=excluded.error").run(scope, state, opt.error || null)
    }
    return { ok: true, state, at, scope }
  } catch (e) {
    return { ok: false, state, error: String((e && e.message) || e) }
  }
}

/**
 * 结案对齐（仅在一次「完整 fresh」之后调用）：
 * 当前星标集合里已不存在、但仍 open 的建议 → resolved，并留「auto」附注，
 * 事后翻账能一眼分清「人工点掉的」和「刷新对账结掉的」。
 */

/**
 * M1：把「标记取消星标」与面板写放在同一事务里落审计（fail-closed）。
 * 审计写不成 → 抛错 → 调用方 ROLLBACK，整批 starred 标记一个都不落。
 * op='unstar' 只做证据链，不进面板撤销（取消星标是 GitHub 上的既成事实，见 edit.mjs undo）。
 */
function applyUnstarred(db, gone, at) {
  const upd = db.prepare("UPDATE repo_facts SET starred=0, unstared_at=?, updated_at=datetime('now') WHERE repo_id=?")
  const ins = db.prepare(
    'INSERT INTO panel_edit_audit(field,repo_id,value,actor,op,batch_id,before_json,after_json) VALUES(?,?,?,?,?,?,?,?)'
  )
  const batchId = 'u' + String(at || '').replace(/[^0-9A-Za-z]/g, '').slice(0, 14)
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const id of gone) {
      upd.run(at, id)
      ins.run('starred', id, '0', '刷新星标', 'unstar', batchId, JSON.stringify(1), JSON.stringify(0))
    }
    db.exec('COMMIT')
  } catch (e) {
    try { db.exec('ROLLBACK') } catch { /* 已回滚 */ }
    throw e
  }
}

/**
 * v11 取消同步（D8-22-2）：这次拉取里**不在**星标集合的仓库 → starred=0。
 * 为什么必须做：以前只 upsert 新增/更新，取消 star 后库里那行永远留着，
 * 面板刷新一次数字纹丝不动——「刷新没用」的观感就是这么来的。
 * 只打标记不删行：备注、标签、意图都还在，重新收藏能原样回来。
 * 返回 { ok, unstarred, ids }；无 starred 列（v10 库）时 ok=false 且不改库。
 */
export function markUnstarred(db, pulledIds, takenAt) {
  const at = takenAt || new Date().toISOString().slice(0, 19) + 'Z'
  const cols = factColumns(db)
  if (!cols.has('starred')) {
    return { ok: false, unstarred: 0, ids: [], error: '库还是 v10（缺 starred 列）：先跑 migrate.py up 升到 v11' }
  }
  const pulled = new Set((pulledIds || []).map((x) => Number(x)))
  let rows = []
  try {
    rows = db.prepare('SELECT repo_id FROM repo_facts WHERE COALESCE(starred,1)=1').all()
  } catch (e) {
    return { ok: false, unstarred: 0, ids: [], error: (e && e.message) || String(e) }
  }
  const gone = rows.map((r) => Number(r.repo_id)).filter((id) => !pulled.has(id))
  if (!gone.length) return { ok: true, unstarred: 0, ids: [] }
  try {
    applyUnstarred(db, gone, at)
  } catch (e) {
    return { ok: false, unstarred: 0, ids: [], error: '写库失败，已整体回滚：' + ((e && e.message) || String(e)) }
  }
  return { ok: true, unstarred: gone.length, ids: gone }
}

/**
 * 免登录对账（D8-22-3）：公开星标列表对不上的人，逐条问 /repos/{full_name} 确认它是不是公开仓。
 * 只有「仓库公开 + 不在公开列表里」才算取消；私有仓/查不到（404=删了或改名）一律 skip，不乱改。
 * 上限默认 10 条，免得把匿名额度（60/小时）一次打光。
 */
export async function reconcileAnon(db, pulledIds, opts) {
  const o = opts || {}
  const fetchImpl = o.fetchImpl || (typeof fetch === 'function' ? fetch : null)
  const limit = Math.min(20, Math.max(1, Math.trunc(Number(o.limit) || 10)))
  const at = o.takenAt || new Date().toISOString().slice(0, 19) + 'Z'
  const cols = factColumns(db)
  if (!cols.has('starred')) {
    return { ok: false, unstarred: 0, ids: [], skipped: [], error: '库还是 v10（缺 starred 列）：先跑 migrate.py up 升到 v11' }
  }
  if (!fetchImpl) return { ok: false, unstarred: 0, ids: [], skipped: [], error: '这个运行环境没有 fetch' }
  const pulled = new Set((pulledIds || []).map((x) => Number(x)))
  let rows = []
  try {
    rows = db.prepare('SELECT repo_id, full_name FROM repo_facts WHERE COALESCE(starred,1)=1').all()
  } catch (e) {
    return { ok: false, unstarred: 0, ids: [], skipped: [], error: (e && e.message) || String(e) }
  }
  const missing = rows.filter((r) => !pulled.has(Number(r.repo_id)))
  const gone = []
  const skipped = []
  for (const r of missing) {
    if (gone.length >= limit) { skipped.push({ full_name: r.full_name, why: '超过每次核对上限，下轮再查' }); continue }
    const name = String(r.full_name || '').trim()
    if (!name) { skipped.push({ full_name: name, why: '没有 full_name，无从核对' }); continue }
    let res
    try {
      res = await fetchImpl(API_BASE + '/repos/' + name, { method: 'GET', headers: { 'user-agent': UA, accept: 'application/vnd.github+json' } })
    } catch (e) {
      skipped.push({ full_name: name, why: '网络失败：' + ((e && e.message) || String(e)) })
      continue
    }
    if (!res || res.status === 404) { skipped.push({ full_name: name, why: '查不到（私有/改名/已删除），不敢判' }); continue }
    if (!res.ok) { skipped.push({ full_name: name, why: 'GitHub 返回 ' + res.status }); continue }
    let body = null
    try { body = await res.json() } catch { body = null }
    if (!body || typeof body !== 'object') { skipped.push({ full_name: name, why: '返回不是对象' }); continue }
    if (body.private === true) { skipped.push({ full_name: name, why: '私有仓，免登录看不见它的星标' }); continue }
    gone.push(Number(r.repo_id))
  }
  if (!gone.length) return { ok: true, unstarred: 0, ids: [], skipped }
  try {
    applyUnstarred(db, gone, at)
  } catch (e) {
    return { ok: false, unstarred: 0, ids: [], skipped, error: '写库失败，已整体回滚：' + ((e && e.message) || String(e)) }
  }
  return { ok: true, unstarred: gone.length, ids: gone, skipped }
}

export function closeResolvedSuggestions(db, pulledIds, nowIso) {
  const now = nowIso || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
  const pulled = new Set((pulledIds || []).map((x) => Number(x)))
  let rows = []
  try {
    rows = db.prepare(
      "SELECT id, repo_id, note FROM unstar_suggestions WHERE status IN ('proposed','agreed','postponed')",
    ).all()
  } catch {
    return 0
  }
  let closed = 0
  const upd = db.prepare("UPDATE unstar_suggestions SET status='resolved', resolved_at=?, updated_at=datetime('now'), note=? WHERE id=?")
  for (const r of rows) {
    if (pulled.has(Number(r.repo_id))) continue
    const note = r.note == null ? '' : String(r.note).trim()
    const newNote = note === '' ? AUTO_CLOSE_TAG : note + '｜' + AUTO_CLOSE_TAG
    upd.run(now, newNote, r.id)
    closed += 1
  }
  return closed
}

export function summarizeRefresh(s) {
  const v = s || {}
  const parts = [
    '新增 ' + (v.inserted || 0),
    '更新 ' + (v.updated || 0),
    '快照 ' + (v.snapshots || 0),
    '结案 ' + (v.closed || 0),
  ]
  // v11：取消掉的数量只在真有取消时出现，免得每次刷新都挂一个「取消 0」
  if (v.unstarred) parts.splice(2, 0, '取消 ' + v.unstarred)
  return '已刷新：' + parts.join(' / ') + (v.pages ? '（' + v.pages + ' 页）' : '')
}

export default {
  API_BASE, UA, AUTO_CLOSE_TAG, HASH_KEYS,
  buildStarredUrl, hasWriteVerb, revHash, mapStarRow, fetchAllStarred,
  upsertStars, markUnstarred, reconcileAnon, closeResolvedSuggestions, summarizeRefresh,
}
