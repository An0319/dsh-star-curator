/**
 * v0.4.21 热度感知 / 历史涨幅（纯函数，零 I/O；方案 10 v3）。
 *
 * 数据事实：GitHub 没有历史 star 接口，我们只有自己每次刷新记下的快照
 * （星标：star_snapshots；自有仓：owned_snapshots，仅 ownedGrowth=1 时写）。
 *
 * 三档口径（界面按数据成熟度自动降级，不新增开关）：
 *   · 精确     ：有一层 ≥N 天前的快照 → 拿「N 天前那一层」和「最新一层」相减（est=false）
 *   · 估算(≈)  ：有两层但最老那层不够 N 天 → 基准层日均 × N（est=true）
 *   · 区间增速 ：只有两层、间隔不定 → 首层→最新层的 +N（D 天，日均 +Y）
 *   · 均速兜底 ：stars ÷ 仓库年龄（created_at 已知）或 观测区间日均；第一天就有
 *   · 一层都没有 → null（界面不显示这些列）
 *
 * 同一 UTC 日期内多次抓取只算一层（取当天最后一层）——按天去重在这里做，存储层不用改。
 */

export const DAY_MS = 86400000
export const GROWTH_WINDOWS = [7, 30, 90]

const round2 = (x) => Math.round(x * 100) / 100

function toMs(t) {
  if (t == null) return NaN
  if (typeof t === 'number') return t
  const ms = Date.parse(String(t))
  return Number.isFinite(ms) ? ms : NaN
}

/** 'YYYY-MM-DD'（UTC 日） */
export function dayKey(t) {
  const ms = toMs(t)
  if (!Number.isFinite(ms)) return ''
  return new Date(ms).toISOString().slice(0, 10)
}

/**
 * 快照 → 每仓按天去重、升序的日序列：{ [repo_id]: [{ t, day, stars }] }
 * 只保留 stars 为有限数字且时间可解析的层；同一天取最后一层（按 taken_at 升序扫描覆盖）。
 */
export function dailySeries(snaps) {
  const byRepo = {}
  const list = Array.isArray(snaps) ? snaps : []
  for (const s of list) {
    if (!s) continue
    const id = Number(s.repo_id)
    const t = toMs(s.taken_at)
    const stars = Number(s.stars)
    if (!Number.isFinite(id) || !Number.isFinite(t) || s.stars == null || !Number.isFinite(stars)) continue
    const day = dayKey(t)
    if (!day) continue
    const arr = (byRepo[id] = byRepo[id] || [])
    const last = arr[arr.length - 1]
    if (last && last.day === day) {
      if (t >= last.t) { last.t = t; last.stars = stars }
    } else if (!last || t > last.t) {
      arr.push({ t: t, day: day, stars: stars })
    } else {
      // 乱序输入：插入到正确位置（同一天仍取最后一层）
      const hit = arr.findIndex((x) => x.day === day)
      if (hit >= 0) { if (t >= arr[hit].t) { arr[hit].t = t; arr[hit].stars = stars } } else {
        arr.push({ t: t, day: day, stars: stars })
        arr.sort((a, b) => a.t - b.t)
      }
    }
  }
  return byRepo
}

/**
 * 单仓涨幅。series 为 dailySeries 输出的一仓数组（升序）。
 * opts: { nowMs, createdAt }（createdAt 可为 ISO 字符串或毫秒）
 */
export function computeRepoGrowth(series, opts) {
  const o = opts || {}
  const nowMs = Number.isFinite(Number(o.nowMs)) ? Number(o.nowMs) : Date.now()
  const list = Array.isArray(series) ? series.filter((x) => x && Number.isFinite(x.t) && Number.isFinite(x.stars)) : []
  const out = {
    layers: list.length,
    latestStars: null,
    avgPerDay: null,
    avgBasis: null,        // 'age'（stars ÷ 仓库年龄）| 'snapshots'（观测区间日均）| null
    interval: null,        // { days, delta, perDay }
    windows: { 7: null, 30: null, 90: null }, // { delta, est }
  }
  if (!list.length) return out
  const last = list[list.length - 1]
  out.latestStars = last.stars

  if (list.length >= 2) {
    const first = list[0]
    const span = (last.t - first.t) / DAY_MS
    if (span > 0) {
      const days = Math.max(1, Math.round(span))
      const delta = last.stars - first.stars
      out.interval = { days: days, delta: delta, perDay: round2(delta / span) }
      for (const w of GROWTH_WINDOWS) {
        const oldestAge = (nowMs - first.t) / DAY_MS
        if (oldestAge >= w) {
          // 精确：取「N 天前」之前最近的一层当基准
          const targetT = nowMs - w * DAY_MS
          let pick = first
          for (const p of list) { if (p.t <= targetT) pick = p; else break }
          out.windows[w] = { delta: last.stars - pick.stars, est: false }
        } else {
          // 估算：基准层日均外推 × N
          out.windows[w] = { delta: Math.round((delta / span) * w), est: true }
        }
      }
    }
  }

  // 均速：优先仓库年龄；没有创建时间就退回观测区间日均
  const created = toMs(o.createdAt)
  if (Number.isFinite(created) && created < nowMs) {
    const ageDays = Math.max(1, (nowMs - created) / DAY_MS)
    out.avgPerDay = round2(last.stars / ageDays)
    out.avgBasis = 'age'
  } else if (out.interval) {
    out.avgPerDay = out.interval.perDay
    out.avgBasis = 'snapshots'
  }
  return out
}

/**
 * 全部仓库涨幅 + 三个窗口的热度榜。
 * opts: { nowMs, createdAt: { [repo_id]: iso }, names: { [repo_id]: full_name }, limit }
 * 返回 { perRepo: { id: growth }, board: { 7:[{repo_id,full_name,delta,est}], 30:[...], 90:[...] } }
 */
export function computeGrowth(snaps, opts) {
  const o = opts || {}
  const nowMs = Number.isFinite(Number(o.nowMs)) ? Number(o.nowMs) : Date.now()
  const createdAt = o.createdAt || {}
  const names = o.names || {}
  const limit = Number(o.limit) > 0 ? Number(o.limit) : 10
  const hotPct = Number.isFinite(Number(o.hotPct)) && Number(o.hotPct) > 0 ? Number(o.hotPct) : 10
  const byRepo = dailySeries(snaps)
  const perRepo = {}
  for (const id of Object.keys(byRepo)) {
    const g = computeRepoGrowth(byRepo[id], { nowMs: nowMs, createdAt: createdAt[id] })
    g.line = growthLine(g)
    g.title = growthTitle(g)
    perRepo[id] = g
  }
  const board = {}
  for (const w of GROWTH_WINDOWS) {
    const rows = []
    for (const id of Object.keys(perRepo)) {
      const x = perRepo[id].windows[w]
      if (!x) continue
      rows.push({
        repo_id: Number(id), full_name: names[id] || '', delta: x.delta, est: x.est,
        stars: perRepo[id].latestStars,
        text: (x.est ? '≈ ' : '') + (x.delta > 0 ? '+' : '') + x.delta,
      })
    }
    rows.sort((a, b) => (b.delta - a.delta) || (a.repo_id - b.repo_id))
    board[w] = rows.slice(0, limit)
  }
  // v0.4.21 热度地图 · 宏观层：每个窗口一张「整体状态」摘要（与升温徽标同口径：在涨仓里取前 hotPct%）
  //   统计诚实：中位数只用实测（est=false）且实测 ≥5 个才算；估算个数单独披露（estCount）
  const summary = {}
  for (const w of GROWTH_WINDOWS) {
    const rows = []
    for (const id of Object.keys(perRepo)) {
      const x = perRepo[id].windows[w]
      if (x) rows.push(x)
    }
    const n = rows.length
    const rising = rows.filter((x) => x.delta > 0).length
    const flat = rows.filter((x) => x.delta === 0).length
    const falling = rows.filter((x) => x.delta < 0).length
    const totalDelta = rows.reduce((a, x) => a + (Number(x.delta) || 0), 0)
    const estCount = rows.filter((x) => x.est).length
    const exact = rows.filter((x) => !x.est).map((x) => x.delta).sort((a, b) => a - b)
    const median = exact.length >= 5 ? exact[Math.floor(exact.length / 2)] : null
    const risingDeltas = rows.filter((x) => x.delta > 0).map((x) => x.delta).sort((a, b) => b - a)
    let threshold = null
    if (risingDeltas.length) {
      const k = Math.min(20, Math.max(1, Math.ceil(risingDeltas.length * hotPct / 100)))
      threshold = risingDeltas[k - 1]
    }
    summary[w] = { repos: n, rising, flat, falling, totalDelta, estCount, exactCount: exact.length, median, threshold, hotPct }
  }
  return { perRepo: perRepo, board: board, summary: summary }
}

/** 把涨幅对象格式化成一行文字（行内/详情用；没有数据返回 ''） */
export function growthLine(g) {
  if (!g) return ''
  const parts = []
  const fmt = (label, x) => {
    if (!x) return
    const sign = x.delta > 0 ? '+' : ''
    parts.push(label + ' ' + (x.est ? '≈ ' : '') + sign + x.delta)
  }
  fmt('周', g.windows && g.windows[7])
  fmt('月', g.windows && g.windows[30])
  fmt('季', g.windows && g.windows[90])
  if (!parts.length && g.interval) {
    const sign = g.interval.delta > 0 ? '+' : ''
    parts.push('区间 ' + sign + g.interval.delta + '（' + g.interval.days + ' 天）')
  }
  if (g.avgPerDay != null) {
    const sign = g.avgPerDay > 0 ? '+' : ''
    parts.push('均速 ' + sign + g.avgPerDay + '/天')
  }
  return parts.join(' · ')
}

/** 涨幅这一行的悬停说明（口径写清楚，不冒充） */
export function growthTitle(g) {
  if (!g) return ''
  const bits = []
  if (g.windows && g.windows[7]) bits.push('周/月/季 = 最近一次快照与 7/30/90 天前那一层的星数差')
  if (g.windows && (g.windows[7] && g.windows[7].est)) bits.push('带 ≈ 的是估算：快照还不够老，按基准层日均外推')
  if (g.interval && !(g.windows && g.windows[7])) bits.push('区间 = 首层到最新一层的变化')
  if (g.avgPerDay != null) bits.push(g.avgBasis === 'age' ? '均速 = 当前星数 ÷ 仓库年龄（历史平均，不是近期热度）' : '均速 = 观测区间内的日均')
  return bits.join('；')
}
