/**
 * dsh-star-curator — 价值雷达（D8-14 · 7-A）纯函数，零 I/O。
 *
 * 输入：star_snapshots 行（repo_id, taken_at, stars, forks, language, pushed_at）
 * 输出：{ repo_id: { deltaStars, fromStars, toStars, from, to, hot } }
 *
 * 规则（防噪音，v0.4.21 维护者判决 B3 改版；2026-12-26 20:10 再改自适应分位）：
 *   - 每仓取**最近两层**快照比较；不足两层 → 不产出信号（首刷只建基线）。
 *   - 星数增量 > 0 的仓都产出信号（行内显示真实 ↑N，谁涨得多谁少一眼可比）。
 *   - hot（「升温」）= 在涨的仓里按涨幅排名取前 pct%（默认 10%），至少 1 个、最多 HOT_MAX 个。
 *     为什么不写死名次（如「前 10 名」）：收藏量差异大时固定名次会失真——
 *     只收藏 15 个仓、3 个在涨时「前 10 名」把 3 个全点亮；收藏 500 个仓、200 个在涨时
 *     「前 10 名」只剩 5%。分位与样本量无关：样本多少，都只亮「涨得最靠前的那一小撮」。
 *   - 增量 <= 0 不出信号；语言变化（旧空→新有）单独出徽章，不算 hot。
 */

export const DEFAULT_HOT_PCT = 10
/** 最少亮 1 个（只要有仓在涨），最多亮 20 个（防大库徽章糊屏） */
export const HOT_MIN = 1
export const HOT_MAX = 20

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
  const rawPct = opts.pct != null ? opts.pct : (opts.topPct != null ? opts.topPct : DEFAULT_HOT_PCT)
  const pct = Number.isFinite(Number(rawPct)) ? Math.min(100, Math.max(0, Number(rawPct))) : DEFAULT_HOT_PCT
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
  // 自适应分位：在涨的仓数 × pct%，向上取整；至少 1 个、最多 HOT_MAX 个
  const k = ranked.length && pct > 0 ? Math.min(HOT_MAX, Math.max(HOT_MIN, Math.ceil(ranked.length * pct / 100))) : 0
  ranked.slice(0, k).forEach((v) => { v.hot = true })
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
