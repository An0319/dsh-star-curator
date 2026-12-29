/**
 * dsh-star-curator — 「该看一眼」沉降队列（v0.4.21 该一眼 v2：事件驱动，纯函数，零 I/O）。
 *
 * 为什么改成事件驱动（2026-12-26 20:22 维护者质问后重做）：
 *   v1 只有两个代理变量（没写用途、≥90 天没碰），没有识别用户「为什么没动」；
 *   把确认/保留也算成人工改动后变成「每 90 天全体轮回一次」——收藏越多清单越长，
 *   最需要的重度用户被催得最狠。周期性债务，废弃。
 *
 * v2 原则：
 *   1) 不设到期日：没有任何定时轮转，确认/保留/改动都不产生「下次提醒」。
 *   2) 只在客观事实变了才提（纯本地字段；固定组评审 2026-12-26：砍掉「长期停更」信号——多数收藏仓停更是常态，
 *      会一下列出半库，等于换了个周期债；「没写用途」「新语言」也不主动提）：
 *        archived —— 仓库被作者归档（repo_facts.archived=1）
 *        dropped  —— 比上次快照明显掉星：掉 ≥ max(2, 起始星数×1%)（掉 1 星不算，避免噪音）
 *   3) 每条带一句「为什么提你」；按权重排序，封顶 MAX_ITEMS 条（不随收藏体量线性增长）。
 *   4) muted 里的仓不再出现（「不再提醒」由路由写审计 op='mute'，解禁写 op='unmute'）。
 *   5) 「没写用途」不主动催：只单独统计在 organize 里，由用户主动点「整理用途」时才列。
 */
export const MAX_ITEMS = 20
export const DROP_MIN = 2
export const DROP_PCT = 0.01
export const SIGNAL_WEIGHT = { archived: 2, dropped: 1 }
export const SIGNAL_LABEL = { archived: '作者设只读', dropped: '掉星' }

const DAY_MS = 86400000
const TEMPLATE_RE = /^\s*(?:是什么|做什么|用来做什么|它是)\s*[：:]/i

/** 「做什么：…」这类 AI 灌进来的客观描述，不算"我写过" */
export function templateNote(note) {
  const s = note == null ? '' : String(note)
  if (s.trim() === '') return false
  return TEMPLATE_RE.test(s)
}

function ms(iso) {
  let s = String(iso || '')
  // SQLite datetime('now') 是 "YYYY-MM-DD HH:MM:SS"（UTC、无 T 无 Z）：显式当 UTC
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) s = s.replace(' ', 'T') + 'Z'
  const t = Date.parse(s)
  return Number.isFinite(t) ? t : null
}

function toMuteMap(muted) {
  const m = new Map()
  if (!muted) return m
  if (Array.isArray(muted) || muted instanceof Set) { for (const x of muted) m.set(Number(x), null); return m }
  if (typeof muted === 'object') {
    for (const k of Object.keys(muted)) {
      const v = muted[k]
      if (v == null || v === true) { m.set(Number(k), null); continue }
      const arr = Array.isArray(v) ? v : String(v).split(',').map((x) => x.trim()).filter(Boolean)
      if (arr.length) m.set(Number(k), arr)
    }
  }
  return m
}

function lastTwo(snaps) {
  const list = Array.isArray(snaps) ? snaps.filter((x) => x && x.taken_at != null) : []
  if (list.length < 2) return null
  const sorted = list.slice().sort((a, b) => String(a.taken_at).localeCompare(String(b.taken_at)))
  return [sorted[sorted.length - 2], sorted[sorted.length - 1]]
}

/**
 * @param {object} p
 * @param {Array} p.facts repo_facts 行（repo_id/full_name/category/archived/pushed_at/intent/user_note）
 * @param {Object<number, Array>} p.snapsByRepo repo_id → star_snapshots 行（taken_at, stars）
 * @param {Array<number>|Set<number>|Object} p.muted 已「不再提醒」的 repo_id
 * @param {string} p.nowIso
 */
export function computeSettle(p) {
  const o = p || {}
  const facts = Array.isArray(o.facts) ? o.facts : []
  const snapsByRepo = o.snapsByRepo || {}
  const muted = toMuteMap(o.muted)
  const nowMs = ms(o.nowIso || new Date().toISOString()) || Date.now()
  const byId = new Map()
  const organize = { total: 0, ids: [] }

  for (const f of facts) {
    const id = Number(f.repo_id)
    if (!Number.isFinite(id)) continue
    // 没写用途：只统计，不催（用户主动点「整理用途」才列）
    const hasIntent = f.intent != null && String(f.intent).trim() !== ''
    const note = f.user_note
    const noteEmpty = note == null || String(note).trim() === ''
    if (!hasIntent && (templateNote(note) || noteEmpty)) { organize.total += 1; organize.ids.push(id) }

    const reasons = []
    const detail = []
    const add = (r, d) => { reasons.push(r); detail.push(d) }

    // 1) 已归档
    if (Number(f.archived) === 1) add('archived', '作者已把仓库设为只读、不再更新（GitHub 上叫 Archived）')

    // 2) 掉星：最近两层快照 stars 明显下降（掉 ≥ max(2, 起始×1%)；掉 1 星不算）
    const two = lastTwo(snapsByRepo[id])
    if (two) {
      const a = Number(two[0].stars)
      const b = Number(two[1].stars)
      const drop = Number.isFinite(a) && Number.isFinite(b) ? a - b : 0
      if (drop > 0 && drop >= Math.max(DROP_MIN, Math.ceil(a * DROP_PCT))) {
        add('dropped', '比上次快照掉星 ' + drop + ' 颗（' + a + ' → ' + b + '）')
      }
    }

    // 「忽略这次」：只吞掉被忽略过的原因；出现新原因（如又掉星/被归档）仍会提醒
    let showReasons = reasons
    let showDetail = detail
    if (muted.has(id)) {
      const mr = muted.get(id)
      if (mr == null) continue
      showReasons = reasons.filter((r) => mr.indexOf(r) < 0)
      showDetail = detail.filter((_, i) => mr.indexOf(reasons[i]) < 0)
      if (!showReasons.length) continue
    }
    if (!showReasons.length) continue
    const weight = Math.max.apply(null, showReasons.map((r) => SIGNAL_WEIGHT[r] || 0))
    byId.set(id, { repo_id: id, full_name: f.full_name || '', category: f.category || '', reasons: showReasons, detail: showDetail, weight })
  }

  const all = Array.from(byId.values()).sort((a, b) => (b.weight - a.weight) || (a.repo_id - b.repo_id))
  const total = all.length
  const shown = all.slice(0, MAX_ITEMS)
  const count = (r) => all.filter((i) => i.reasons.includes(r)).length
  const archived = count('archived'), dropped = count('dropped')
  const text = total === 0
    ? '没有需要看的（只在作者把仓库设为只读、明显掉星时才提醒，不按天数催）'
    : '有变化 ' + total + ' 个（作者设只读 ' + archived + ' · 掉星 ' + dropped + '）'
  return {
    total,
    items: shown,
    ids: shown.map((i) => i.repo_id),
    truncated: total > shown.length,
    groups: {
      archived: all.filter((i) => i.reasons.includes('archived')),
      dropped: all.filter((i) => i.reasons.includes('dropped')),
    },
    organize,
    summary: { total, archived, dropped, muted: muted.size, organize: organize.total, text, hint: null },
  }
}

export default { MAX_ITEMS, DROP_MIN, DROP_PCT, templateNote, computeSettle }
