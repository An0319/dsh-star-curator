/**
 * dsh-star-curator — CSV 二次导入（方案 11 第一批，v0.4.21）。
 *
 * 纯本地：解析 CSV → 预览（一行都不写库）→ 用户逐条选冲突动作后写入（单事务 + 审计 op='import' + 写前备份）
 * → 整批撤销（7 天内，按 batch_id）。
 *
 * 口径（维护者 2026-12-26 判决）：
 *   · 冲突不设默认动作：每条冲突必须由用户选「跳过 / 覆盖 / 保留两者」；界面上的「全部应用」= 把同一选择套到其余冲突
 *   · 新导出：repo_id 放第一列，标签用 `|` 分隔；导入端 `|` 和空白分隔都认（手改 CSV 用空格也认）
 *   · 空值 = 不动该字段；要清空写 `__CLEAR__`（备注 / 标签）
 *   · 库里是空值（分类=待评定、价值级=undecided、状态=pending、备注空、无标签）→ 直接补上，不算冲突
 *   · 匹配：repo_id 优先 → full_name（不分大小写）兜底；都对不上 → 未匹配，不新建仓库
 *   · 幂等：同一文件再导一次 0 变更；整批撤销窗口 7 天
 */

export const IMPORT_UNDO_DAYS = 7
export const CLEAR_TOKEN = '__CLEAR__'
export const CATEGORIES = ['idea', '插件', 'MCP', '学习', '工具', '待评定']
export const VALUE_LEVELS = ['high', 'mid', 'low', 'undecided']
export const STATUSES = ['pending', 'confirmed']
export const TAGS_MAX_PER_REPO = 8
export const TAG_MAX_LEN = 24
export const NOTE_MAX = 2000

export const FIELD_LABEL = { category: '分类', value_level: '价值级', status: '评定状态', user_note: '备注', tags: '标签', focus: '重点关注' }
export const IMPORT_FIELDS = ['category', 'value_level', 'status', 'user_note', 'tags', 'focus']

const VALUE_ALIAS = { 高: 'high', 中: 'mid', 低: 'low', 待定: 'undecided', 待评定: 'undecided' }
const STATUS_ALIAS = { 待确认: 'pending', 已确认: 'confirmed' }
// v14：重点关注（0/1）——导出写 1/0；手改 CSV 写 是/否、true/false 也认
const FOCUS_ALIAS = { '1': 1, '是': 1, true: 1, yes: 1, y: 1, '重点关注': 1, '0': 0, '否': 0, false: 0, no: 0, n: 0, '取消': 0 }

export class ImportError extends Error {
  constructor(code, message) { super(message); this.code = code }
}

/** 导出端防公式注入加的前导单引号（'= / '+ / '- / '@ / TAB / CR）在这里去掉：导出→导入回程无损 */
function unguardCsvText(s) {
  const t = String(s == null ? '' : s)
  return /^'[=+\-@\t\r]/.test(t) ? t.slice(1) : t
}

function cleanText(s, max) {
  let t = String(s == null ? '' : s)
  t = t.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
  t = t.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
  t = t.replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
  return t.trim().slice(0, max)
}

function normTag(s) {
  let t = String(s == null ? '' : s)
  t = t.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\ufeff]/g, '')
  t = t.replace(/\s+/g, ' ').trim()
  return t
}

/** 标签串 → 数组：有 `|`（或全角｜）按它切；否则按空白 / 逗号 / 顿号 / 分号切 */
export function splitTags(raw) {
  const s = String(raw == null ? '' : raw).trim()
  if (!s) return []
  const parts = /[|｜]/.test(s) ? s.split(/[|｜]/) : s.split(/[\s,，、;；]+/)
  const out = []
  for (const p of parts) {
    const t = normTag(p)
    if (!t) continue
    if (!out.includes(t)) out.push(t)
  }
  return out
}

function sameSet(a, b) {
  const x = Array.from(new Set(a || [])).sort()
  const y = Array.from(new Set(b || [])).sort()
  return x.length === y.length && x.every((v, i) => v === y[i])
}

/**
 * 解析 CSV 文本。支持引号、"" 转义、CRLF/LF、BOM、# 注释行；未知列忽略。
 * 结构性错误（引号没闭合 / 缺定位列）整文件拒收，不半截解析。
 * @returns {{ok:boolean, error?:string, header:string[], rows:Array<{line:number, values:Object}>}}
 */
export function parseCsv(text) {
  const src = String(text == null ? '' : text).replace(/^\uFEFF/, '')
  const recs = []
  let cur = [], cell = '', inQ = false, line = 1, recLine = 1, i = 0, any = false
  const n = src.length
  while (i < n) {
    const ch = src[i]
    if (inQ) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cell += '"'; i += 2; continue }
        inQ = false; i++; continue
      }
      if (ch === '\n') line++
      cell += ch; i++; continue
    }
    if (ch === '"') { inQ = true; any = true; i++; continue }
    if (ch === ',') { cur.push(cell); cell = ''; any = true; i++; continue }
    if (ch === '\r') { i++; continue }
    if (ch === '\n') {
      cur.push(cell)
      if (any || cur.some((x) => x !== '')) recs.push({ line: recLine, cells: cur })
      cur = []; cell = ''; any = false; line++; recLine = line; i++; continue
    }
    cell += ch; any = true; i++
  }
  if (inQ) return { ok: false, error: '第 ' + recLine + ' 行引号没闭合（CSV 坏了，整个文件不导入）', header: [], rows: [] }
  if (cell !== '' || cur.length) {
    cur.push(cell)
    if (any || cur.some((x) => x !== '')) recs.push({ line: recLine, cells: cur })
  }
  // AI 输出常带 ``` 围栏或「好的，下面是…」开场白：围栏行（单格且以 ``` 开头）直接丢；
  // 若前 6 条里出现表头（含 repo_id 或 full_name 的那一行），它前面的说明行也忽略（不半截解析、不整文件拒收）。
  const noFence = recs.filter((r) => !(r.cells.length === 1 && /^\s*```/.test(String(r.cells[0] == null ? '' : r.cells[0]))))
  let start = 0
  for (let k = 0; k < Math.min(6, noFence.length); k++) {
    const cells = noFence[k].cells.map((x) => String(x == null ? '' : x).trim().toLowerCase())
    if (cells.includes('repo_id') || cells.includes('full_name')) { start = k; break }
  }
  const usable = noFence.slice(start).filter((r) => !String(r.cells[0] == null ? '' : r.cells[0]).trim().startsWith('#'))
  if (!usable.length) return { ok: false, error: '文件是空的（没有表头）', header: [], rows: [] }
  const rawHead = usable[0].cells.map((h) => String(h == null ? '' : h).trim().toLowerCase())
  const alias = { note: 'user_note', notes: 'user_note', 备注: 'user_note', 分类: 'category', 标签: 'tags', 状态: 'status', 价值级: 'value_level', 仓库名: 'full_name', 重点关注: 'focus', 关注: 'focus' }
  const header = rawHead.map((h) => alias[h] || h)
  const idx = {}
  header.forEach((h, k) => { if (h && idx[h] === undefined) idx[h] = k })
  if (idx.repo_id === undefined && idx.full_name === undefined) {
    return { ok: false, error: '缺 repo_id 和 full_name 列（至少要有其中一列，才能知道这一行是哪个仓库）', header, rows: [] }
  }
  const rows = []
  for (const r of usable.slice(1)) {
    const values = {}
    for (const f of ['repo_id', 'full_name', 'category', 'value_level', 'status', 'tags', 'user_note', 'focus']) {
      const k = idx[f]
      values[f] = k === undefined ? null : String(r.cells[k] == null ? '' : r.cells[k])
    }
    rows.push({ line: r.line, values })
  }
  return { ok: true, header, rows }
}

function mapValueLevel(raw) {
  const s = String(raw == null ? '' : raw).trim()
  if (VALUE_LEVELS.includes(s)) return s
  return VALUE_ALIAS[s] || null
}

function mapStatus(raw) {
  const s = String(raw == null ? '' : raw).trim()
  if (STATUSES.includes(s)) return s
  return STATUS_ALIAS[s] || null
}

function mapFocus(raw) {
  const s = String(raw == null ? '' : raw).trim().toLowerCase()
  return Object.prototype.hasOwnProperty.call(FOCUS_ALIAS, s) ? FOCUS_ALIAS[s] : null
}

function readCurrent(con, rid) {
  let f
  try {
    f = con.prepare('SELECT repo_id,full_name,category,value_level,user_note,focus FROM repo_facts WHERE repo_id=?').get(rid)
  } catch (_) {
    // v13 及更旧库没有 focus 列：按 0 处理（缺列不整体失败）
    f = con.prepare('SELECT repo_id,full_name,category,value_level,user_note FROM repo_facts WHERE repo_id=?').get(rid)
    if (f) f.focus = 0
  }
  let st = 'pending'
  try {
    const r = con.prepare('SELECT review_status FROM repo_reviews WHERE repo_id=?').get(rid)
    if (r && r.review_status) st = String(r.review_status)
  } catch (_) {}
  let tags = []
  try { tags = con.prepare('SELECT tag FROM repo_tags WHERE repo_id=? ORDER BY tag').all(rid).map((x) => x.tag) } catch (_) { tags = [] }
  return {
    repo_id: f.repo_id,
    full_name: f.full_name,
    category: f.category || '',
    value_level: f.value_level || '',
    status: st,
    user_note: f.user_note == null ? '' : String(f.user_note),
    tags: tags,
    focus: Number(f.focus) === 1 ? 1 : 0,
  }
}

function isEmptyField(field, cur) {
  if (field === 'category') return !cur.category || cur.category === '待评定'
  if (field === 'value_level') return !cur.value_level || cur.value_level === 'undecided'
  if (field === 'status') return cur.status === 'pending'
  if (field === 'user_note') return cur.user_note === ''
  if (field === 'tags') return cur.tags.length === 0
  if (field === 'focus') return cur.focus !== 1
  return false
}

/**
 * 预览：读 CSV，算出「直接补空 / 冲突 / 没变化 / 未匹配 / 有问题」——一行都不写库。
 */
export function planImport(con, csvText) {
  const p = parseCsv(csvText)
  if (!p.ok) throw new ImportError(2, p.error)
  const byId = con.prepare('SELECT repo_id,full_name FROM repo_facts WHERE repo_id=?')
  const byName = con.prepare('SELECT repo_id,full_name FROM repo_facts WHERE lower(full_name)=lower(?)')
  const fills = []
  const conflicts = []
  const unmatched = []
  const invalid = []
  const unchangedRepos = new Set()
  const matchedRepos = new Set()
  let unchangedRows = 0

  for (const r of p.rows) {
    const v = r.values
    const ridRaw = v.repo_id == null ? '' : String(v.repo_id).trim()
    const nameRaw = v.full_name == null ? '' : String(v.full_name).trim()
    let hit = null
    if (ridRaw !== '') {
      const rid = Number(ridRaw)
      if (!Number.isInteger(rid) || rid <= 0) { invalid.push({ line: r.line, repo_id: ridRaw, full_name: nameRaw, reason: 'repo_id 不是正整数' }); continue }
      hit = byId.get(rid)
      if (!hit) { unmatched.push({ line: r.line, repo_id: ridRaw, full_name: nameRaw, reason: '库里没有这个 repo_id' }); continue }
    } else if (nameRaw !== '') {
      hit = byName.get(nameRaw)
      if (!hit) { unmatched.push({ line: r.line, repo_id: '', full_name: nameRaw, reason: '库里没有这个仓库名' }); continue }
    } else {
      invalid.push({ line: r.line, repo_id: '', full_name: '', reason: '这一行缺 repo_id 和 full_name' }); continue
    }
    const rid = Number(hit.repo_id)
    const cur = readCurrent(con, rid)
    const errs = []
    const changes = []
    const add = (field, to, current) => {
      if (isEmptyField(field, cur)) fills.push({ repo_id: rid, full_name: hit.full_name, field: field, current: current, incoming: to })
      else conflicts.push({ key: rid + ':' + field, repo_id: rid, full_name: hit.full_name, field: field, label: FIELD_LABEL[field], current: current, incoming: to, mergeable: field === 'user_note' || field === 'tags' })
    }

    // 分类
    if (v.category != null && v.category.trim() !== '') {
      const s = v.category.trim()
      if (s === CLEAR_TOKEN) errs.push('分类不能清空（必填，至少是「待评定」）')
      else if (!CATEGORIES.includes(s)) errs.push('分类不认识：' + s + '（可选：' + CATEGORIES.join(' / ') + '）')
      else if (s !== cur.category) changes.push(['category', s, cur.category])
    }
    // 价值级
    if (v.value_level != null && v.value_level.trim() !== '') {
      const s = v.value_level.trim()
      const m = s === CLEAR_TOKEN ? null : mapValueLevel(s)
      if (s === CLEAR_TOKEN) errs.push('价值级不能清空（可选：' + VALUE_LEVELS.join(' / ') + '）')
      else if (!m) errs.push('价值级不认识：' + s + '（可选：' + VALUE_LEVELS.join(' / ') + '）')
      else if (m !== cur.value_level) changes.push(['value_level', m, cur.value_level])
    }
    // 评定状态
    if (v.status != null && v.status.trim() !== '') {
      const s = v.status.trim()
      const m = s === CLEAR_TOKEN ? null : mapStatus(s)
      if (s === CLEAR_TOKEN) errs.push('评定状态不能清空（可选：pending / confirmed）')
      else if (!m) errs.push('评定状态不认识：' + s + '（可选：pending / confirmed，或 待确认 / 已确认）')
      else if (m !== cur.status) changes.push(['status', m, cur.status])
    }
    // 备注
    if (v.user_note != null && v.user_note !== '') {
      const raw = unguardCsvText(v.user_note)
      if (raw.trim() === CLEAR_TOKEN) {
        if (cur.user_note !== '') changes.push(['user_note', null, cur.user_note])
      } else {
        const t = cleanText(raw, NOTE_MAX + 1)
        if (t.length > NOTE_MAX) errs.push('备注太长（上限 ' + NOTE_MAX + ' 字）')
        else if (t !== cur.user_note) changes.push(['user_note', t === '' ? null : t, cur.user_note])
      }
    }
    // 重点关注（v14）
    if (v.focus != null && v.focus.trim() !== '') {
      const s = v.focus.trim()
      const m = s === CLEAR_TOKEN ? 0 : mapFocus(s)
      if (m == null) errs.push('重点关注不认识：' + s + '（可选：1 / 0，或 是 / 否）')
      else if (m !== cur.focus) changes.push(['focus', m, cur.focus])
    }
    // 标签
    if (v.tags != null && v.tags.trim() !== '') {
      const raw = unguardCsvText(v.tags).trim()
      let to = []
      if (raw === CLEAR_TOKEN) to = []
      else {
        const parts = splitTags(raw)
        const bad = parts.find((t) => t.length > TAG_MAX_LEN)
        if (bad) errs.push('标签太长（单个上限 ' + TAG_MAX_LEN + ' 字）：' + bad)
        else if (parts.length > TAGS_MAX_PER_REPO) errs.push('标签太多（单仓上限 ' + TAGS_MAX_PER_REPO + ' 个，这一行有 ' + parts.length + ' 个）')
        else to = parts
      }
      if (!errs.length && !sameSet(to, cur.tags)) changes.push(['tags', to, cur.tags])
    }

    if (errs.length) { invalid.push({ line: r.line, repo_id: String(rid), full_name: hit.full_name, reason: errs.join('；') }); continue }
    matchedRepos.add(rid)
    if (!changes.length) { unchangedRows++; unchangedRepos.add(rid); continue }
    for (const [field, to, current] of changes) add(field, to, current)
  }

  const conflictRepos = new Set(conflicts.map((c) => c.repo_id))
  return {
    ok: true,
    summary: {
      total: p.rows.length,
      matched: matchedRepos.size,
      fill_fields: fills.length,
      conflict_fields: conflicts.length,
      conflict_repos: conflictRepos.size,
      unchanged_rows: unchangedRows,
      unmatched: unmatched.length,
      invalid: invalid.length,
    },
    fills,
    conflicts,
    unmatched,
    invalid,
  }
}

function dayStamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
}

function mergeNotes(cur, inc) {
  const a = String(cur == null ? '' : cur)
  const b = inc == null ? '' : String(inc)
  if (!b) return a
  return a + '\n\n--- ' + dayStamp() + ' ---\n' + b
}

function mergeTagList(cur, inc) {
  const out = []
  for (const t of (cur || []).concat(inc || [])) if (!out.includes(t)) out.push(t)
  return out.slice(0, TAGS_MAX_PER_REPO)
}

function applyOp(con, rid, field, value) {
  if (field === 'category') {
    con.prepare("UPDATE repo_facts SET category=?, updated_at=datetime('now') WHERE repo_id=?").run(value, rid)
  } else if (field === 'value_level') {
    con.prepare("UPDATE repo_facts SET value_level=?, updated_at=datetime('now') WHERE repo_id=?").run(value, rid)
  } else if (field === 'user_note') {
    con.prepare("UPDATE repo_facts SET user_note=?, note_updated_at=datetime('now'), updated_at=datetime('now') WHERE repo_id=?").run(value, rid)
  } else if (field === 'status') {
    con.prepare("INSERT OR IGNORE INTO repo_reviews(repo_id,review,review_status) VALUES(?,?,?)").run(rid, null, 'pending')
    con.prepare("UPDATE repo_reviews SET review_status=?, updated_at=datetime('now') WHERE repo_id=?").run(value, rid)
  } else if (field === 'focus') {
    con.prepare("UPDATE repo_facts SET focus=?, updated_at=datetime('now') WHERE repo_id=?").run(Number(value) === 1 ? 1 : 0, rid)
  } else if (field === 'tags') {
    con.prepare('DELETE FROM repo_tags WHERE repo_id=?').run(rid)
    const st = con.prepare("INSERT OR IGNORE INTO repo_tags(repo_id,tag,source) VALUES(?,?,'import')")
    for (const t of (value || [])) st.run(rid, t)
  } else {
    throw new ImportError(2, 'unknown field: ' + field)
  }
}

function auditImport(con, { rid, field, before, after, actor, batchId, op, ref }) {
  const val = ref != null ? String(ref) : (after == null ? null : (typeof after === 'object' ? JSON.stringify(after) : String(after)))
  con.prepare(
    'INSERT INTO panel_edit_audit(field,repo_id,value,actor,op,batch_id,before_json,after_json) VALUES(?,?,?,?,?,?,?,?)'
  ).run(field, rid, val, actor || '导入', op || 'import', batchId || null,
    JSON.stringify(before == null ? null : before), JSON.stringify(after == null ? null : after))
}

/**
 * 执行导入。decisions: { [conflict.key]: 'skip' | 'overwrite' | 'merge' }——每条冲突都必须有选择，缺一条整批拒（400）。
 * backup: 可选回调 () => { ok, path?, error? }，在写事务开始前调用；失败则整批不写。
 */
export function applyImport(con, { csv, decisions, actor, backup } = {}) {
  const plan = planImport(con, csv)
  const dec = decisions && typeof decisions === 'object' ? decisions : {}
  const missing = plan.conflicts.filter((c) => !['skip', 'overwrite', 'merge'].includes(String(dec[c.key] == null ? '' : dec[c.key])))
  if (missing.length) throw new ImportError(2, '还有 ' + missing.length + ' 个冲突没选（每条都要选：跳过 / 覆盖 / 保留两者）')

  const ops = []
  for (const f of plan.fills) ops.push({ repo_id: f.repo_id, full_name: f.full_name, field: f.field, before: f.current, after: f.incoming })
  let skipped = 0
  for (const c of plan.conflicts) {
    const act = String(dec[c.key])
    if (act === 'skip') { skipped++; continue }
    if (act === 'overwrite') { ops.push({ repo_id: c.repo_id, full_name: c.full_name, field: c.field, before: c.current, after: c.incoming }); continue }
    // merge：标签并集（≤8）；备注旧 + 分隔线 + 新；其它字段「保留两者」= 跳过
    if (c.field === 'tags') { ops.push({ repo_id: c.repo_id, full_name: c.full_name, field: c.field, before: c.current, after: mergeTagList(c.current, c.incoming) }); continue }
    if (c.field === 'user_note') { ops.push({ repo_id: c.repo_id, full_name: c.full_name, field: c.field, before: c.current, after: mergeNotes(c.current, c.incoming) }); continue }
    skipped++
  }
  if (!ops.length) {
    return { ok: true, noop: true, batch_id: null, changed_rows: 0, changed_fields: 0, skipped_conflicts: skipped, summary: plan.summary, backup: null }
  }
  let backupInfo = null
  if (typeof backup === 'function') {
    backupInfo = backup()
    if (!backupInfo || backupInfo.ok !== true) {
      throw new ImportError(3, '写前备份失败，已取消导入：' + ((backupInfo && backupInfo.error) || '未知原因'))
    }
  }
  const batchId = 'i' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  const touched = new Set()
  con.exec('BEGIN IMMEDIATE')
  try {
    for (const op of ops) {
      applyOp(con, op.repo_id, op.field, op.after)
      auditImport(con, { rid: op.repo_id, field: op.field, before: op.before, after: op.after, actor, batchId })
      touched.add(op.repo_id)
    }
    con.exec('COMMIT')
  } catch (e) {
    try { con.exec('ROLLBACK') } catch (_) {}
    throw e
  }
  return {
    ok: true, noop: false, batch_id: batchId,
    changed_rows: touched.size, changed_fields: ops.length,
    skipped_conflicts: skipped, summary: plan.summary, backup: backupInfo,
  }
}

/** 面板 setField 的字段名（value/note）↔ 导入字段名（value_level/user_note）统一到同一口径 */
const AUDIT_FIELD_ALIAS = { value: 'value_level', note: 'user_note' }
function normAuditField(f) {
  const s = String(f || '').replace(/^batch_/, '')
  return AUDIT_FIELD_ALIAS[s] || s
}

function laterChangeId(con, row) {
  const after = con.prepare('SELECT id, op, field FROM panel_edit_audit WHERE repo_id=? AND id>? ORDER BY id ASC').all(row.repo_id, row.id)
  const want = normAuditField(row.field)
  for (const r of after) {
    const op = String(r.op || '')
    if (op === 'undo' || op === 'import_undo') continue
    if (row.field === 'tags') {
      if (op.indexOf('tag_') === 0 || (op === 'import' && r.field === 'tags')) return r.id
    } else {
      const raw = op.indexOf('batch_') === 0 ? op : (op === 'import' ? r.field : op)
      if (normAuditField(raw) === want) return r.id
    }
  }
  return null
}

/**
 * 整批撤销（7 天内）：按 batch_id 把该批每一条 op='import' 恢复成 before_json。
 * 之后同一字段又被改过的，跳过并报告（不覆盖后来的改动）。
 */
export function undoImport(con, { batch_id: batchId, actor, windowDays } = {}) {
  if (!batchId) throw new ImportError(2, '缺 batch_id')
  const rows = con.prepare("SELECT * FROM panel_edit_audit WHERE batch_id=? AND op='import' ORDER BY id DESC").all(batchId)
  if (!rows.length) throw new ImportError(1, '找不到这批导入记录')
  const done = con.prepare("SELECT 1 AS x FROM panel_edit_audit WHERE batch_id=? AND op='import_undo' LIMIT 1").get(batchId)
  if (done) throw new ImportError(2, '这批导入已经撤销过了')
  const days = Number.isFinite(Number(windowDays)) ? Number(windowDays) : IMPORT_UNDO_DAYS
  const oldest = rows[rows.length - 1]
  const inWin = con.prepare("SELECT (? >= datetime('now','-" + Math.max(1, Math.floor(days)) + " days')) AS ok").get(oldest.ts)
  if (!inWin || Number(inWin.ok) !== 1) throw new ImportError(4, '已超过 ' + days + ' 天，不能整批撤销')

  const restored = []
  const skipped = []
  con.exec('BEGIN IMMEDIATE')
  try {
    for (const r of rows) {
      const later = laterChangeId(con, r)
      if (later != null) { skipped.push({ repo_id: r.repo_id, field: r.field, reason: '之后又有新改动（审计 #' + later + '）' }); continue }
      let before = null
      try { before = JSON.parse(r.before_json) } catch (_) { before = null }
      const cur = readCurrent(con, r.repo_id)
      const curVal = cur[r.field]
      applyOp(con, r.repo_id, r.field, before)
      auditImport(con, { rid: r.repo_id, field: 'undo', before: curVal, after: before, actor, batchId, op: 'import_undo', ref: r.id })
      restored.push({ repo_id: r.repo_id, field: r.field })
    }
    con.exec('COMMIT')
  } catch (e) {
    try { con.exec('ROLLBACK') } catch (_) {}
    throw e
  }
  return { ok: true, batch_id: batchId, count: restored.length, restored, skipped }
}

export default { parseCsv, splitTags, planImport, applyImport, undoImport, IMPORT_UNDO_DAYS, CLEAR_TOKEN, IMPORT_FIELDS }
