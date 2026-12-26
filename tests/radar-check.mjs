// D8-14 · 7-A 价值雷达纯函数红队：groupSnapshots / computeSignal / summarizeSignal。
// v0.4.21 B3：hot（「升温」）= 涨幅排前 topN 名（默认 10），不再用固定 5 星门槛。
// node tests/radar-check.mjs [--holdout]
import { groupSnapshots, computeSignal, summarizeSignal, DEFAULT_HOT_TOP_N } from '../lib/radar.mjs'

const holdout = process.argv.includes('--holdout')
let pass = 0, fail = 0
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m) } }

const row = (id, at, stars, forks = 0, language = 'Go', pushed = null) =>
  ({ repo_id: id, taken_at: at, stars, forks, language, pushed_at: pushed })

if (!holdout) {
  // 分组：同一 repo 多层快照按时间升序
  const g = groupSnapshots([row(1, '2026-12-20T00:00:00Z', 120), row(1, '2026-12-01T00:00:00Z', 100)])
  ok(g.get(1).length === 2, 'grouped 2 layers')
  ok(g.get(1)[0].stars === 100 && g.get(1)[1].stars === 120, 'sorted ascending')

  // 正常增量：100 → 128 = +28，只有一个在涨 → 必然进前 10 → hot
  const s = computeSignal([row(1, '2026-12-01T00:00:00Z', 100), row(1, '2026-12-20T00:00:00Z', 128)])
  ok(s['1'] && s['1'].deltaStars === 28 && s['1'].hot === true, 'delta 28 hot ' + JSON.stringify(s['1']))
  ok(s['1'].fromStars === 100 && s['1'].toStars === 128, 'from/to stars')
  ok(s['1'].from === '2026-12-01T00:00:00Z' && s['1'].to === '2026-12-20T00:00:00Z', 'from/to ts')

  // 只有一层 → 不产出（没有基线就没有结论）
  const one = computeSignal([row(2, '2026-12-20T00:00:00Z', 50)])
  ok(!one['2'], 'single layer yields nothing')

  // 排名制：三个仓涨幅 9 / 4 / 1，topN=1 只标最大的那个（旧版固定 5 星会把 ≥5 的都标亮）
  const rankRows = [
    row(3, '2026-12-01T00:00:00Z', 10), row(3, '2026-12-20T00:00:00Z', 19),
    row(4, '2026-12-01T00:00:00Z', 10), row(4, '2026-12-20T00:00:00Z', 14),
    row(5, '2026-12-01T00:00:00Z', 10), row(5, '2026-12-20T00:00:00Z', 11),
  ]
  const t1 = computeSignal(rankRows, { topN: 1 })
  ok(t1['3'].hot === true && t1['4'].hot === false && t1['5'].hot === false, 'topN=1 only the biggest riser is hot ' + JSON.stringify([t1['3'].hot, t1['4'].hot, t1['5'].hot]))
  const t2 = computeSignal(rankRows, { topN: 2 })
  ok(t2['3'].hot === true && t2['4'].hot === true && t2['5'].hot === false, 'topN=2 top two hot')
  ok(t1['4'].deltaStars === 4 && t1['4'].hot === false, 'non-hot riser still keeps its delta for ↑N')
  const all = computeSignal(rankRows)
  ok(all['3'].hot && all['4'].hot && all['5'].hot && DEFAULT_HOT_TOP_N === 10, 'default topN 10 → all 3 risers hot')

  // 并列涨幅：按 repo_id 升序，结果稳定
  const tie = computeSignal([
    row(8, '2026-12-01T00:00:00Z', 0), row(8, '2026-12-20T00:00:00Z', 5),
    row(7, '2026-12-01T00:00:00Z', 0), row(7, '2026-12-20T00:00:00Z', 5),
  ], { topN: 1 })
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

  // topN=0：谁都不算 hot，但增量信号还在
  const t0 = computeSignal([row(11, '2026-12-01T00:00:00Z', 0), row(11, '2026-12-20T00:00:00Z', 3)], { topN: 0 })
  ok(t0['11'] && t0['11'].deltaStars === 3 && t0['11'].hot === false, 'topN=0 keeps signal, hot false')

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
  // holdout：乱序输入 + 跨仓库混排 + topN 边界
  const mixed = computeSignal([
    row(2, '2026-12-10T00:00:00Z', 10), row(1, '2026-12-10T00:00:00Z', 500),
    row(1, '2026-12-01T00:00:00Z', 400), row(2, '2026-12-01T00:00:00Z', 5),
  ])
  ok(mixed['1'].deltaStars === 100 && mixed['2'].deltaStars === 5, 'mixed ordering ok')
  ok(mixed['1'].hot === true && mixed['2'].hot === true, 'both hot at default (2 risers <= 10)')
  const only1 = computeSignal([
    row(2, '2026-12-10T00:00:00Z', 10), row(1, '2026-12-10T00:00:00Z', 500),
    row(1, '2026-12-01T00:00:00Z', 400), row(2, '2026-12-01T00:00:00Z', 5),
  ], { topN: 1 })
  ok(only1['1'].hot === true && only1['2'].hot === false, 'holdout topN=1 only biggest')
  const s = summarizeSignal(mixed)
  ok(s.hotCount === 2 && s.totalDelta === 105, 'holdout summary ' + JSON.stringify(s))
}

console.log((holdout ? '== RADAR HOLDOUT ' : '== RADAR DEV ') + pass + '/' + (pass + fail) + ' ==')
if (fail) process.exit(1)
