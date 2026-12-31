/**
 * dsh-star-curator — 面板写操作（宿主半，D8-14 · 7-A）。
 *
 * 设计铁律：
 *   ① 只写**本地 SQLite**，绝不调用 GitHub（零写红线）。
 *   ② 每次写 = 单事务内「改数据 + 落审计」，审计不成对则整体回滚。
 *   ③ 审计记录 before/after → 撤销 = 按审计反向恢复（不物理删数据）。
 *   ④ 批量 = 先全量校验（全部 repo_id 存在、值合法）再写，任一失败全回滚。
 *
 * 与 Python 侧语义保持一致（value_level: high/mid/low/undecided；review_status: pending/confirmed）。
 */

export const REVIEW_STATUSES = ['pending', 'confirmed']
/** repo_reviews 全量状态（含建议取消，但不允许面板直接设成它） */
export const DB_REVIEW_STATUSES = ['pending', 'confirmed', 'suggest_unstar']
export const VALUE_LEVELS = ['high', 'mid', 'low', 'undecided']
export const VALUE_LABEL = { high: '高', mid: '中', low: '低', undecided: '待定' }
export const STATUS_LABEL = { pending: '待确认', confirmed: '已确认' }
export const NOTE_MAX = 2000
/** D8-20-2：意图是一句话，不是小作文——30 字上限逼着说清"用来干什么"，而不是复述仓库简介 */
export const INTENT_MAX = 30
export const BATCH_MAX = 500
/**
 * 审计展示/撤销窗口（最近 500 条）与撤销窗口（小时）。
 * v0.4.21 维护者判决（2026-12-26）：审计不再「满了就悄悄删最旧的」——账本不自动撕页，
 * 表里全部保留（每行几百字节，体积可控）；AUDIT_KEEP 只表示界面/撤销看最近多少条。
 */
export const AUDIT_KEEP = 500
export const UNDO_WINDOW_HOURS = 24

export class EditError extends Error {
  constructor(code, message) { super(message); this.code = code }
}

function tx(con, fn) {
  con.exec('BEGIN')
  try {
    const r = fn()
    con.exec('COMMIT')
    return r
  } catch (e) {
    try { con.exec('ROLLBACK') } catch (_) {}
    throw e
  }
}

function j(v) {
  try { return JSON.stringify(v == null ? null : v) } catch (_) { return null }
}

function cleanText(s, max) {
  let t = String(s == null ? '' : s)
  t = t.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
  t = t.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
  t = t.replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
  return t.trim().slice(0, max)
}

function assertRepoId(rid) {
  if (!Number.isInteger(rid) || rid <= 0) throw new EditError(2, 'bad repo_id')
}

/** 面板字段 → repo_facts/repo_reviews 里的真实列名（审计 before/after 都用它取值） */
const FACT_KEY = { category: 'category', note: 'user_note', intent: 'intent', focus: 'focus', value: 'value_level', status: 'review_status' }
function factKey(field) { return FACT_KEY[field] || field }

/** 读当前事实（写前镜像，用于 before_json 与撤销） */
function currentFact(con, rid) {
  let f
  try {
    f = con.prepare('SELECT repo_id,category,value_level,user_note,intent,focus FROM repo_facts WHERE repo_id=?').get(rid)
  } catch (_) {
    // v13 及更旧库没有 focus 列：按 0 处理，绝不因为缺列整体失败
    try {
      f = con.prepare('SELECT repo_id,category,value_level,user_note,intent FROM repo_facts WHERE repo_id=?').get(rid)
      if (f) f.focus = 0
    } catch (_2) {
      // v9 及更旧库没有 intent 列：撤销 intent 时按空处理，绝不因为缺列整体失败
      f = con.prepare('SELECT repo_id,category,value_level,user_note FROM repo_facts WHERE repo_id=?').get(rid)
      if (f) { f.intent = null; f.focus = 0 }
    }
  }
  if (!f) throw new EditError(1, 'repo not found: ' + rid)
  let status = 'pending'
  try {
    const r = con.prepare('SELECT review_status FROM repo_reviews WHERE repo_id=?').get(rid)
    if (r && DB_REVIEW_STATUSES.includes(r.review_status)) status = r.review_status
  } catch (_) {}
  return { repo_id: rid, category: f.category, value_level: f.value_level, user_note: f.user_note, intent: f.intent == null ? null : f.intent, focus: Number(f.focus) === 1 ? 1 : 0, review_status: status }
}

/** 落一条审计（必须在调用方事务内） */
function audit(con, { op, field, rid, before, after, actor, batchId, ref }) {
  con.prepare(
    'INSERT INTO panel_edit_audit(field,repo_id,value,actor,op,batch_id,before_json,after_json) VALUES(?,?,?,?,?,?,?,?)'
  ).run(
    field, rid,
    ref != null ? String(ref) : (after == null ? null : String(typeof after === 'object' ? j(after) : after)),
    actor || '维护者', op || field, batchId || null, j(before), j(after),
  )
}

/** 撤销窗口内（默认 24h）才算可撤销 */
const UNDO_WINDOW_SQL = "ts >= datetime('now','-" + UNDO_WINDOW_HOURS + " hours')"

/** 已被撤销过的审计行 id（undo 行的 value 列存被撤行 id） */
function undoneRefs(con) {
  const s = new Set()
  try {
    const rows = con.prepare("SELECT value FROM panel_edit_audit WHERE COALESCE(op,field)='undo' AND value IS NOT NULL").all()
    for (const r of rows) {
      const n = Number(r.value)
      if (Number.isInteger(n) && n > 0) s.add(n)
    }
  } catch (_) {}
  return s
}

/** 整批是否已被撤销过（任一同批行被撤即视为已撤） */
function batchUndone(con, batchId, done) {
  if (!batchId) return false
  try {
    const sibs = con.prepare('SELECT id FROM panel_edit_audit WHERE batch_id=?').all(batchId)
    return sibs.some((s) => done.has(s.id))
  } catch (_) { return false }
}

/**
 * 挑出「最新一条真正可撤销的写」。
 * 已撤过的单条 / 已撤过的整批必须跳过，否则撤销会重复回滚同一条（红队用例2抓到）。
 */
function pickUndoable(con, exclude) {
  const done = undoneRefs(con)
  const cands = con.prepare(
    "SELECT * FROM panel_edit_audit WHERE COALESCE(op,field) NOT IN ('undo','unstar','import','import_undo','mute','unmute') AND " + UNDO_WINDOW_SQL + ' ORDER BY id DESC LIMIT 500'
  ).all()
  for (const c of cands) {
    if (exclude && c.id === exclude) continue
    // 标签改动（tag_add/tag_del/tag_rename）不走 /undo 回滚：别让「撤销最近一次」误抓标签行
    if (String(c.op || c.field || '').startsWith('tag_')) continue
    if (done.has(c.id)) continue
    if (batchUndone(con, c.batch_id, done)) continue
    return c
  }
  return null
}

/** 应用一条变更（不提交事务） */
function applyChange(con, rid, field, value) {
  if (field === 'category') {
    con.prepare("UPDATE repo_facts SET category=?, updated_at=datetime('now') WHERE repo_id=?").run(value, rid)
  } else if (field === 'note') {
    con.prepare("UPDATE repo_facts SET user_note=?, note_updated_at=datetime('now'), updated_at=datetime('now') WHERE repo_id=?").run(value, rid)
  } else if (field === 'intent') {
    try {
      con.prepare("UPDATE repo_facts SET intent=?, updated_at=datetime('now') WHERE repo_id=?").run(value, rid)
    } catch (e) {
      // v9 库没有 intent 列：给出可执行的下一步，而不是一句 SQL logic error
      if (/no such column/i.test(String((e && e.message) || e))) {
        throw new EditError(3, '库还是旧版本（缺 intent 列）：先运行 migrate.py up 升到 v11（包内或工作区 D8 星策/migrate.py）')
      }
      throw e
    }
  } else if (field === 'focus') {
    try {
      con.prepare("UPDATE repo_facts SET focus=?, updated_at=datetime('now') WHERE repo_id=?").run(value, rid)
    } catch (e) {
      if (/no such column/i.test(String((e && e.message) || e))) {
        throw new EditError(3, '库还是旧版本（缺 focus 列）：先运行 migrate.py up 升到 v14（包内或工作区 D8 星策/migrate.py）')
      }
      throw e
    }
  } else if (field === 'value') {
    con.prepare("UPDATE repo_facts SET value_level=?, updated_at=datetime('now') WHERE repo_id=?").run(value, rid)
  } else if (field === 'status') {
    con.prepare("INSERT OR IGNORE INTO repo_reviews(repo_id,review,review_status) VALUES(?,?,?)").run(rid, null, 'pending')
    con.prepare("UPDATE repo_reviews SET review_status=?, updated_at=datetime('now') WHERE repo_id=?").run(value, rid)
  } else {
    throw new EditError(2, 'unknown field: ' + field)
  }
}

function validate(field, value) {
  if (field === 'category') {
    return { v: String(value == null ? '' : value), ok: ['idea', '插件', 'MCP', '学习', '工具', '待评定'].includes(String(value)) }
  }
  if (field === 'status') return { v: String(value), ok: REVIEW_STATUSES.includes(String(value)) }
  if (field === 'value') return { v: String(value), ok: VALUE_LEVELS.includes(String(value)) }
  if (field === 'note') {
    const t = cleanText(value, NOTE_MAX + 1)
    if (t.length > NOTE_MAX) throw new EditError(2, 'note too long')
    return { v: t || null, ok: true }
  }
  if (field === 'focus') {
    // 重点关注：本地开关，只认 0/1（也认 true/false / '1' / '0'）
    const on = (value === true || value === 1 || value === '1' || value === 'true') ? 1
      : (value === false || value === 0 || value === '0' || value === 'false') ? 0 : null
    return { v: on, ok: on != null }
  }
  if (field === 'intent') {
    // 意图是一行话：换行/制表一律折成空格（备注保留换行，意图不留）
    const t = cleanText(value, INTENT_MAX + 1).replace(/\s+/g, ' ')
    if (t.length > INTENT_MAX) throw new EditError(2, 'intent too long（最多 ' + INTENT_MAX + ' 字）')
    return { v: t || null, ok: true }
  }
  return { v: String(value), ok: false }
}

/** 单条写：status / value / category / note */
export function setField(con, { repo_id: rid, field, value, actor }) {
  assertRepoId(rid)
  const { v, ok } = validate(field, value)
  if (!ok) throw new EditError(2, 'bad ' + field)
  return tx(con, () => {
    const before = currentFact(con, rid)
    applyChange(con, rid, field, v)
    audit(con, { op: field, field, rid, before: before[factKey(field)], after: v, actor })
    return { ok: true, repo_id: rid, field, value: v }
  })
}

/**
 * 批量写：op='set_category' | 'set_status'，repo_ids[]
 * 先全量校验再写；任一不合法 → 400 且零写入（原子）。
 */
export function batchSet(con, { op, repo_ids: ids, value, actor, confirm }) {
  if (confirm !== true) throw new EditError(2, 'batch 需要 confirm:true（二次确认）')
  const field = op === 'set_category' ? 'category' : op === 'set_status' ? 'status' : null
  if (!field) throw new EditError(2, 'bad batch op: ' + op)
  if (!Array.isArray(ids) || !ids.length) throw new EditError(2, 'repo_ids 不能为空')
  if (ids.length > BATCH_MAX) throw new EditError(2, '批量上限 ' + BATCH_MAX)
  const uniq = Array.from(new Set(ids.map((n) => Number(n))))
  for (const rid of uniq) if (!Number.isInteger(rid) || rid <= 0) throw new EditError(2, 'bad repo_id: ' + rid)
  const { v, ok } = validate(field, value)
  if (!ok) throw new EditError(2, 'bad ' + field)

  const batchId = 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  return tx(con, () => {
    // 全量校验：所有 repo 必须存在（缺一即整体拒绝）
    const missing = []
    for (const rid of uniq) {
      const ex = con.prepare('SELECT repo_id FROM repo_facts WHERE repo_id=?').get(rid)
      if (!ex) missing.push(rid)
    }
    if (missing.length) throw new EditError(1, 'repo not found: ' + missing.join(','))
    const befores = uniq.map((rid) => ({ rid, before: currentFact(con, rid) }))
    for (const { rid, before } of befores) {
      applyChange(con, rid, field, v)
      audit(con, { op: 'batch_' + field, field: 'batch_' + field, rid, before: before[factKey(field)], after: v, actor, batchId })
    }
    return { ok: true, op, field, value: v, count: uniq.length, batch_id: batchId, repo_ids: uniq }
  })
}

/** 审计时间戳是否仍在撤销窗口内（与 pickUndoable 同一口径，M2：指定 audit_id 也必须过窗） */
function inUndoWindow(con, ts) {
  try {
    const r = con.prepare("SELECT (? >= datetime('now','-" + UNDO_WINDOW_HOURS + " hours')) AS ok").get(ts)
    return !!(r && Number(r.ok) === 1)
  } catch (_) { return false }
}

/** 面板字段名（value/note）↔ 导入字段名（value_level/user_note）统一比较口径 */
const AUDIT_FIELD_ALIAS = { value: 'value_level', note: 'user_note' }
function normAuditField(f) {
  const s = String(f || '').replace(/^batch_/, '')
  return AUDIT_FIELD_ALIAS[s] || s
}

/** M2：该审计行之后同一仓库同一字段是否还有更新的写（有则不能直接撤销，免得盖掉后来的改动） */
function laterEditId(con, row) {
  const field = normAuditField(row.op || row.field)
  const rows = con.prepare('SELECT id, field, op FROM panel_edit_audit WHERE repo_id=? AND id>? ORDER BY id ASC').all(row.repo_id, row.id)
  for (const r of rows) {
    const op = String(r.op || r.field || '')
    if (op === 'undo' || op === 'unstar' || op === 'import_undo' || op === 'mute' || op === 'unmute') continue
    const f = normAuditField(op === 'import' ? String(r.field || '') : op)
    if (f === field) return r.id
  }
  return null
}

/**
 * 撤销：按审计反向恢复。默认撤销「最近一条可撤销的写」（单条或整批）。
 * 撤销本身也落一条审计（op='undo'，before=当前值，after=恢复值）。
 * M2：窗口（24h）与「之后同字段是否又被改过」统一在入口校验——指定 audit_id 也不能绕窗。
 */
export function undo(con, { audit_id, actor } = {}) {
  return tx(con, () => {
    let row
    if (audit_id != null) {
      row = con.prepare('SELECT * FROM panel_edit_audit WHERE id=?').get(audit_id)
      if (!row) throw new EditError(1, 'audit not found: ' + audit_id)
      if (row.op === 'undo') throw new EditError(2, '不能撤销一次撤销')
      if (row.op === 'unstar') throw new EditError(2, '取消星标是 GitHub 上的既成事实，不能从面板撤销')
      if (row.op === 'import') throw new EditError(2, '这是 CSV 导入写下的记录：请在导入结果里用「撤销本次导入」（7 天内整批撤）')
      if (row.op === 'import_undo') throw new EditError(2, '这是整批导入的撤销记录，不能再撤销')
      if (row.op === 'mute' || row.op === 'unmute') throw new EditError(2, '「忽略这次」不是数据改动，不能撤销（有新变化会再提醒）')
      if (String(row.op || '').startsWith('tag_')) throw new EditError(2, '标签改动不走这里撤销：在标签面板里重新添加/移除即可')
      const done0 = undoneRefs(con)
      if (done0.has(row.id) || batchUndone(con, row.batch_id, done0)) throw new EditError(2, '该操作已被撤销过')
    } else {
      row = pickUndoable(con)
      if (!row) throw new EditError(1, '没有可撤销的操作')
    }
    // 整批撤销：找同 batch_id 的全部审计行，按 id 倒序逐条回滚
    const rows = row.batch_id
      ? con.prepare('SELECT * FROM panel_edit_audit WHERE batch_id=? ORDER BY id DESC').all(row.batch_id)
      : [row]
    for (const r of rows) {
      if (r.op === 'undo' || r.op === 'unstar') continue
      if (!inUndoWindow(con, r.ts)) throw new EditError(4, '已超过 ' + UNDO_WINDOW_HOURS + ' 小时撤销窗口，不能撤销（审计 #' + r.id + '）')
      const later = laterEditId(con, r)
      if (later != null) throw new EditError(4, '该操作之后同一字段又有新改动（审计 #' + later + '），不能直接撤销')
    }
    const done = undoneRefs(con)
    const restored = []
    for (const r of rows) {
      if (r.op === 'undo') continue
      if (done.has(r.id)) continue
      const field = String(r.op || r.field).replace(/^batch_/, '')
      const cur = currentFact(con, r.repo_id)
      const curVal = field === 'status' ? cur.review_status : field === 'note' ? cur.user_note : cur[field]
      // 历史坏审计（before_json 整列为 NULL，如旧 /note 路由写的行）没有快照可回滚：
      // 一律跳过，绝不清空备注或写坏数据（'null' 字符串是合法快照=原值为空，不算坏行）。
      if (r.before_json == null) { audit(con, { op: 'undo', field: 'undo', rid: r.repo_id, before: curVal, after: null, actor, batchId: r.batch_id, ref: r.id }); continue }
      let before = null
      try { before = JSON.parse(r.before_json) } catch (_) { before = null }
      if (before == null && field !== 'note') { audit(con, { op: 'undo', field: 'undo', rid: r.repo_id, before: curVal, after: before, actor, batchId: r.batch_id, ref: r.id }); continue }
      applyChange(con, r.repo_id, field, before)
      audit(con, { op: 'undo', field: 'undo', rid: r.repo_id, before: curVal, after: before, actor, batchId: r.batch_id, ref: r.id })
      restored.push({ repo_id: r.repo_id, field, from: curVal, to: before })
    }
    return { ok: true, undone_audit_id: row.id, batch_id: row.batch_id || null, count: restored.length, restored }
  })
}

/** 最近可撤销信息（给 UI 显示「可撤销：改了 X」） */
export function lastUndoable(con) {
  try {
    const r = pickUndoable(con)
    if (!r) return null
    return { id: r.id, ts: r.ts, field: r.field, repo_id: r.repo_id, op: r.op, batch_id: r.batch_id }
  } catch (_) { return null }
}

export function recentAudit(con, limit = 10) {
  try {
    return con.prepare('SELECT id,ts,field,repo_id,value,actor,op,batch_id FROM panel_edit_audit ORDER BY id DESC LIMIT ?').all(limit)
  } catch (_) { return [] }
}
