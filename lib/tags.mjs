/**
 * dsh-star-curator — 用户标签（D8-15 · 7-E）。
 *
 * 定位：分类（category，单选，回答"放哪"）与标签（多选，回答"是什么/干什么用/什么场景"）**并存不合并**。
 * 存独立关系表 `repo_tags(repo_id, tag)`：为了能按标签反查、聚合计数、改名/合并批量重写。
 * 铁律：只写本地库、单事务、每次写落 `panel_edit_audit`（可撤销）；不改 GitHub。
 */

export const TAGS_MAX_PER_REPO = 8
export const TAG_MAX_LEN = 24

export class TagError extends Error {
  constructor(code, message) { super(message); this.code = code }
}

function tx(con, fn) {
  con.exec('BEGIN')
  try { const r = fn(); con.exec('COMMIT'); return r } catch (e) { try { con.exec('ROLLBACK') } catch (_) {} throw e }
}

/** 归一化：去控制字符/首尾空白、内部多空白压一个、限长。中文按字符算。 */
export function normalizeTag(s) {
  let t = String(s == null ? '' : s)
  t = t.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\ufeff]/g, '')
  t = t.replace(/\s+/g, ' ').trim()
  return t.slice(0, TAG_MAX_LEN)
}

function audit(con, op, rid, before, after, actor, batchId) {
  con.prepare(
    'INSERT INTO panel_edit_audit(field,repo_id,value,actor,op,batch_id,before_json,after_json) VALUES(?,?,?,?,?,?,?,?)'
  ).run('tag', rid, after == null ? null : String(after), actor || '维护者', op, batchId || null,
    before == null ? null : JSON.stringify(before), after == null ? null : JSON.stringify(after))
}

function assertRepo(con, rid) {
  if (!Number.isInteger(rid) || rid <= 0) throw new TagError(2, 'bad repo_id')
  const ex = con.prepare('SELECT repo_id FROM repo_facts WHERE repo_id=?').get(rid)
  if (!ex) throw new TagError(1, 'repo not found: ' + rid)
}

export function tagsOf(con, rid) {
  try {
    return con.prepare('SELECT tag FROM repo_tags WHERE repo_id=? ORDER BY tag').all(rid).map((r) => r.tag)
  } catch (_) { return [] }
}

/** 全量标签（给 /list：每仓 tags[] + 标签索引 tagIndex） */
export function allTags(con) {
  let rows = []
  try { rows = con.prepare('SELECT repo_id,tag FROM repo_tags ORDER BY tag').all() } catch (_) { rows = [] }
  const byRepo = {}
  const counts = new Map()
  for (const r of rows) {
    (byRepo[r.repo_id] || (byRepo[r.repo_id] = [])).push(r.tag)
    counts.set(r.tag, (counts.get(r.tag) || 0) + 1)
  }
  const tagIndex = Array.from(counts.entries())
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => (b.count - a.count) || a.tag.localeCompare(b.tag))
  return { byRepo, tagIndex }
}

export function addTag(con, { repo_id: rid, tag, actor }) {
  assertRepo(con, rid)
  const t = normalizeTag(tag)
  if (!t) throw new TagError(2, 'tag 不能为空')
  return tx(con, () => {
    const cur = tagsOf(con, rid)
    if (cur.includes(t)) return { ok: true, repo_id: rid, tag: t, tags: cur, noop: true }
    if (cur.length >= TAGS_MAX_PER_REPO) throw new TagError(2, '单仓标签上限 ' + TAGS_MAX_PER_REPO)
    con.prepare("INSERT INTO repo_tags(repo_id,tag,source) VALUES(?,?, 'user')").run(rid, t)
    audit(con, 'tag_add', rid, null, t, actor)
    return { ok: true, repo_id: rid, tag: t, tags: tagsOf(con, rid) }
  })
}

export function removeTag(con, { repo_id: rid, tag, actor }) {
  assertRepo(con, rid)
  const t = normalizeTag(tag)
  if (!t) throw new TagError(2, 'tag 不能为空')
  return tx(con, () => {
    const info = con.prepare('DELETE FROM repo_tags WHERE repo_id=? AND tag=?').run(rid, t)
    if (!info.changes) throw new TagError(1, '该仓没有这个标签：' + t)
    audit(con, 'tag_del', rid, t, null, actor)
    return { ok: true, repo_id: rid, tag: t, tags: tagsOf(con, rid) }
  })
}

function newBatchId() {
  return 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
}

/** 改名主体（不自己开事务：由 renameTag / mergeTags 外层事务包住） */
function renameTagInTx(con, a, b, actor, batchId) {
  const rows = con.prepare('SELECT repo_id FROM repo_tags WHERE tag=?').all(a)
  if (!rows.length) throw new TagError(1, '标签不存在：' + a)
  let changed = 0
  for (const r of rows) {
    const exists = con.prepare('SELECT 1 AS x FROM repo_tags WHERE repo_id=? AND tag=?').get(r.repo_id, b)
    con.prepare('DELETE FROM repo_tags WHERE repo_id=? AND tag=?').run(r.repo_id, a)
    if (!exists) {
      const cnt = con.prepare('SELECT COUNT(*) AS n FROM repo_tags WHERE repo_id=?').get(r.repo_id).n
      if (cnt < TAGS_MAX_PER_REPO) con.prepare("INSERT INTO repo_tags(repo_id,tag,source) VALUES(?,?, 'user')").run(r.repo_id, b)
    }
    audit(con, 'tag_rename', r.repo_id, a, b, actor, batchId)
    changed++
  }
  return { ok: true, from: a, to: b, changed, batch_id: batchId }
}

/** 改名（全库批量）：把所有 old 改成 new；若目标已存在则删旧留新（等价合并） */
export function renameTag(con, { from, to, actor }) {
  const a = normalizeTag(from)
  const b = normalizeTag(to)
  if (!a || !b) throw new TagError(2, 'from/to 不能为空')
  if (a === b) return { ok: true, from: a, to: b, changed: 0, batch_id: null }
  return tx(con, () => renameTagInTx(con, a, b, actor, newBatchId()))
}

/** 合并：多个来源标签合成一个目标标签（整批同一事务、同一 batch_id；任一来源不存在则整批不写） */
export function mergeTags(con, { from: list, to, actor }) {
  const b = normalizeTag(to)
  if (!b) throw new TagError(2, 'to 不能为空')
  const srcs = Array.from(new Set((Array.isArray(list) ? list : [list]).map(normalizeTag).filter(Boolean).filter((x) => x !== b)))
  if (!srcs.length) throw new TagError(2, '没有需要合并的标签')
  return tx(con, () => {
    const batchId = newBatchId()
    const out = []
    for (const s of srcs) out.push(renameTagInTx(con, s, b, actor, batchId))
    return { ok: true, to: b, batch_id: batchId, merged: out.map((r) => ({ from: r.from, changed: r.changed })) }
  })
}
