// D8-14 · 7-A 价值雷达纯函数红队：groupSnapshots / computeSignal / summarizeSignal。
// node tests/radar-check.mjs [--holdout]
import { groupSnapshots, computeSignal, summarizeSignal, DEFAULT_STAR_THRESHOLD } from '../lib/radar.mjs'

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

  // 正常增量：100 → 128 = +28，超阈值 → hot
  const s = computeSignal([row(1, '2026-12-01T00:00:00Z', 100), row(1, '2026-12-20T00:00:00Z', 128)])
  ok(s['1'] && s['1'].deltaStars === 28 && s['1'].hot === true, 'delta 28 hot ' + JSON.stringify(s['1']))
  ok(s['1'].fromStars === 100 && s['1'].toStars === 128, 'from/to stars')
  ok(s['1'].from === '2026-12-01T00:00:00Z' && s['1'].to === '2026-12-20T00:00:00Z', 'from/to ts')

  // 只有一层 → 不产出（没有基线就没有结论）
  const one = computeSignal([row(2, '2026-12-20T00:00:00Z', 50)])
  ok(!one['2'], 'single layer yields nothing')

  // 阈值边界：正好等于阈值 → hot（>=）
  const eq = computeSignal([row(3, '2026-12-01T00:00:00Z', 10), row(3, '2026-12-20T00:00:00Z', 10 + DEFAULT_STAR_THRESHOLD)])
  ok(eq['3'].hot === true, 'boundary == threshold is hot')
  const below = computeSignal([row(4, '2026-12-01T00:00:00Z', 10), row(4, '2026-12-20T00:00:00Z', 10 + DEFAULT_STAR_THRESHOLD - 1)])
  ok(below['4'].hot === false, 'below threshold not hot')

  // 负增量（掉星）：按规则不出信号（防噪音：雷达只报"涨"）
  const neg = computeSignal([row(5, '2026-12-01T00:00:00Z', 200), row(5, '2026-12-20T00:00:00Z', 190)])
  ok(!neg['5'], 'negative delta yields no signal')
  // 有增量但没到阈值 → 出信号但 hot=false（给 UI 显示 "+3" 用）
  const small = computeSignal([row(9, '2026-12-01T00:00:00Z', 10), row(9, '2026-12-20T00:00:00Z', 13)])
  ok(small['9'] && small['9'].deltaStars === 3 && small['9'].hot === false, 'small delta kept, not hot')

  // 新语言：旧层空 → 新层有（这是"新信号"，即使没涨星也报）
  const lang = computeSignal([row(6, '2026-12-01T00:00:00Z', 1, 0, null), row(6, '2026-12-20T00:00:00Z', 1, 0, 'Rust')])
  ok(lang['6'] && lang['6'].newLanguage === 'Rust' && lang['6'].hot === true, 'newLanguage detected ' + JSON.stringify(lang['6']))
  // 已知语言换名（Go→Rust）不算新语言信号，按涨星规则走
  const lang2 = computeSignal([row(10, '2026-12-01T00:00:00Z', 1, 0, 'Go'), row(10, '2026-12-20T00:00:00Z', 1, 0, 'Rust')])
  ok(!lang2['10'], 'language rename alone yields no signal')

  // 自定义阈值
  const custom = computeSignal([row(7, '2026-12-01T00:00:00Z', 0), row(7, '2026-12-20T00:00:00Z', 3)], { threshold: 3 })
  ok(custom['7'].hot === true, 'custom threshold')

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
  // holdout：乱序输入 + 跨仓库混排 + 阈值负值
  const mixed = computeSignal([
    row(2, '2026-12-10T00:00:00Z', 10), row(1, '2026-12-10T00:00:00Z', 500),
    row(1, '2026-12-01T00:00:00Z', 400), row(2, '2026-12-01T00:00:00Z', 5),
  ])
  ok(mixed['1'].deltaStars === 100 && mixed['2'].deltaStars === 5, 'mixed ordering ok')
  ok(mixed['1'].hot === true && mixed['2'].hot === true, 'both hot at default')
  const negT = computeSignal([row(3, '2026-12-01T00:00:00Z', 0), row(3, '2026-12-20T00:00:00Z', 1)], { threshold: -1 })
  ok(negT['3'].hot === true, 'negative threshold tolerated')
  const s = summarizeSignal(mixed)
  ok(s.hotCount === 2 && s.totalDelta === 105, 'holdout summary ' + JSON.stringify(s))
}

console.log((holdout ? '== RADAR HOLDOUT ' : '== RADAR DEV ') + pass + '/' + (pass + fail) + ' ==')
if (fail) process.exit(1)
