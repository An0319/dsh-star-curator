/**
 * dsh-star-curator — 建议写操作（宿主半，D8-11-4）。
 *
 * 与 Python `D8 星策/suggest_unstar.py` 四态语义保持一致：
 *   proposed → agreed / postponed / kept（withdraw 归入 kept）
 * 每次状态变更在**同一 SQLite 事务**内双写：
 *   ① unstar_suggestions 状态行；② unstar_audit 审计行（无审计即回滚）。
 * 不联网、不碰 GitHub；真正的取消星标由后续执行步负责。
 */
export const OPEN_STATUSES = ['proposed', 'agreed', 'postponed']
export const STATUSES = ['proposed', 'agreed', 'postponed', 'kept', 'resolved']
export const REASON_MAX = 500
const REPO_RE = /^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/

export class SuggestError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

export function sanitizeText(s) {
  let t = String(s == null ? '' : s)
  t = t.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
  t = t.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
  t = t.replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
  return t.trim().slice(0, REASON_MAX)
}

export function isSafeFullName(n) {
  return typeof n === 'string' && REPO_RE.test(n) && !n.includes('..')
}

export function ensureAudit(con) {
  con.exec(
    'CREATE TABLE IF NOT EXISTS unstar_audit (' +
      'id INTEGER PRIMARY KEY AUTOINCREMENT, suggestion_id INTEGER, full_name TEXT, ' +
      'action TEXT NOT NULL, from_status TEXT, to_status TEXT, actor TEXT, ' +
      "at TEXT NOT NULL DEFAULT (datetime('now')))"
  )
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

function audit(con, sid, full, action, from, to, actor) {
  con
    .prepare(
      'INSERT INTO unstar_audit(suggestion_id,full_name,action,from_status,to_status,actor) ' +
        'VALUES(?,?,?,?,?,?)'
    )
    .run(sid, full, action, from, to, actor || 'AI')
}

function repoIdOf(con, full) {
  const r =
    con.prepare('SELECT repo_id FROM repo_facts WHERE full_name=?').get(full) ||
    con.prepare('SELECT repo_id FROM owned_facts WHERE full_name=?').get(full)
  return r ? r.repo_id : null
}

export function open(con, fullName, reason, actor = 'AI') {
  if (!isSafeFullName(fullName)) throw new SuggestError(2, '非法仓库名：' + fullName)
  const r = sanitizeText(reason)
  if (!r) throw new SuggestError(2, 'reason 必填且不能为空')
  const rid = repoIdOf(con, fullName)
  if (rid == null) throw new SuggestError(1, '仓库不存在于库中：' + fullName)
  ensureAudit(con)
  return tx(con, () => {
    const exist = con
      .prepare(
        'SELECT id,status FROM unstar_suggestions WHERE repo_id=? AND status IN (' +
          OPEN_STATUSES.map(() => '?').join(',') + ')'
      )
      .get(rid, ...OPEN_STATUSES)
    if (exist) throw new SuggestError(3, '该仓已有未结建议 id=' + exist.id)
    const info = con
      .prepare(
        "INSERT INTO unstar_suggestions(repo_id,full_name,reason,status,actor) VALUES(?,?,?, 'proposed', ?)"
      )
      .run(rid, fullName, r, actor)
    const id = Number(info.lastInsertRowid)
    audit(con, id, fullName, 'open', null, 'proposed', actor)
    return { ok: true, id, repo_id: rid, full_name: fullName, status: 'proposed', reason: r }
  })
}

const ACTION_TO = { agree: 'agreed', postpone: 'postponed', keep: 'kept', withdraw: 'kept' }

export function act(con, { id = null, fullName = null }, action) {
  if (!(action in ACTION_TO)) throw new SuggestError(2, '未知动作：' + action)
  ensureAudit(con)
  return tx(con, () => {
    let row
    if (id != null) row = con.prepare('SELECT id,full_name,status FROM unstar_suggestions WHERE id=?').get(id)
    else {
      if (!isSafeFullName(fullName)) throw new SuggestError(2, '需要合法 repo 或 id')
      row = con
        .prepare(
          'SELECT id,full_name,status FROM unstar_suggestions WHERE full_name=? AND status IN (' +
            OPEN_STATUSES.map(() => '?').join(',') + ') ORDER BY id DESC'
        )
        .get(fullName, ...OPEN_STATUSES)
    }
    if (!row) throw new SuggestError(1, '没有可操作的建议')
    if (!OPEN_STATUSES.includes(row.status)) throw new SuggestError(4, '该建议已结案：' + row.status)
    const to = ACTION_TO[action]
    con
      .prepare("UPDATE unstar_suggestions SET status=?, updated_at=datetime('now') WHERE id=?")
      .run(to, row.id)
    audit(con, row.id, row.full_name, action, row.status, to, 'AI')
    return { ok: true, id: row.id, status: to }
  })
}

export function list(con) {
  return con
    .prepare('SELECT id,repo_id,full_name,reason,status,actor,created_at,updated_at,resolved_at FROM unstar_suggestions ORDER BY id')
    .all()
}
