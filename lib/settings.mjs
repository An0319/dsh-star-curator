/**
 * dsh-star-curator — 面板可调项（D8-18-10 诉求 5）
 *
 * 存在的理由：维护者问「配置与管理页到底能调什么」。答案不能是「一页只读命令」，
 * 所以把真正会影响行为的四个数值做成 panel_settings 键值表：
 *   starThreshold   涨星阈值（→ 价值雷达 hot 判定）
 *   undoWindowHours 撤销窗口（→ 「撤销上一次改动」多久内有效）
 *   backupKeep      备份保留份数（→ 清理脚本保留几份）
 *   auditKeep       审计保留条数（→ 每轮写库后裁剪）
 * 写入只走 POST /settings，校验类型与范围，非法值整批拒绝（不留半截脏设置）。
 */

export const SETTINGS_SPEC = {
  starThreshold: { label: '涨星阈值', type: 'int', min: 1, max: 50, def: 5, unit: '颗' },
  undoWindowHours: { label: '撤销窗口', type: 'int', min: 1, max: 168, def: 24, unit: '小时' },
  backupKeep: { label: '备份保留', type: 'int', min: 1, max: 20, def: 3, unit: '份' },
  auditKeep: { label: '审计保留', type: 'int', min: 50, max: 5000, def: 500, unit: '条' },
  // D8-21：OAuth App 的 Client ID（公开标识，不是密钥；不许在这里放 secret）
  githubOauthClientId: { label: 'OAuth App Client ID', type: 'text', maxLen: 80, def: '' },
}

export const SETTING_KEYS = Object.keys(SETTINGS_SPEC)

/** 读全部设置；缺行/脏值回落到 def（绝不让面板因为设置表为空而空白）。 */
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
    const spec = SETTINGS_SPEC[k]
    if (!spec) { errors.push(`${k} 不是可调项`); continue }
    if (spec.type === 'text') {
      if (typeof v !== 'string') { errors.push(`${k} 必须是文本`); continue }
      const s = v.trim()
      if (s.length > spec.maxLen) { errors.push(`${k} 太长（最多 ${spec.maxLen} 字符）`); continue }
      if (/\s/.test(s)) { errors.push(`${k} 不能含空格`); continue }
      next[k] = s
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
    for (const k of changed) {
      db.prepare('INSERT INTO panel_settings(key,value,updated_at) VALUES(?,?,datetime(\'now\')) '
        + 'ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at')
        .run(k, String(next[k]))
    }
  } catch (e) {
    return { ok: false, settings: cur, errors: ['写设置失败：' + e.message] }
  }
  return { ok: true, settings: next, errors: [], changed }
}

/** 给前端用的说明表（每条只给「改它会发生什么」，不写废话）。 */
export function describeSettings() {
  return SETTING_KEYS.map((k) => {
    const s = SETTINGS_SPEC[k]
    if (s.type === 'text') return { key: k, label: s.label, type: 'text', maxLen: s.maxLen, def: s.def }
    return { key: k, label: s.label, min: s.min, max: s.max, def: s.def, unit: s.unit }
  })
}
