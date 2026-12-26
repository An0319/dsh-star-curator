// D8-14 · 7-A 价值雷达纯函数红队：groupSnapshots / computeSignal / summarizeSignal。
// v0.4.21 B3：hot（「升温」）= 在涨的仓里按涨幅取前 pct%（默认 10%，至少 1 个、最多 20 个）——自适应分位，不写死名次。
// node tests/radar-check.mjs [--holdout]
import { groupSnapshots, computeSignal, summarizeSignal, DEFAULT_HOT_PCT, HOT_MIN, HOT_MAX } from '../lib/radar.mjs'

const holdout = process.argv.includes('--holdout')
let pass = 0, fail = 0
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m) } }

const row = (id, at, stars, forks = 0, language = 'Go', pushed = null) =>
  ({ repo_id: id, taken_at: at, stars, forks, language, pushed_at: pushed })
const riser = (id, delta, base = 10) => [
  row(id, '2026-12-01T00:00:00Z', base), row(id, '2026-12-20T00:00:00Z', base + delta),
]

if (!holdout) {
  // 分组：同一 repo 多层快照按时间升序
  const g = groupSnapshots([row(1, '2026-12-20T00:00:00Z', 120), row(1, '2026-12-01T00:00:00Z', 100)])
  ok(g.get(1).length === 2, 'grouped 2 layers')
  ok(g.get(1)[0].stars === 100 && g.get(1)[1].stars === 120, 'sorted ascending')

  // 正常增量：100 → 128 = +28，只有一个在涨 → 必然算 hot（至少 1 个）
  const s = computeSignal([row(1, '2026-12-01T00:00:00Z', 100), row(1, '2026-12-20T00:00:00Z', 128)])
  ok(s['1'] && s['1'].deltaStars === 28 && s['1'].hot === true, 'delta 28 hot ' + JSON.stringify(s['1']))
  ok(s['1'].fromStars === 100 && s['1'].toStars === 128, 'from/to stars')
  ok(s['1'].from === '2026-12-01T00:00:00Z' && s['1'].to === '2026-12-20T00:00:00Z', 'from/to ts')

  // 只有一层 → 不产出（没有基线就没有结论）
  const one = computeSignal([row(2, '2026-12-20T00:00:00Z', 50)])
  ok(!one['2'], 'single layer yields nothing')

  // 自适应分位：3 个仓在涨（+9 / +4 / +1），默认 10% → ceil(0.3)=1 → 只亮最大的
  // （旧的固定「前 10 名」会把 3 个全点亮；旧的固定 5 星会把 +9 点亮、+4 以下不亮）
  const rankRows = [].concat(riser(3, 9), riser(4, 4), riser(5, 1))
  const t10 = computeSignal(rankRows)
  ok(t10['3'].hot === true && t10['4'].hot === false && t10['5'].hot === false, 'default 10% on 3 risers → only the biggest is hot ' + JSON.stringify([t10['3'].hot, t10['4'].hot, t10['5'].hot]))
  const t50 = computeSignal(rankRows, { pct: 50 })
  ok(t50['3'].hot === true && t50['4'].hot === true && t50['5'].hot === false, 'pct=50 on 3 risers → ceil(1.5)=2 hot')
  const t100 = computeSignal(rankRows, { pct: 100 })
  ok(t100['3'].hot && t100['4'].hot && t100['5'].hot, 'pct=100 on 3 risers → all 3 hot')
  ok(t10['4'].deltaStars === 4 && t10['4'].hot === false, 'non-hot riser still keeps its delta for ↑N')

  // 尺度无关：同样 10% 分位，在涨的仓越多，亮的名额按比例变多（不是写死 10 个）
  const many = (n) => { const a = []; for (let i = 1; i <= n; i++) a.push(...riser(1000 + i, i)); return a }
  const h100 = computeSignal(many(100))
  ok(Object.values(h100).filter((v) => v.hot).length === 10, '100 risers @10% → 10 hot')
  ok(h100['1100'].hot === true && h100['1091'].hot === true && h100['1090'].hot === false, '100 risers @10% → top 10 only (delta 100..91)')
  const h300 = computeSignal(many(300))
  ok(Object.values(h300).filter((v) => v.hot).length === HOT_MAX, '300 risers @10% → capped at HOT_MAX (' + HOT_MAX + ')')
  const h3 = computeSignal(many(3))
  ok(Object.values(h3).filter((v) => v.hot).length === 1, '3 risers @10% → 1 hot (not all 3)')

  // 并列涨幅：按 repo_id 升序，结果稳定
  const tie = computeSignal([].concat(riser(8, 5, 0), riser(7, 5, 0)))
  ok(tie['7'].hot === true && tie['8'].hot === false, 'ties resolved by repo_id ascending')

  // 负增量（掉星）：不出信号（雷达只报"涨"）
  const neg = computeSignal([row(9, '2026-12-01T00:00:00Z', 200), row(9, '2026-12-20T00:00:00Z', 190)])
  ok(!neg['9'], 'negative delta yields no signal')

  // 新语言：旧层空 → 新层有（单独信号，不算 hot）
  const lang = computeSignal([row(6, '2026-12-01T00:00:00Z', 1, 0, null), row(6, '2026-12-20T00:00:00Z', 1, 0, 'Rust')])
  ok(lang['6'] && lang['6'].newLanguage === 'Rust' && lang['6'].hot === false, 'newLanguage detected, not hot ' + JSON.stringify(lang['6']))
  // 已知语言换名（Go→Rust）不算新语言信号，按涨星规则走
  const lang2 = computeSignal([row(10, '2026-12-01T00:00:00Z', 1, 0, 'Go'), row(10, '2026-12-20T00:00:00Z', 1, 0, 'Rust')])
  ok(!lang2['10'], 'language rename alone yields no signal')

  // pct=0：谁都不算 hot，但增量信号还在
  const t0 = computeSignal([row(11, '2026-12-01T00:00:00Z', 0), row(11, '2026-12-20T00:00:00Z', 3)], { pct: 0 })
  ok(t0['11'] && t0['11'].deltaStars === 3 && t0['11'].hot === false, 'pct=0 keeps signal, hot false')

  // 常量
  ok(DEFAULT_HOT_PCT === 10 && HOT_MIN === 1 && HOT_MAX === 20, 'defaults: pct 10 / min 1 / max 20')

  // 汇总
  const sum = summarizeSignal(Object.assign({}, s, neg))
  ok(sum.hotCount === 1, 'summary hotCount ' + JSON.stringify(sum))
  ok(sum.totalDelta === 28, 'summary totalDelta ' + JSON.stringify(sum))
  ok(summarizeSignal({}).hotCount === 0, 'empty summary safe')
  ok(summarizeSignal(null).hotCount === 0, 'null summary safe')

  // 脏数据不炸：缺 stars / 时间相同
  const dirty = computeSignal([{ repo_id: 8, taken_at: '2026-12-01T00:00:00Z' }, { repo_id: 8, taken_at: '2026-12-20T00:00:00Z', stars: 4 }])
  ok(dirty['8'] === undefined || Number.isFinite(dirty['8'].deltaStars), 'dirty rows tolerated ' + JSON.stringify(dirty['8']))
} else {
  // holdout：乱序输入 + 跨仓库混排 + 分位边界 + 上限
  const mixed = computeSignal([
    row(2, '2026-12-10T00:00:00Z', 10), row(1, '2026-12-10T00:00:00Z', 500),
    row(1, '2026-12-01T00:00:00Z', 400), row(2, '2026-12-01T00:00:00Z', 5),
  ])
  ok(mixed['1'].deltaStars === 100 && mixed['2'].deltaStars === 5, 'mixed ordering ok')
  ok(mixed['1'].hot === true && mixed['2'].hot === false, '2 risers @10% → ceil(0.2)=1 → only the bigger is hot')
  const both = computeSignal([
    row(2, '2026-12-10T00:00:00Z', 10), row(1, '2026-12-10T00:00:00Z', 500),
    row(1, '2026-12-01T00:00:00Z', 400), row(2, '2026-12-01T00:00:00Z', 5),
  ], { pct: 51 })
  ok(both['1'].hot === true && both['2'].hot === true, '2 risers @51% → ceil(1.02)=2 → both hot')
  const ten = []
  for (let i = 1; i <= 10; i++) ten.push(...riser(i, i))
  const h = computeSignal(ten)
  ok(Object.values(h).filter((v) => v.hot).length === 1 && h['10'].hot === true, '10 risers @10% → ceil(1)=1 → top one only')
  const s = summarizeSignal(mixed)
  ok(s.hotCount === 1 && s.totalDelta === 105, 'holdout summary ' + JSON.stringify(s))
}

console.log((holdout ? '== RADAR HOLDOUT ' : '== RADAR DEV ') + pass + '/' + (pass + fail) + ' ==')
if (fail) process.exit(1)
