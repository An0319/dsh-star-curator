/**
 * dsh-star-curator — D8 星策面板（宿主半）。
 *
 * 命名导出 name/inject/apply（禁止 default export）。数据通道：同源 webServer 路由
 *   GET  /dsh-star-curator/list     → 分组视图 JSON（读 star_ledger.db，只读）
 *   POST /dsh-star-curator/status   → 改评定状态（pending/confirmed）
 *   POST /dsh-star-curator/value    → 改价值级（high/mid/low/undecided）
 *   POST /dsh-star-curator/batch    → 批量改分类/状态（需 confirm:true，原子）
 *   POST /dsh-star-curator/undo     → 撤销最近一次（或指定）本地写
 *   POST /dsh-star-curator/settings → 改面板可调项（「升温」前百分之几/撤销窗口/备份保留/审计保留）
 *   POST /dsh-star-curator/import/preview | apply | undo → CSV 二次导入：预览 / 写入（写前备份+审计+7 天内整批撤销）
 * 全部只写本地 SQLite（单事务 + 可撤销审计），**零 GitHub 写**；刷新星标是 refresh_stars.py 的职责。
 */
import { DatabaseSync } from 'node:sqlite'
import { existsSync, statSync, readdirSync, mkdirSync, readFileSync, copyFileSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs'
import { join, resolve, isAbsolute, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { viewModel, GROUP_ORDER } from './model.mjs'
import * as SUG from './suggest.mjs'
import * as EDIT from './edit.mjs'
import { computeSignal, summarizeSignal } from './radar.mjs'
import * as TAGS from './tags.mjs'
import * as SET from './settings.mjs'
import * as DEVICE from './gh_device.mjs'
import * as DIA from './dialectic.mjs'
import * as AUTH from './gh_auth.mjs'
import * as REFRESH from './gh_refresh.mjs'
import * as SF from './star_fetch.mjs'
import * as OF from './owned_fetch.mjs'
import * as SEAL from './secret_seal.mjs'
import { computeSettle } from './settle.mjs'
import * as GROWTH from './growth.mjs'
import * as CSVIMPORT from './csv_import.mjs'
import * as REMIND from './remind.mjs'

const NAME = 'dsh-star-curator'
const VERSION = '0.5.0'
const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
const WORKSPACE_ROOT = process.env.DSH_WORKSPACE
  ? resolve(process.env.DSH_WORKSPACE)
  : dirname(dirname(MODULE_DIR))

function dshHome() {
  return process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh')
}

function expandVars(s) {
  let t = String(s == null ? '' : s)
  t = t.replace(/\$\{DSH_HOME\}|%DSH_HOME%/gi, dshHome())
  t = t.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (_, k) => (k in process.env ? process.env[k] : ''))
  t = t.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, k) => (k in process.env ? process.env[k] : ''))
  return t
}

export function resolveDbPath(p) {
  const raw = expandVars(p).trim()
  if (raw) return isAbsolute(raw) ? raw : join(WORKSPACE_ROOT, raw)
  // 默认：优先全局 ${DSH_HOME}/d8-star/star_ledger.db（换工作区读同一份）；无则回退工作区副本；
  // 两处都没有时仍指向全局状态根（首装新库建在唯一状态根，不再散落）。
  const g = join(dshHome(), 'd8-star', 'star_ledger.db')
  if (existsSync(g)) return g
  const ws = join(WORKSPACE_ROOT, 'D8 星策', 'star_ledger.db')
  if (existsSync(ws)) return ws
  return g
}

/** M8：唯一状态根 = dirname(resolveDbPath(dbPath))；vault / 备份 / 旁文件都从它派生。 */
export function stateRootOf(dbPath) {
  return dirname(resolveDbPath(dbPath))
}

/** 包内建库 schema：安装布局用 tests/fixtures/schema.sql，源码布局回退工作区正本。 */
function schemaInitSql() {
  const candidates = [
    join(MODULE_DIR, '..', 'tests', 'fixtures', 'schema.sql'),
    join(WORKSPACE_ROOT, 'D8 星策', 'schema.sql'),
  ]
  for (const p of candidates) {
    try { if (existsSync(p)) return readFileSync(p, 'utf8') } catch (_) {}
  }
  return null
}

/** M7：缺库时按包内 schema 建空库（首装不再 500 死锁；已存在的库一个字节都不动）。 */
function ensureDb(path) {
  if (existsSync(path)) return false
  const sql = schemaInitSql()
  if (!sql) throw new Error('star_ledger.db not found and schema.sql unavailable: ' + path)
  mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  try { db.exec(sql) } finally { try { db.close() } catch (_) {} }
  return true
}

/**
 * M8：只读打开且不在状态根写旁文件（-shm/-wal）。
 *   · 没有未落盘 WAL → immutable=1 只读打开（SQLite 不生成旁文件）；
 *   · 有未 checkpoint 的 WAL → 把库与 -wal 拷到临时目录读（读得到 WAL 内容，状态根零写入）；
 *   · 最后兜底也只读打开，绝不回退可写打开。
 */
function openReadOnlyDb(path) {
  let walSize = 0
  try { walSize = statSync(path + '-wal').size } catch (_) { walSize = 0 }
  if (!walSize) {
    try {
      const db = new DatabaseSync(pathToFileURL(path).href + '?immutable=1', { readOnly: true })
      db.prepare('SELECT 1').get()
      return { db, cleanup: () => {} }
    } catch (_) { /* fallthrough */ }
  }
  try {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-star-read-'))
    const tmpDb = join(tmpDir, 'star_ledger.db')
    copyFileSync(path, tmpDb)
    if (walSize) { try { copyFileSync(path + '-wal', tmpDb + '-wal') } catch (_) {} }
    const db = new DatabaseSync(tmpDb, { readOnly: true })
    db.prepare('SELECT 1').get()
    return {
      db,
      cleanup: () => {
        try { db.close() } catch (_) {}
        try { rmSync(tmpDir, { recursive: true, force: true }) } catch (_) {}
      },
    }
  } catch (_) { /* fallthrough */ }
  const db = new DatabaseSync(path, { readOnly: true })
  return { db, cleanup: () => {} }
}

export function readPanelData(dbPath) {
  const path = resolveDbPath(dbPath)
  ensureDb(path)
  SEAL.setStateRoot(dirname(path))
  const opened = openReadOnlyDb(path)
  const db = opened.db
  try {
    let facts
    try {
      // v13 才有 archived 列、v14 才有 focus 列：旧库缺哪列就按实际列拼 SELECT（缺的按 0 补），别让缺一列把整条查询打回降级路径
      const colNames = new Set()
      try { for (const c of db.prepare('PRAGMA table_info(repo_facts)').all()) colNames.add(c.name) } catch (_) {}
      const hasArchived = colNames.has('archived')
      const hasFocus = colNames.has('focus')
      facts = db
        .prepare("SELECT repo_id,full_name,category,value_level,revision_hash,description,user_note,intent,topics,stargazers_count,language,pushed_at,stargazed_at" + (hasArchived ? ',archived' : '') + (hasFocus ? ',focus' : '') + " FROM repo_facts WHERE COALESCE(starred,1)=1 ORDER BY full_name")
        .all()
        .map((r) => Object.assign({}, r, hasArchived ? {} : { archived: 0 }, hasFocus ? {} : { focus: 0 }))
    } catch (e) {
      // 旧库降级：先用"完整列但无 intent"（v9 库），实在不行才退回基础列。
      // 一级一级退，避免因为缺一列就把 description 这类本来有的东西也一起丢掉。
      try {
        facts = db
          .prepare('SELECT repo_id,full_name,category,value_level,revision_hash,description,user_note,topics,stargazers_count,language,pushed_at,stargazed_at FROM repo_facts ORDER BY full_name')
          .all()
          .map((r) => Object.assign({}, r, { intent: null }, { focus: 0, archived: 0 }))
      } catch (e2) {
        facts = db
          .prepare('SELECT repo_id,full_name,category,value_level,revision_hash FROM repo_facts ORDER BY full_name')
          .all()
          .map((r) => Object.assign({ description: null, user_note: null, intent: null, focus: 0, archived: 0, topics: null, stargazers_count: null, language: null, pushed_at: null, stargazed_at: null }, r))
      }
    }
    let reviews = []
    try {
      reviews = db.prepare('SELECT repo_id,review_status,review FROM repo_reviews').all()
    } catch (e) {
      reviews = []
    }
    let sync = null
    try {
      sync = db.prepare("SELECT state,last_ok_at FROM sync_state WHERE scope='starred'").get() || null
    } catch (e) {
      sync = null
    }
    const vm = viewModel({ facts, reviews, sync })
    // v0.4.21 该一眼 v2（2026-12-26 20:22 维护者质问后重做）：事件驱动，不设到期、不按天数催。
    //   信号：archived（作者归档）/ dropped（比上次快照掉星，≥ max(2, 起始星数 1%)）
    //   静音：panel_edit_audit 的 op='mute'（value=被忽略的原因，逗号分隔）/ op='unmute'
    let settle = null
    try {
      const statusMap = new Map()
      for (const r of (Array.isArray(reviews) ? reviews : [])) statusMap.set(Number(r.repo_id), r.review_status || 'pending')
      const snapsByRepo = {}
      try {
        for (const s of db.prepare('SELECT repo_id,taken_at,stars FROM (SELECT repo_id,taken_at,stars,ROW_NUMBER() OVER (PARTITION BY repo_id ORDER BY taken_at DESC) AS rn FROM star_snapshots) WHERE rn<=2').all()) {
          const k = Number(s.repo_id)
          ;(snapsByRepo[k] = snapsByRepo[k] || []).push(s)
        }
      } catch (_) {}
      const muted = {}
      try {
        const rows = db.prepare("SELECT repo_id, op, value FROM panel_edit_audit WHERE op IN ('mute','unmute') ORDER BY id ASC").all()
        for (const r of rows) {
          const k = Number(r.repo_id)
          if (r.op === 'unmute') delete muted[k]
          else muted[k] = String(r.value == null ? '' : r.value)
        }
      } catch (_) {}
      settle = computeSettle({
        facts: (Array.isArray(facts) ? facts : []).map((f) => Object.assign({}, f, { status: statusMap.get(Number(f.repo_id)) || 'pending' })),
        snapsByRepo,
        muted,
        nowIso: new Date().toISOString(),
      })
    } catch (_) { settle = null }
    let owned = []
    try {
      owned = db.prepare(
        'SELECT repo_id,full_name,visibility,description,topics,stargazers_count,language,pushed_at,archived,'
        + 'forks_count,open_issues_count,license_spdx,homepage FROM owned_facts ORDER BY full_name'
      ).all()
    } catch (e) {
      // 旧库（<v7）缺富字段：降级为基础列
      try {
        owned = db.prepare('SELECT repo_id,full_name,visibility FROM owned_facts ORDER BY full_name').all()
          .map((r) => Object.assign({ description: null, topics: null, stargazers_count: null, language: null, pushed_at: null, archived: 0,
          forks_count: null, open_issues_count: null, license_spdx: null, homepage: null }, r))
      } catch (e2) { owned = [] }
    }
    let ownedFetchedAt = null
    try { const r = db.prepare('SELECT MAX(fetched_at) AS m FROM owned_facts').get(); ownedFetchedAt = r ? r.m : null } catch (_) { ownedFetchedAt = null }
    let settings = null
    try { settings = SET.getSettings(db) } catch (e) { settings = null }
    let ownedGrowth = null
    try {
      if (settings && settings.ownedGrowth) {
        let osnaps = []
        try { osnaps = db.prepare('SELECT repo_id,taken_at,stars FROM owned_snapshots ORDER BY taken_at').all() } catch (_) { osnaps = [] }
        const oCreated = {}
        try { for (const r of db.prepare('SELECT repo_id, repo_created_at FROM owned_facts').all()) oCreated[r.repo_id] = r.repo_created_at } catch (_) {}
        const oNames = {}
        for (const o of (owned || [])) oNames[o.repo_id] = o.full_name
        ownedGrowth = GROWTH.computeGrowth(osnaps, { createdAt: oCreated, names: oNames, limit: 50 })
      }
    } catch (_) { ownedGrowth = null }
    let suggestions = []
    try {
      suggestions = db
        .prepare('SELECT id,repo_id,full_name,reason,status,actor,created_at FROM unstar_suggestions ORDER BY id')
        .all()
    } catch (e) { suggestions = [] }
    let syncs = []
    try { syncs = db.prepare('SELECT scope,state,last_ok_at,error FROM sync_state').all() } catch (e) { syncs = [] }
    // D8-14 · 7-A：价值雷达（最近两层快照增量；不足两层则空）＋ 可撤销入口 ＋ schema 版本
    let valueSignal = {}
    let undoable = null
    const snapsByRepo = {}
    let starSnaps = []
    let schema = null
    let tags = { byRepo: {}, tagIndex: [] }
    let auditRows = 0
    try {
      const snaps = db.prepare('SELECT repo_id,taken_at,stars,forks,language,pushed_at FROM star_snapshots ORDER BY taken_at').all()
      starSnaps = snaps
      valueSignal = computeSignal(snaps, settings && settings.hotPct ? { pct: settings.hotPct } : undefined)
      for (const s of snaps) (snapsByRepo[s.repo_id] = snapsByRepo[s.repo_id] || []).push(s)
    } catch (e) { valueSignal = {} }
    // v0.4.21 热度感知/历史涨幅（方案 10 v3）：开关关着就不算、不显示
    let starGrowth = null
    try {
      if (settings && settings.starsGrowth) {
        const createdAt = {}
        try { for (const r of db.prepare('SELECT repo_id, repo_created_at FROM repo_facts').all()) createdAt[r.repo_id] = r.repo_created_at } catch (_) {}
        const names = {}
        for (const f of (facts || [])) names[f.repo_id] = f.full_name
        starGrowth = GROWTH.computeGrowth(starSnaps, { createdAt, names, limit: 10, hotPct: (settings && settings.hotPct) || 10 })
      }
    } catch (_) { starGrowth = null }

    // D8-19-1 待处理清单：每个仓一张辩证卡，只放 clean/watch；keep 不进（不给假清单）。
    // 卡片是纯函数产物（lib/dialectic.mjs），这里只排序与命名，不改判据。
    let pending = []
    let pendingAt = null
    try {
      const now = new Date()
      pendingAt = now.toISOString()
      const rank = { clean: 0, watch: 1, keep: 2 }
      pending = DIA
        .buildCards(facts, snapsByRepo, now)
        .filter((c) => c && c.verdict !== 'keep')
        .sort((a, b) =>
          (rank[a.verdict] - rank[b.verdict])
          || (b.score - a.score)
          || String(a.full_name).localeCompare(String(b.full_name)))
    } catch (e) { pending = []; pendingAt = null }
    try { undoable = EDIT.lastUndoable(db) } catch (e) { undoable = null }
    try {
      const r = db.prepare('SELECT version FROM schema_version').get()
      schema = r ? Number(r.version) : null
    } catch (e) { schema = null }
    try { tags = TAGS.allTags(db) } catch (e) { tags = { byRepo: {}, tagIndex: [] } }
    try { auditRows = db.prepare('SELECT COUNT(*) AS n FROM panel_edit_audit').get().n } catch (e) { auditRows = 0 }
    // D8-18-10（诉求 5）：健康面板要能自证——库多大、几份备份、上次刷新是何时
    let dbBytes = null
    try { dbBytes = statSync(path).size } catch (e) { dbBytes = null }
    let backups = { count: 0, bytes: 0 }
    try {
      const dir = dirname(path)
      const base = path.split(/[\\/]/).pop()
      const files = readdirSync(dir).filter((f) => f.startsWith(base + '.bak-') && !/-(shm|wal)$/i.test(f))
      backups = {
        count: files.length,
        bytes: files.reduce((n, f) => { try { return n + statSync(join(dir, f)).size } catch (e) { return n } }, 0),
        newest: files.sort().slice(-1)[0] || null,
      }
    } catch (e) { backups = { count: 0, bytes: 0 } }
    const health = {
      schema,
      repos: Array.isArray(facts) ? facts.length : null,
      owned: Array.isArray(owned) ? owned.length : null,
      tags: tags.tagIndex ? tags.tagIndex.length : 0,
      tagRows: Object.values(tags.byRepo || {}).reduce((n, arr) => n + (arr ? arr.length : 0), 0),
      auditRows,
      dbBytes,
      backups,
      syncs,
    }
    return Object.assign(vm, {
      owned, suggestions, syncs, dbPath: path,
      valueSignal, valueSummary: summarizeSignal(valueSignal), undoable, schema,
      tags: tags.byRepo, tagIndex: tags.tagIndex, auditRows,
      auditKeep: EDIT.AUDIT_KEEP, undoWindowHours: EDIT.UNDO_WINDOW_HOURS, backupKeep: SET.BACKUP_KEEP,
      settings, settingsSpec: SET.describeSettings(),
      settingsPolicy: SET.describePolicy(), settingsDisclosure: SET.policyText(),
      health,
      pending, pendingAt, settle,
      starGrowth, ownedGrowth, ownedFetchedAt,
    })
  } finally {
    try { db.close() } catch (e) {}
    try { opened.cleanup() } catch (e) {}
  }
}

/**
 * D8-22-3：免登录要知道「核谁的星标」——从库里已有的 full_name 反推（占比最高的 owner）。
 * 库是维护者自己的收藏，这个推断 100% 来自他自己的数据，不外传。
 */
function deriveOwner(dbPath) {
  let db = null
  try {
    db = openWriteDb(dbPath)
    const rows = db.prepare('SELECT full_name FROM repo_facts LIMIT 1000').all()
    const count = new Map()
    for (const r of rows) {
      const name = String((r && r.full_name) || '')
      const i = name.indexOf('/')
      if (i <= 0) continue
      const owner = name.slice(0, i)
      count.set(owner, (count.get(owner) || 0) + 1)
    }
    let best = ''
    let n = 0
    for (const [k, v] of count) if (v > n) { best = k; n = v }
    return best
  } catch {
    return ''
  } finally { try { if (db) db.close() } catch (e) {} }
}

function openWriteDb(dbPath) {
  const path = resolveDbPath(dbPath)
  ensureDb(path)
  SEAL.setStateRoot(dirname(path))
  const db = new DatabaseSync(path)
  try { db.exec('PRAGMA busy_timeout=5000') } catch (_) {}
  return db
}

/**
 * 读 JSON 请求体：按**字节**算上限（多字节 UTF-8 不能绕过 64KB）、先攒 Buffer 再统一解码
 * （多字节字符跨 chunk 不被截成乱码）；顶层必须是 JSON 对象（数组/null/标量一律 400）。
 */
function readJsonBody(request, limit = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let bytes = 0
    let done = false
    const fail = (message) => {
      if (done) return
      done = true
      const e = new Error(message)
      e.code = 2
      reject(e)
      try { if (typeof request.destroy === 'function') request.destroy() } catch (_) {}
    }
    request.on('data', (chunk) => {
      if (done) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
      bytes += buf.length
      if (bytes > limit) { fail('body too large'); return }
      chunks.push(buf)
    })
    request.on('end', () => {
      if (done) return
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw) return resolve({})
      let parsed
      try { parsed = JSON.parse(raw) } catch (e) { fail('invalid json'); return }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) { fail('body must be a JSON object'); return }
      resolve(parsed)
    })
    request.on('error', (e) => { if (!done) { done = true; reject(e) } })
  })
}

function sendJson(response, status, obj) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(obj))
}

export const name = NAME
// credentials 必须在启动时就绪：重启后 autoUnlock 要靠它取回保险箱口令（AUTH.PASS_REF）。
// 只在用的时候 ctx.get('credentials') 临时探一下，启动早期可能拿不到，界面就会把「上锁」误报成「未登录」。
export const inject = ['credentials']

export function apply(ctx, rawConfig = {}) {
  const dbPath = rawConfig && rawConfig.dbPath ? rawConfig.dbPath : undefined
  // M8：唯一状态根从 resolveDbPath 派生，保险箱/备份跟着库走（不再各自猜环境变量）
  try { SEAL.setStateRoot(stateRootOf(dbPath)) } catch (_) {}
  const disposers = []

  // v0.4.22 开发借鉴提醒（方案/20 §八）：只挂宿主公开钩子 agent/pre-step；宿主没有 ctx.on 就静默不挂。
  // 只读收藏库（不写库不建库）、只读项目画像；开关 devBorrowHint 从 panel_settings 读一行（缓存 30s）。
  let borrowHook = null
  try {
    borrowHook = REMIND.registerBorrowHook(ctx, { getDbPath: () => resolveDbPath(dbPath) })
    if (borrowHook) disposers.push(borrowHook)
  } catch (e) { borrowHook = null }

  /** 当前该用哪个 Client ID：设置里填的且格式合法才优先，否则回退内置的公共客户端（v0.4.21：坏值不生效） */
  const clientIdOf = () => {
    try {
      const db = openWriteDb(dbPath)
      try {
        const v = String(SET.getSettings(db).githubOauthClientId || '').trim()
        return (v && SET.isValidClientId(v)) ? v : String(DEVICE.BUILTIN_CLIENT_ID || '')
      } finally { try { db.close() } catch (e) {} }
    } catch { return String(DEVICE.BUILTIN_CLIENT_ID || '') }
  }

  /**
   * 令牌过期时自动续命一次（gh 的 `--expiring` 等价做法）。
   * 只在「确实拿到了 401」时调；刷新失败不删旧令牌，把原因交回给面板提示重新登录。
   */
  const refreshOnce = async () => {
    try {
      const r = await REFRESH.refreshAccess({ ctx, clientId: clientIdOf(), fetchImpl: fetch })
      return r
    } catch (e) {
      return { ok: false, error: AUTH.sanitizeForLog((e && e.message) || e), fatal: false }
    }
  }

  /**
   * v0.4.21 CSV 导入：写前自动备份（与 D8 星策/backup_db.py 同命名 .bak-YYYYMMDD-HHMMSS，只留最近 3 份）。
   * 用 SQLite 的 VACUUM INTO 出一致性快照；失败则调用方整批不写（不赌）。
   */
  const backupBeforeWrite = (db, path) => {
    try {
      const dir = dirname(path)
      const base = path.split(/[\\/]/).pop()
      const d = new Date()
      const pad = (n) => String(n).padStart(2, '0')
      const stamp = '' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds())
      const dest = join(dir, base + '.bak-' + stamp)
      db.exec("VACUUM INTO '" + dest.replace(/'/g, "''") + "'")
      try {
        const files = readdirSync(dir).filter((f) => f.startsWith(base + '.bak-') && !/-(shm|wal)$/i.test(f)).sort()
        while (files.length > SET.BACKUP_KEEP) { try { unlinkSync(join(dir, files.shift())) } catch (_) {} }
      } catch (_) {}
      return { ok: true, path: dest }
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) }
    }
  }

  const mount = (webServer) => {
    if (!webServer || typeof webServer.register !== 'function') return
    const registerPost = (path, handler) => {
      const dd = webServer.register({
        kind: 'exact',
        path,
        handler: async (request, response) => {
          if (request.method !== 'POST') { response.writeHead(405, { allow: 'POST' }); response.end(); return }
          try {
            const body = await readJsonBody(request)
            const out = await handler(body)
            sendJson(response, 200, out)
          } catch (error) {
            const code = error && error.code
            const status = code === 1 ? 404 : code === 2 ? 400 : code === 3 || code === 4 ? 409 : 500
            const payload = { error: String((error && error.message) || error), code: code || null }
            if (error && error.needsReauth === true) payload.needsReauth = true
            if (error && error.missingRepoScope === true) payload.missingRepoScope = true
            if (error && Array.isArray(error.scopes)) payload.scopes = error.scopes
            sendJson(response, status, payload)
          }
        },
      })
      if (dd) disposers.push(dd)
    }
    const withEdit = (fn) => (body) => {
      const db = openWriteDb(dbPath)
      try { return fn(db, body || {}) } finally { try { db.close() } catch (e) {} }
    }
    registerPost('/dsh-star-curator/suggest', (body) => {
      const db = openWriteDb(dbPath)
      try {
        return SUG.open(db, body && body.repo, body && body.reason, (body && body.actor) || '维护者')
      } finally { try { db.close() } catch (e) {} }
    })
    registerPost('/dsh-star-curator/withdraw', (body) => {
      const db = openWriteDb(dbPath)
      try {
        return SUG.act(db, { id: body && body.id != null ? body.id : null, fullName: body && body.repo ? body.repo : null }, 'withdraw')
      } finally { try { db.close() } catch (e) {} }
    })
    registerPost('/dsh-star-curator/action', (body) => {
      const db = openWriteDb(dbPath)
      try {
        return SUG.act(db, { id: body && body.id != null ? body.id : null, fullName: body && body.repo ? body.repo : null }, body && body.action)
      } finally { try { db.close() } catch (e) {} }
    })
    registerPost('/dsh-star-curator/note', withEdit((db, b) =>
      EDIT.setField(db, { repo_id: b.repo_id, field: 'note', value: b.note, actor: b.actor })))
    registerPost('/dsh-star-curator/category', withEdit((db, b) =>
      EDIT.setField(db, { repo_id: b.repo_id, field: 'category', value: b.category, actor: b.actor })))
    // D8-19-7 · 登录与凭据：令牌只进宿主 credentials 服务，本插件库里一个字都不存
    const dAuth = webServer.register({
      kind: 'exact',
      path: '/dsh-star-curator/auth',
      handler: async (request, response) => {
        if (request.method !== 'GET') { response.writeHead(405, { allow: 'GET' }); response.end(); return }
        try {
          const body = await AUTH.describeAuth(ctx)
          // D8-21：登录走 OAuth Device Flow；前端要知道 client_id 配没配、scope 怎么选
          let clientIdConfigured = false
          try { clientIdConfigured = !!clientIdOf() } catch (e) { clientIdConfigured = false }
          sendJson(response, 200, {
            ...body,
            device: { clientIdConfigured, scopeChoices: DEVICE.SCOPE_CHOICES, defaultScope: DEVICE.DEFAULT_SCOPE },
            checklist: AUTH.PAT_CHECKLIST,
            note: AUTH.PAT_NOTE,
          })
        } catch (error) {
          sendJson(response, 500, { error: AUTH.sanitizeForLog((error && error.message) || error) })
        }
      },
    })
    if (dAuth) disposers.push(dAuth)
    registerPost('/dsh-star-curator/auth/set', (body) => AUTH.setToken(ctx, body && body.token))
    registerPost('/dsh-star-curator/auth/clear', () => AUTH.clearToken(ctx))
    // D8-22-8 · 口令保险箱：启用后令牌只以密文落盘，口令不落盘（只在插件进程内存里）
    registerPost('/dsh-star-curator/vault/enable', (body) => AUTH.enableVault(ctx, body && body.pass, { remember: !(body && body.remember === false) }))
    registerPost('/dsh-star-curator/vault/unlock', (body) => AUTH.unlockVault(body && body.pass, ctx))
    registerPost('/dsh-star-curator/vault/lock', () => AUTH.lockVaultAndForget(ctx))
    // D8-22-11 · 停用上锁：解出令牌退回明文凭据、忘掉记住的口令、旧密文改名归档
    registerPost('/dsh-star-curator/vault/disable', () => AUTH.disableVault(ctx))
    // D8-22-9 · 忘记口令：改名备份旧密文 → 回未启用 → 重新登录一次
    registerPost('/dsh-star-curator/vault/reset', () => AUTH.resetVault(ctx))
    // D8-21 · 正规授权流：点按钮 → GitHub 授权页 → 自动完成。device_code 只在内存，绝不落盘。
    registerPost('/dsh-star-curator/auth/device/start', async (body) => {
      let clientId = ''
      try { clientId = clientIdOf() } catch (e) { clientId = '' }
      if (!clientId) {
        const e = new Error('还没填 OAuth App 的 Client ID：先到 github.com/settings/developers 建一个（勾 Enable Device Flow），把 Client ID 填到设置里')
        e.code = 2
        throw e
      }
      try {
        return await DEVICE.startDeviceFlow({ clientId, scope: body && body.scope })
      } catch (err) {
        // v0.4.21：自定义 Client ID 坏了（删了两个字母/建错 App）→ 自动用内置 OAuth App 重试一次，别让用户卡在登录
        if (clientId && clientId !== DEVICE.BUILTIN_CLIENT_ID) {
          try {
            const r = await DEVICE.startDeviceFlow({ clientId: DEVICE.BUILTIN_CLIENT_ID, scope: body && body.scope })
            if (r && typeof r === 'object') r.clientFallback = true
            return r
          } catch (_) { /* 回退也失败：按原错误报 */ }
        }
        if (err && err.code) throw err
        const e = new Error(AUTH.sanitizeForLog((err && err.message) || err))
        e.code = 3
        throw e
      }
    })
    registerPost('/dsh-star-curator/auth/device/poll', async (body) => {
      return DEVICE.pollDeviceFlow({
        flowId: body && body.flow_id,
        store: (token, grant) => AUTH.setToken(ctx, token, grant),
      })
    })
    // D8-19-8：私有仓抓取（只读 GET /user/repos，拿到就写 owned_facts；不删不清空）
    registerPost('/dsh-star-curator/owned/fetch', async () => {
      const t = await AUTH.resolveToken(ctx)
      if (!t || !t.token) {
        const e = new Error('未登录：先在「数据与健康 → GitHub 登录」粘贴 PAT（或本机 gh 登录后再来）')
        e.code = 2
        throw e
      }
      let ownedToken = t.token
      let r = await OF.fetchAllOwned({ token: ownedToken, fetchImpl: fetch })
      if (r && r.ok !== true && r.status === 401) {
        const nx = await refreshOnce()
        if (nx && nx.ok && nx.refreshed) {
          ownedToken = nx.token
          r = await OF.fetchAllOwned({ token: ownedToken, fetchImpl: fetch })
        }
      }
      if (!r || !r.ok) {
        // v0.4.22：失败也把 scope='owned' 记成 error（保留旧 last_ok_at）——同 starred 口径，状态机不能挂着旧 fresh 撒谎。
        try {
          const d = openWriteDb(dbPath)
          try { SF.recordSync(d, { scope: 'owned', state: 'error', at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'), error: String((r && r.error) || '抓取失败').slice(0, 300) }) } finally { try { d.close() } catch (e) {} }
        } catch (_) {}
        const e = new Error((r && r.error) || '抓取失败')
        e.code = 3
        throw e
      }
      const db = openWriteDb(dbPath)
      try {
        const saved = OF.upsertOwned(db, r.rows)
        if (!saved || saved.ok !== true) {
          const e = new Error('写库失败：' + String((saved && saved.error) || '未知'))
          e.code = 3
          throw e
        }
        // v0.4.21 热度感知：只有 ownedGrowth=1 才记自有仓快照（不替没开开关的用户攒历史）
        let ownedSnapshots = null
        try {
          if (SET.getSettings(db).ownedGrowth) {
            const sr = OF.recordOwnedSnapshots(db, r.rows, new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'))
            ownedSnapshots = sr && sr.ok ? sr.written : null
          }
        } catch (_) { ownedSnapshots = null }
        // v0.4.22 修复：抓取自有仓成功后写 sync_state（scope='owned'），否则「数据与健康」里的 owned 时间永远停在旧日期。
        // 口径同 starred：拉到 >0 条才 fresh 并更新 last_ok_at；零召回记 error 保留旧时间。
        let syncState = null
        try {
          const at = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
          const st = r.rows.length > 0 ? 'fresh' : 'error'
          const sr = SF.recordSync(db, { scope: 'owned', state: st, at, error: st === 'error' ? '零召回：自有仓返回 0 条' : null })
          syncState = sr && sr.ok ? sr.state : null
        } catch (_) { syncState = null }
        return { ok: true, pages: r.pages, rows: r.rows.length, saved, rate: r.rate, summary: OF.summarizeOwned(r.rows), source: t.source, ownedSnapshots, sync: syncState }
      } finally { try { db.close() } catch (e) {} }
    })
    // D8-14 · 7-A：可撤销写（status / value / 批量 / 撤销），复用 edit.mjs 的单事务 + 审计
    // D8-20-1：面板内「刷新星标」——只读 GET /user/starred（带令牌）→ 客观字段落库 → 写一层快照 → 结案对齐。
    // 铁律：这条路由永远不会发 DELETE/PUT/PATCH，不会替维护者取消任何星标；partial/error 绝不结案。
    registerPost('/dsh-star-curator/refresh', async (body) => {
      // D8-22-3：没登录也能刷新——公开星标是公开数据，匿名就能拉（额度 60/小时）。
      // 有令牌走全量（含私有收藏）；没有就走公开模式，且取消对账只对「确认是公开仓」的动手。
      const nowZ0 = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
      let t = null
      try { t = await AUTH.resolveToken(ctx) } catch { t = null }
      let token = t && t.token ? String(t.token) : ''
      let anon = !token
      let user = body && typeof body.user === 'string' ? body.user.trim() : ''
      if (anon && !user) user = deriveOwner(dbPath)
      if (anon && !user) {
        const e = new Error('不知道该核谁的星标：库里还没有任何收藏记录，先在设置里填一次 GitHub 用户名')
        e.code = 2
        throw e
      }
      // v0.4.21 红队修正：刷新失败也把 sync_state 记成 error（保留旧 last_ok_at）——
      // 失败了还挂着上次的 fresh 会让状态机撒谎；recordSync 失败不影响原错误抛出。
      const noteSyncError = (msg) => {
        try {
          const d = openWriteDb(dbPath)
          try { SF.recordSync(d, { state: 'error', at: nowZ0(), error: String(msg || '刷新失败').slice(0, 300) }) } finally { try { d.close() } catch (e) {} }
        } catch (_) {}
      }
      let r = await SF.fetchAllStarred({ token, user, fetchImpl: fetch })
      if (!anon && r && r.ok !== true && r.status === 401) {
        // 令牌过期（OAuth App 勾了「Expire user access tokens」）：先用 refresh_token 续一次，再重试同一请求
        const nx = await refreshOnce()
        if (nx && nx.ok && nx.refreshed) {
          token = nx.token
          r = await SF.fetchAllStarred({ token, user, fetchImpl: fetch })
        }
      }
      // D8-22-5（撤销演练）：令牌被撤/过期、续期也没成 —— 明确降级匿名并把原因说清楚，不许空白、不许静默。
      // 判据：只有 GitHub 亲口说 401（令牌无效/过期/被撤销）才降级；限流 403、网络错误仍按失败报，绝不拿匿名结果冒充全量。
      let degraded = null
      if (!anon && r && r.ok !== true && r.status === 401) {
        degraded = (r && r.error) || '令牌无效或已被撤销'
        anon = true
        if (!user) user = deriveOwner(dbPath)
        if (!user) {
          const e = new Error('登录失效，已降级匿名：' + degraded + '；但库里没有用户名，匿名也对不了账——请在设置里重新登录一次')
          e.code = 2
          noteSyncError(e.message)
          throw e
        }
        r = await SF.fetchAllStarred({ token: '', user, fetchImpl: fetch })
        if (!r || !r.ok) {
          const msg = '登录失效，已降级匿名：' + degraded + '；匿名重试也没成：' + ((r && r.error) || '未知')
          noteSyncError(msg)
          const e = new Error(msg)
          e.code = 3
          throw e
        }
      }
      if (!r || !r.ok) {
        const e = new Error((r && r.error) || '刷新失败：抓取中止，库没有改动')
        e.code = 3
        if (r && r.needsReauth === true) e.needsReauth = true
        if (r && r.missingRepoScope === true) e.missingRepoScope = true
        if (r && Array.isArray(r.scopes)) e.scopes = r.scopes
        noteSyncError(e.message)
        throw e
      }
      const scopes = Array.isArray(r.scopes) ? r.scopes : []
      const scopeKnown = !!r.scopeKnown
      const hasRepoScope = r.hasRepoScope == null ? null : !!r.hasRepoScope
      // D8-22-12：有令牌却只授到 public_repo 等窄范围：不算全量成功，明确标 limited + 要重新授权。
      const missingRepoScope = !anon && !!r.missingRepoScope
      const mode = anon ? 'public' : (missingRepoScope ? 'limited' : 'full')
      const nowZ = nowZ0
      const db = openWriteDb(dbPath)
      try {
        const saved = SF.upsertStars(db, r.items, nowZ())
        if (!saved || saved.ok !== true) {
          const e = new Error('写库失败，已整体回滚：' + String((saved && saved.error) || '未知'))
          e.code = 3
          throw e
        }
        const pulledIds = r.items
          .map((it) => Number((it && it.repo && it.repo.id) || (it && it.id)))
          .filter((n) => Number.isFinite(n))
        // D8-22-2：先对账「这次没拉到的」= 已被取消的星标，再结案建议。
        // 顺序有讲究：取消标记要在结案前落库，否则待处理页的卡还在、收藏页的数已经变了。
        const un = anon
          ? await SF.reconcileAnon(db, pulledIds, { fetchImpl: fetch, takenAt: nowZ() })
          : SF.markUnstarred(db, pulledIds, nowZ())
        const closed = SF.closeResolvedSuggestions(db, pulledIds, nowZ())
        // v0.4.21：刷新成功写 sync_state（只有完整拉取且 >0 条才 fresh 并更新 last_ok_at；
        // 匿名/缺 repo 权限/降级都只记 partial，保留旧时间）。不写会让「上次完整拉取」永远停在旧时间。
        // 零召回记 error 是 D8 sync_state.py 的既有口径（classify_refresh 绝不对零召回给 fresh）。
        let syncState = null
        try {
          const st = (anon || missingRepoScope || degraded) ? 'partial' : (r.items.length > 0 ? 'fresh' : 'error')
          const sr = SF.recordSync(db, { state: st, at: nowZ(), error: st === 'error' ? '零召回：完整拉取返回 0 条' : null })
          syncState = sr && sr.ok ? sr.state : null
        } catch (_) { syncState = null }
        return {
          ok: true, pages: r.pages, items: r.items.length, saved, closed, sync: syncState,
          unstarred: un && un.ok ? un.unstarred : 0,
          unstarError: un && un.ok ? null : (un && un.error) || null,
          rate: r.rate, source: anon ? 'public' : (t && t.source) || 'token',
          mode,
          scopeKnown,
          hasRepoScope,
          missingRepoScope,
          needsReauth: missingRepoScope,
          scopes,
          degraded: !!degraded,
          degradedReason: degraded || null,
          skipped: (un && un.skipped) ? un.skipped.slice(0, 5) : [],
          summary: SF.summarizeRefresh({ inserted: saved.inserted, updated: saved.updated, snapshots: saved.snapshots, closed, pages: r.pages, unstarred: un && un.ok ? un.unstarred : 0 })
            + (un && un.ok ? '' : '（取消对账没跑成：' + ((un && un.error) || '未知') + '）')
            + (degraded ? '（登录失效，已降级匿名：' + degraded + '；重新登录后才能看到私有收藏）' : '')
            + (anon ? '（免登录：只核公开星标 ' + r.items.length + ' 个；私有收藏要登录后才看得见）' : '')
            + (missingRepoScope ? '（缺 repo 权限：当前令牌只授权 ' + (scopes.join(', ') || '公开范围') + '，只能看到公开收藏；请到「数据与健康 → GitHub 登录」重新授权并授予 repo 权限）' : ''),
        }
      } finally { try { db.close() } catch (e) {} }
    })
    registerPost('/dsh-star-curator/status', withEdit((db, b) =>
      EDIT.setField(db, { repo_id: b.repo_id, field: 'status', value: b.review_status != null ? b.review_status : b.value, actor: b.actor })))
    // D8-20-2：意图一句话（≤30 字）。走 7-A 可撤销写，所以填错也能撤回来。
    // v0.4.21 该一眼 v2：「忽略这次」（按原因静音；有新原因仍提醒）/ 恢复（mute:false）
    registerPost('/dsh-star-curator/settle/mute', withEdit((db, b) => {
      const rid = Number(b && b.repo_id)
      if (!Number.isInteger(rid) || rid <= 0) { const e = new Error('bad repo_id'); e.code = 2; throw e }
      const ex = db.prepare('SELECT repo_id FROM repo_facts WHERE repo_id=?').get(rid)
      if (!ex) { const e = new Error('repo not found: ' + rid); e.code = 1; throw e }
      const on = !(b && b.mute === false)
      const why = String((b && b.reason) || '').replace(/[^a-z_,]/g, '').slice(0, 80)
      const op = on ? 'mute' : 'unmute'
      db.prepare("INSERT INTO panel_edit_audit(field,repo_id,value,actor,op) VALUES('mute',?,?,?,?)")
        .run(rid, why, '面板', op)
      return { ok: true, repo_id: rid, muted: on }
    }))
    registerPost('/dsh-star-curator/intent', withEdit((db, b) =>
      EDIT.setField(db, { repo_id: b.repo_id, field: 'intent', value: b.value != null ? b.value : b.intent, actor: b.actor })))
    // v14：重点关注（本地开关 0/1，走 7-A 可撤销写：审计 + 24h 撤销；不碰 GitHub）
    registerPost('/dsh-star-curator/focus', withEdit((db, b) =>
      EDIT.setField(db, { repo_id: b.repo_id, field: 'focus', value: b.focus != null ? b.focus : b.value, actor: b.actor })))
    registerPost('/dsh-star-curator/value', withEdit((db, b) =>
      EDIT.setField(db, { repo_id: b.repo_id, field: 'value', value: b.value_level != null ? b.value_level : b.value, actor: b.actor })))
    registerPost('/dsh-star-curator/batch', withEdit((db, b) =>
      EDIT.batchSet(db, { op: b.op, repo_ids: b.repo_ids, value: b.value, actor: b.actor, confirm: b.confirm })))
    registerPost('/dsh-star-curator/undo', withEdit((db, b) =>
      EDIT.undo(db, { audit_id: b.audit_id != null ? b.audit_id : null, actor: b.actor })))
    // v0.4.21 方案 11 第一批：CSV 二次导入（预览一行不写 → 逐条冲突选择后单事务写 → 7 天内整批撤销）
    registerPost('/dsh-star-curator/import/preview', withEdit((db, b) => CSVIMPORT.planImport(db, b.csv)))
    registerPost('/dsh-star-curator/import/apply', (body) => {
      const db = openWriteDb(dbPath)
      try {
        const backup = () => backupBeforeWrite(db, dbPath)
        return CSVIMPORT.applyImport(db, { csv: body && body.csv, decisions: body && body.decisions, actor: (body && body.actor) || '导入', backup })
      } finally { try { db.close() } catch (e) {} }
    })
    registerPost('/dsh-star-curator/import/undo', (body) => {
      const db = openWriteDb(dbPath)
      try {
        return CSVIMPORT.undoImport(db, { batch_id: body && body.batch_id, actor: (body && body.actor) || '导入撤销' })
      } finally { try { db.close() } catch (e) {} }
    })
    // D8-15 · 7-E：用户标签（多标签，只写本地库，可撤销）
    const postTags = (path, fn) => registerPost(path, withEdit((db, b) => fn(db, b)))
    postTags('/dsh-star-curator/tags/add', (db, b) => TAGS.addTag(db, { repo_id: b.repo_id, tag: b.tag, actor: b.actor }))
    postTags('/dsh-star-curator/tags/remove', (db, b) => TAGS.removeTag(db, { repo_id: b.repo_id, tag: b.tag, actor: b.actor }))
    postTags('/dsh-star-curator/tags/rename', (db, b) => TAGS.renameTag(db, { from: b.from, to: b.to, actor: b.actor }))
    postTags('/dsh-star-curator/tags/merge', (db, b) => TAGS.mergeTags(db, { from: b.from, to: b.to, actor: b.actor }))
    // D8-18-10（诉求 5）：可调项写入（校验不过整批拒，不留半截设置）
    registerPost('/dsh-star-curator/settings', (body) => {
      const db = openWriteDb(dbPath)
      try {
        const patch = body && body.settings ? body.settings : body
        const out = SET.setSettings(db, patch || {})
        if (!out.ok) { const e = new Error((out.errors || []).join('; ')); e.code = 2; throw e }
        // 开关（含 devBorrowHint）改了立即生效：让钩子的开关缓存立刻失效
        if (borrowHook && borrowHook.remind) { try { borrowHook.remind.invalidateSettings() } catch (_) {} }
        return { ok: true, settings: out.settings, changed: out.changed || [] }
      } finally { try { db.close() } catch (e) {} }
    })
    const d = webServer.register({
      kind: 'exact',
      path: '/dsh-star-curator/list',
      handler: async (request, response) => {
        if (request.method !== 'GET') {
          response.writeHead(405, { allow: 'GET' })
          response.end()
          return
        }
        try {
          const body = readPanelData(dbPath)
          response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          response.end(JSON.stringify(body))
        } catch (error) {
          response.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
          response.end(JSON.stringify({ error: String((error && error.message) || error) }))
        }
      },
    })
    if (d) disposers.push(d)
  }
  try {
    const ws = ctx.get && ctx.get('webServer')
    if (ws && typeof ws.register === 'function') {
      mount(ws)
    } else if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer'], (hostCtx) => {
        const w = hostCtx && (hostCtx.webServer || (hostCtx.get && hostCtx.get('webServer')))
        mount(w)
      })
    }
  } catch (e) {
    console.warn('[' + NAME + '] route mount failed', (e && e.message) || e)
  }
  return () => {
    for (const d of disposers) {
      try { if (typeof d === 'function') d() } catch (e) {}
    }
  }
}

export { VERSION }
