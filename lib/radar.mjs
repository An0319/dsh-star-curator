/**
 * dsh-star-curator — 价值雷达（D8-14 · 7-A）纯函数，零 I/O。
 *
 * 输入：star_snapshots 行（repo_id, taken_at, stars, forks, language, pushed_at）
 * 输出：{ repo_id: { deltaStars, fromStars, toStars, from, to, hot } }
 *
 * 规则（防噪音）：
 *   - 每仓取**最近两层**快照比较；不足两层 → 不产出信号（首刷只建基线）。
 *   - 星数增量 >= 阈值（默认 5）才标 hot；增量 <= 0 不出信号。
 *   - 语言变化（旧空→新有）也记为新信号。
 */

export const DEFAULT_STAR_THRESHOLD = 5

/** 把快照行按 repo 分组并按时间升序 */
export function groupSnapshots(rows) {
  const byRepo = new Map()
  for (const r of rows || []) {
    if (!r || r.repo_id == null || !r.taken_at) continue
    const list = byRepo.get(r.repo_id) || []
    list.push(r)
    byRepo.set(r.repo_id, list)
  }
  for (const list of byRepo.values()) list.sort((a, b) => String(a.taken_at).localeCompare(String(b.taken_at)))
  return byRepo
}

export function computeSignal(rows, opts = {}) {
  const threshold = Number.isFinite(opts.threshold) ? Number(opts.threshold) : DEFAULT_STAR_THRESHOLD
  const out = {}
  for (const [rid, list] of groupSnapshots(rows)) {
    if (list.length < 2) continue
    const to = list[list.length - 1]
    const from = list[list.length - 2]
    const toStars = to.stars == null ? null : Number(to.stars)
    const fromStars = from.stars == null ? null : Number(from.stars)
    const deltaStars = toStars == null || fromStars == null ? 0 : toStars - fromStars
    const newLang = !from.language && to.language ? String(to.language) : null
    const hot = deltaStars >= threshold || !!newLang
    if (!hot && deltaStars <= 0) continue
    out[rid] = {
      repo_id: rid,
      from: from.taken_at,
      to: to.taken_at,
      fromStars,
      toStars,
      deltaStars,
      newLanguage: newLang,
      hot,
    }
  }
  return out
}

/** 摘要：给概览条用（hot 数量 + 总增量） */
export function summarizeSignal(signal) {
  const vals = Object.values(signal || {})
  return {
    hotCount: vals.filter((v) => v.hot).length,
    totalDelta: vals.reduce((n, v) => n + (Number(v.deltaStars) || 0), 0),
  }
}
