/**
 * dsh-star-curator — 「该看一眼」沉降队列（D8-20-3）纯函数，零 I/O、零写入。
 *
 * 为什么是"筛"而不是"判"：129 条复核状态全 pending、备注全是模板句，说明"逐条复核"
 * 这件事只要靠人想起来就不会发生。这里只把**人不会主动想起的那些**按理由捞出来，
 * 捞完就交回给人看——不排序强制、不自动标记、不产生任何动作。
 *
 * 两条腿（取并集，一条仓只出现一次）：
 *   1) no_intent —— 没写意图、且备注还是「做什么：…」这种模板句。收藏了但从没想过拿它干什么。
 *   2) stale     —— 距最后一次人工改动 ≥ STALE_DAYS。从没改过的按入库时间算，
 *                   并留 LIB_GRACE_DAYS 宽限（刚批量整理完就催人，是噪音不是提醒）。
 * 已 confirmed / kept 的一律不打扰——那是我已经拍过板的东西。
 */

export const STALE_DAYS = 90
export const LIB_GRACE_DAYS = 30
export const MAX_ITEMS = 60
/** 「没写用途」占比超过这个数，就不再算"个别仓的问题"——整库都这样时列清单等于没筛 */
export const NO_INTENT_DOMINANT = 0.6
export const NO_INTENT_MIN_BASE = 10

// 真库实测：129 条备注的前缀是「是什么：…」（不是「做什么：…」）。两种都要认，否则模板句全漏。
const TEMPLATE_RE = /^\s*(?:是什么|做什么|用来做什么|它是)\s*[：:]/i

/** 「做什么：…」这类 AI 灌进来的客观描述，不算"我写过" */
export function templateNote(note) {
  const s = note == null ? '' : String(note)
  if (s.trim() === '') return false
  return TEMPLATE_RE.test(s)
}

function ms(iso) {
  let s = String(iso || '')
  // SQLite 的 datetime('now') 是 "YYYY-MM-DD HH:MM:SS"（UTC、无 T 无 Z）：
  // 直接 Date.parse 会按本地时区解释，差出一整个时区。这里显式当 UTC。
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) s = s.replace(' ', 'T') + 'Z'
  const t = Date.parse(s)
  return Number.isFinite(t) ? t : null
}

function dayDiff(fromIso, nowIso) {
  const a = ms(fromIso)
  const b = ms(nowIso)
  if (a == null || b == null) return null
  return (b - a) / 86400000
}

/**
 * @param {object} p
 * @param {Array} p.facts  repo_facts 行（需 repo_id/full_name/category/user_note/intent/note_updated_at/created_at/status）
 * @param {Object<number,string>} p.auditLast  repo_id → 最后一次人工改动的 ts
 * @param {string} p.nowIso
 */
export function computeSettle(p) {
  const o = p || {}
  const facts = Array.isArray(o.facts) ? o.facts : []
  const auditLast = o.auditLast || {}
  const now = o.nowIso || new Date().toISOString()
  const byId = new Map()

  const add = (f, reason, detail) => {
    const id = Number(f.repo_id)
    if (!Number.isFinite(id)) return
    let row = byId.get(id)
    if (!row) {
      row = { repo_id: id, full_name: f.full_name || '', category: f.category || '', reasons: [], detail: [] }
      byId.set(id, row)
    }
    if (!row.reasons.includes(reason)) {
      row.reasons.push(reason)
      row.detail.push(detail)
    }
  }

  const groups = { noIntent: [], stale: [] }
  for (const f of facts) {
    const status = String(f.status || 'pending')
    if (status === 'confirmed' || status === 'kept') continue

    // 腿 1：无意图（没写 intent，备注还是模板句）
    const hasIntent = f.intent != null && String(f.intent).trim() !== ''
    const note = f.user_note
    const noteIsTemplate = templateNote(note)
    const noteEmpty = note == null || String(note).trim() === ''
    if (!hasIntent && (noteIsTemplate || noteEmpty)) {
      add(f, 'no_intent', '没写「打算用来做什么」，备注也还是模板句')
      groups.noIntent.push(Number(f.repo_id))
    }

    // 腿 2：陈旧（最后一次人工改动很久以前；从没改过按入库时间 + 宽限）
    const id = Number(f.repo_id)
    const lastTouch = auditLast[id] || auditLast[String(id)] || null
    const ageDays = lastTouch ? dayDiff(lastTouch, now) : null
    const bornDays = dayDiff(f.created_at, now)
    if (ageDays != null) {
      if (ageDays >= STALE_DAYS) {
        add(f, 'stale', Math.floor(ageDays) + ' 天没碰过')
        groups.stale.push(id)
      }
    } else if (bornDays != null && bornDays >= Math.max(STALE_DAYS, LIB_GRACE_DAYS)) {
      add(f, 'stale', Math.floor(bornDays) + ' 天前入库、一直没碰过')
      groups.stale.push(id)
    }
  }

  // 真库实测：129/129 都是"没意图 + 模板句"。这时候把 129 条全列出来，等于把筛子又变成了全表。
  // 所以占比过高时这条腿降级成一句提示，只留真正有区分力的理由（陈旧）。
  const baseCount = facts.filter((f) => {
    const s = String(f.status || 'pending')
    return s !== 'confirmed' && s !== 'kept'
  }).length
  const noIntentCount = groups.noIntent.length
  const dominant = baseCount >= NO_INTENT_MIN_BASE && noIntentCount / baseCount >= NO_INTENT_DOMINANT
  if (dominant) {
    for (const [id, row] of Array.from(byId.entries())) {
      const keep = []
      row.reasons.forEach((r, i) => { if (r !== 'no_intent') keep.push([r, row.detail[i]]) })
      row.reasons = keep.map((k) => k[0])
      row.detail = keep.map((k) => k[1])
      if (!row.reasons.length) byId.delete(id)
    }
  }
  const hint = dominant
    ? '全库 ' + noIntentCount + '/' + baseCount + ' 都还没写「打算用来做什么」——这不是某个仓的问题；别把它当清单用'
    : null

  let items = Array.from(byId.values()).sort((a, b) => b.reasons.length - a.reasons.length || a.full_name.localeCompare(b.full_name))
  const total = items.length
  const shown = items.slice(0, MAX_ITEMS)
  const noIntent = dominant ? 0 : noIntentCount
  const stale = items.filter((i) => i.reasons.includes('stale')).length
  const text = total === 0
    ? (hint ? '没有需要单独看的' : '没有需要看的')
    : '该看一眼 ' + total + ' 个（没写用途 ' + noIntent + ' · 很久没碰 ' + stale + '）'
  return {
    total,
    items: shown,
    ids: items.map((i) => i.repo_id),
    truncated: total > shown.length,
    groups: { noIntent: items.filter((i) => i.reasons.includes('no_intent')), stale: items.filter((i) => i.reasons.includes('stale')) },
    summary: { total, noIntent, stale, text, hint, dominant },
  }
}

export default { STALE_DAYS, LIB_GRACE_DAYS, MAX_ITEMS, templateNote, computeSettle }
