/**
 * dsh-star-curator — 价值雷达（D8-14 · 7-A）纯函数，零 I/O。
 *
 * 输入：star_snapshots 行（repo_id, taken_at, stars, forks, language, pushed_at）
 * 输出：{ repo_id: { deltaStars, fromStars, toStars, from, to, hot } }
 *
 * 规则（防噪音，v0.4.21 维护者判决 B3 改版）：
 *   - 每仓取**最近两层**快照比较；不足两层 → 不产出信号（首刷只建基线）。
 *   - 星数增量 > 0 的仓都产出信号（行内显示真实 ↑N，谁涨得多谁少一眼可比）。
 *   - hot（「升温」）= 涨幅**排前 topN 名**（默认 10）——不再用固定 5 星门槛
 *     （真库 119 个仓里 106 个都 ≥5 星，等于全亮没信号）；增量 <= 0 不出信号。
 *   - 语言变化（旧空→新有）也记为新信号（newLanguage 单独出徽章，不算 hot）。
 */

export const DEFAULT_HOT_TOP_N = 10
/** 兼容旧导入名：语义已由「阈值」改为「前 N 名」 */
export const DEFAULT_STAR_THRESHOLD = DEFAULT_HOT_TOP_N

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
  const rawN = opts.topN != null ? opts.topN : (opts.threshold != null ? opts.threshold : DEFAULT_HOT_TOP_N)
  const topN = Number.isFinite(Number(rawN)) ? Math.max(0, Math.floor(Number(rawN))) : DEFAULT_HOT_TOP_N
  const out = {}
  for (const [rid, list] of groupSnapshots(rows)) {
    if (list.length < 2) continue
    const to = list[list.length - 1]
    const from = list[list.length - 2]
    const toStars = to.stars == null ? null : Number(to.stars)
    const fromStars = from.stars == null ? null : Number(from.stars)
    const deltaStars = toStars == null || fromStars == null ? 0 : toStars - fromStars
    const newLang = !from.language && to.language ? String(to.language) : null
    if (deltaStars <= 0 && !newLang) continue
    out[rid] = {
      repo_id: rid,
      from: from.taken_at,
      to: to.taken_at,
      fromStars,
      toStars,
      deltaStars,
      newLanguage: newLang,
      hot: false,
    }
  }
  // 涨幅排名：增量大的在前；并列按 repo_id 升序，结果稳定可测
  const ranked = Object.values(out).filter((v) => v.deltaStars > 0)
    .sort((a, b) => b.deltaStars - a.deltaStars || a.repo_id - b.repo_id)
  ranked.slice(0, topN).forEach((v) => { v.hot = true })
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
