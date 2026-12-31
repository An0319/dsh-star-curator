/**
 * dsh-star-curator — 写入层共用小工具（深模块：一处定义，多处复用，不重复造）
 *
 * 这些函数原本在 edit.mjs / tags.mjs / csv_import.mjs 各有一份副本；
 * 收敛到这里，改一处即全局一致（文本清洗口径、审计字段名归一、单事务包装）。
 */

/** 清洗一段用户文本：去控制字符 / ANSI 转义 / 零宽与双向覆盖符，trim 后截断到 max */
export function cleanText(s, max) {
  let t = String(s == null ? '' : s)
  t = t.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
  t = t.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
  t = t.replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
  return t.trim().slice(0, max)
}

/** 面板字段名（value/note）↔ 导入字段名（value_level/user_note）统一比较口径 */
const AUDIT_FIELD_ALIAS = { value: 'value_level', note: 'user_note' }

/** 审计行字段名归一：去掉 batch_ 前缀、别名映射到库列名 */
export function normAuditField(f) {
  const s = String(f || '').replace(/^batch_/, '')
  return AUDIT_FIELD_ALIAS[s] || s
}

/**
 * 单事务包装：成功 COMMIT，失败 ROLLBACK 并原样抛出。
 * immediate=true 用 BEGIN IMMEDIATE（写前先拿写锁，导入/多键设置这类批量写用它）。
 */
export function tx(con, fn, immediate) {
  con.exec(immediate ? 'BEGIN IMMEDIATE' : 'BEGIN')
  try {
    const r = fn()
    con.exec('COMMIT')
    return r
  } catch (e) {
    try { con.exec('ROLLBACK') } catch (_) {}
    throw e
  }
}
