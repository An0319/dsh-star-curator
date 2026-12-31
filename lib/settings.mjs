/**
 * dsh-star-curator — 面板可调项（D8-18-10 诉求 5；D2 收窄）
 *
 * 真正可调、且写进 panel_settings 后立即影响行为的只有：
 *   hotPct               「升温」取在涨仓里的涨幅前百分之几（→ 价值雷达 hot 判定；自适应分位，不写死名次）
 *   githubOauthClientId  OAuth App Client ID（公开标识，不是密钥）
 *   starsGrowth / ownedGrowth / autoSnapshot  热度感知开关（见 v0.4.21 方案 10）
 *   devBorrowHint        开发时提醒：可借鉴的收藏（见 v0.4.22 方案/20 开发借鉴提醒；默认开）
 *
 * 撤销窗口（24 小时）、审计保留（最近 500 条只作展示/撤销窗口，表里不自动删）、数据库备份保留（最近 3 份）
 * 是代码/脚本里的固定策略，面板不提供编辑框、也不接受写入；只以只读文字如实披露（describePolicy）。
 * 写入只走 POST /settings，校验类型与范围，非法值整批拒绝（不留半截脏设置）。
 */
import { AUDIT_KEEP, UNDO_WINDOW_HOURS } from './edit.mjs'

/** 与 D8 星策/backup_db.py 的 DEFAULT_KEEP、migrate.py 的 BACKUP_KEEP 同口径 */
export const BACKUP_KEEP = 3

export const SETTINGS_SPEC = {
  // v0.4.21 B3：固定 5 星门槛 119 仓里 106 个都亮＝没信号；改成自适应分位——
  // 在涨的仓里取涨幅前 pct%（默认 10%），至少 1 个、最多 20 个（见 lib/radar.mjs）
  hotPct: { label: '「升温」取涨幅前百分之几（在涨的仓里）', type: 'int', min: 1, max: 50, def: 10, unit: '%' },
  // D8-21：OAuth App 的 Client ID（公开标识，不是密钥；不许在这里放 secret）
  githubOauthClientId: { label: 'OAuth App Client ID', type: 'text', maxLen: 80, def: '' },
  // v0.4.21 热度感知/历史涨幅（方案 10 v3）：两个独立开关（默认关，不替用户决定要不要攒历史）+ 自动补抓
  starsGrowth: { label: '星标涨幅记录（周/月/季）', type: 'bool', def: 0 },
  ownedGrowth: { label: '自有仓库涨幅记录（周/月/季）', type: 'bool', def: 0 },
  autoSnapshot: { label: '打开星策时自动补抓（超过 20 小时没拉）', type: 'bool', def: 1 },
  // v0.4.22 开发借鉴提醒（方案/20）：默认开；关掉 = 不读收藏库/项目文件、不注入（钩子只读这一行开关值，缓存 30s）
  devBorrowHint: { label: '开发时提醒：可借鉴的收藏', type: 'bool', def: 1 },
}

export const SETTING_KEYS = Object.keys(SETTINGS_SPEC)

/**
 * v0.4.21：OAuth App Client ID 的格式护栏（公开标识，不是密钥）。
 * 留空 = 用内置 OAuth App（合法）；非空必须是 16–32 位字母数字，或旧式 `Iv1.` + 16 位十六进制。
 * 以前只查长度/空格：删坏两个字母也能存进去，登录直接失败——风险不该交给用户。
 */
export function isValidClientId(v) {
  const s = String(v == null ? '' : v).trim()
  if (s === '') return true
  return /^(?:Iv1\.[0-9a-fA-F]{16}|[A-Za-z0-9]{16,32})$/.test(s)
}

/** 固定策略（只读披露，不可编辑、不接线） */
export const POLICY = [
  { key: 'undoWindowHours', label: '撤销窗口', value: UNDO_WINDOW_HOURS, unit: '小时' },
  { key: 'auditKeep', label: '审计保留', value: AUDIT_KEEP, unit: '条（只显示最近，不自动删）' },
  { key: 'backupKeep', label: '数据库备份', value: BACKUP_KEEP, unit: '份' },
]

/** 读全部可调设置；缺行/脏值回落到 def（绝不让面板因为设置表为空而空白）。 */
export function getSettings(db) {
  const out = {}
  let rows = []
  try { rows = db.prepare('SELECT key,value FROM panel_settings').all() } catch (e) { rows = [] }
  const map = new Map(rows.map((r) => [String(r.key), String(r.value)]))
  for (const k of SETTING_KEYS) {
    const spec = SETTINGS_SPEC[k]
    const raw = map.get(k)
    if (spec.type === 'text') {
      out[k] = raw == null ? spec.def : String(raw).slice(0, spec.maxLen)
      continue
    }
    if (spec.type === 'bool') {
      out[k] = raw == null ? spec.def : ((raw === '1' || raw === 'true') ? 1 : 0)
      continue
    }
    const num = raw == null ? NaN : Number(raw)
    out[k] = Number.isFinite(num) && num >= spec.min && num <= spec.max ? num : spec.def
  }
  return out
}

/** 校验一批改动：返回 {ok, settings, errors}；有任何非法值则整体不写。 */
export function setSettings(db, patch) {
  const errors = []
  const cur = getSettings(db)
  const next = Object.assign({}, cur)
  if (!patch || typeof patch !== 'object') return { ok: false, settings: cur, errors: ['payload 必须是对象'] }
  for (const [k, v] of Object.entries(patch)) {
    // 只认白名单自有键：__proto__/constructor/toString 之类原型链键不能当可调项
    const spec = Object.prototype.hasOwnProperty.call(SETTINGS_SPEC, k) ? SETTINGS_SPEC[k] : null
    if (!spec) { errors.push(`${k} 不是可调项`); continue }
    if (spec.type === 'text') {
      if (typeof v !== 'string') { errors.push(`${k} 必须是文本`); continue }
      const s = v.trim()
      if (s.length > spec.maxLen) { errors.push(`${k} 太长（最多 ${spec.maxLen} 字符）`); continue }
      if (/\s/.test(s)) { errors.push(`${k} 不能含空格`); continue }
      if (k === 'githubOauthClientId' && !isValidClientId(s)) { errors.push(`${k} 格式不对：应为 16–32 位字母数字（或 Iv1. 开头的 16 位十六进制）；留空 = 用内置 OAuth App`); continue }
      next[k] = s
      continue
    }
    if (spec.type === 'bool') {
      const b = (v === true || v === 1 || v === '1' || v === 'true') ? 1
        : (v === false || v === 0 || v === '0' || v === 'false') ? 0 : null
      if (b == null) { errors.push(`${k} 只能是开/关`); continue }
      next[k] = b
      continue
    }
    const num = typeof v === 'number' ? v : Number(v)
    if (!Number.isFinite(num) || !Number.isInteger(num)) { errors.push(`${k} 必须是整数`); continue }
    if (num < spec.min || num > spec.max) { errors.push(`${k} 超出范围 ${spec.min}–${spec.max}`); continue }
    next[k] = num
  }
  if (errors.length) return { ok: false, settings: cur, errors }
  const changed = SETTING_KEYS.filter((k) => next[k] !== cur[k])
  if (!changed.length) return { ok: true, settings: cur, errors: [], changed: [] }
  try {
    // 多键改动包在同一事务里：要么全写进，要么一个都不留（不留半截设置）
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const k of changed) {
        db.prepare('INSERT INTO panel_settings(key,value,updated_at) VALUES(?,?,datetime(\'now\')) '
          + 'ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at')
          .run(k, String(next[k]))
      }
      db.exec('COMMIT')
    } catch (e) {
      try { db.exec('ROLLBACK') } catch (_) {}
      throw e
    }
  } catch (e) {
    return { ok: false, settings: cur, errors: ['写设置失败：' + e.message] }
  }
  return { ok: true, settings: next, errors: [], changed }
}

/** 给前端用的说明表（只含真正可编辑的项）。 */
export function describeSettings() {
  return SETTING_KEYS.map((k) => {
    const s = SETTINGS_SPEC[k]
    if (s.type === 'text') return { key: k, label: s.label, type: 'text', maxLen: s.maxLen, def: s.def }
    if (s.type === 'bool') return { key: k, label: s.label, type: 'bool', def: s.def }
    return { key: k, label: s.label, type: 'int', min: s.min, max: s.max, def: s.def, unit: s.unit }
  })
}

/** 只读披露：当前固定策略的真实值（给设置页以文字展示，不是可编辑项）。 */
export function describePolicy() {
  return POLICY.map((p) => ({ key: p.key, label: p.label, value: p.value, unit: p.unit }))
}

/** 一句可读的固定策略披露文案：「撤销窗口 24 小时／审计保留 500 条／数据库备份只留最近 3 份」 */
export function policyText() {
  return POLICY.map((p) => (p.key === 'backupKeep'
    ? `${p.label}只留最近 ${p.value} ${p.unit}`
    : `${p.label} ${p.value} ${p.unit}`)).join('／')
}
