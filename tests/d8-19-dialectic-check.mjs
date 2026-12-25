// D8-19-1 · 待处理页辩证卡（红队）。纯函数，不起库、不联网。
// node tests/d8-19-dialectic-check.mjs [--holdout]
import { buildCard, VERDICTS, CONFIDENCES, ABSTRAIT } from '../lib/dialectic.mjs'

const holdout = process.argv.includes('--holdout')
let pass = 0, fail = 0
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m) } }
const NOW = new Date('2026-12-24T00:00:00Z')
const d = (days) => new Date(NOW.getTime() - days * 86400000).toISOString()

const base = {
  full_name: 't/alpha', stargazers_count: 120, description: 'A tiny csv formatter',
  topics: 'csv,format', language: 'Python', value_level: 'low', category: '工具',
  user_note: null, stargazed_at: d(600),
}

if (!holdout) {
  // ① 久不推送 + 低价值 + 有三次快照且不涨 → 建议清理
  const A = buildCard({
    repo: { ...base, pushed_at: d(900) },
    snapshots: [{ taken_at: d(400), stars: 120 }, { taken_at: d(200), stars: 120 }, { taken_at: d(5), stars: 119 }],
    now: NOW,
  })
  ok(A.verdict === 'clean', 'A verdict clean got ' + A.verdict)
  ok(A.confidence === 'high', 'A confidence high got ' + A.confidence)

  // ② 30 天前刚推 + 高价值 + 有笔记 → 建议保留
  const B = buildCard({
    repo: { ...base, full_name: 't/beta', pushed_at: d(30), value_level: 'high', user_note: '我在这个仓的 issue 里问过 author 三个问题' },
    snapshots: [{ taken_at: d(400), stars: 800 }, { taken_at: d(5), stars: 1500 }],
    now: NOW,
  })
  ok(B.verdict === 'keep', 'B verdict keep got ' + B.verdict)
  ok(B.confidence === 'high', 'B confidence high got ' + B.confidence)

  // ③ 400 天未推 + 无描述无主题 + 只有一次快照 → 观察，且必须自陈"快照不足"
  const C = buildCard({
    repo: { ...base, full_name: 't/gamma', pushed_at: d(400), description: null, topics: null, value_level: 'undecided', stargazers_count: 40 },
    snapshots: [{ taken_at: d(5), stars: 40 }],
    now: NOW,
  })
  ok(C.verdict === 'watch', 'C verdict watch got ' + C.verdict)
  ok(C.confidence !== 'high', 'C confidence not high got ' + C.confidence)
  ok(/快照|次数|趋势/.test(C.uncertain), 'C uncertain mentions snapshot shortage: ' + C.uncertain)

  // ④ 边界：恰好 365 天未推，判定必须确定（同一输入两次结果一致）
  const E1 = buildCard({ repo: { ...base, pushed_at: d(365) }, snapshots: [], now: NOW })
  const E2 = buildCard({ repo: { ...base, pushed_at: d(365) }, snapshots: [], now: NOW })
  ok(JSON.stringify(E1) === JSON.stringify(E2), 'determinism at boundary')

  // ⑤ 未来时间戳（时钟漂移）不许崩、不许出负数天数
  const F = buildCard({ repo: { ...base, pushed_at: d(-5) }, snapshots: [], now: NOW })
  // 只查"距今 N 天"这一句不许为负（日期本身带减号，不能拿整行做正则）
  ok(typeof F.verdict === 'string' && /距今 0 天/.test(F.evidence.join(' ')) && !/距今 -\d+ 天/.test(F.evidence.join(' ')),
    'future timestamp clamps to 0: ' + F.evidence.join(' | '))

  // ⑥ 四段齐全 + 依据带数字 + 反方不是空话
  for (const [name, card] of [['A', A], ['B', B], ['C', C]]) {
    ok(VERDICTS.includes(card.verdict), name + ' verdict enum')
    ok(CONFIDENCES.includes(card.confidence), name + ' confidence enum')
    ok(Array.isArray(card.evidence) && card.evidence.length >= 3, name + ' evidence >=3 got ' + (card.evidence || []).length)
    ok(card.evidence.every((s) => /\d/.test(s)), name + ' every evidence has digits: ' + JSON.stringify(card.evidence))
    ok(typeof card.counter === 'string' && card.counter.length >= 12, name + ' counter substantial: ' + card.counter)
    ok(typeof card.judgement === 'string' && card.judgement.length >= 6, name + ' judgement: ' + card.judgement)
    ok(typeof card.uncertain === 'string' && card.uncertain.length >= 4, name + ' uncertain: ' + card.uncertain)
  }

  // ⑦ 禁抽象名词（维护者原话：不要用抽象名词）
  const all = [A, B, C].map((c) => [c.counter, c.judgement, c.uncertain, ...c.evidence].join(' ')).join(' ')
  for (const w of ABSTRAIT) ok(!all.includes(w), 'no abstract word: ' + w)

  // ⑧ 依据里必须出现"最后推送距今 N 天"这类具体事实
  ok(/最后推送/.test(A.evidence.join(' ')), 'A evidence mentions last push')
  ok(/星标|★/.test(A.evidence.join(' ')), 'A evidence mentions stars')

  // ⑨ 自动摘要（「是什么：…」）不得当成人工笔记 —— 真库 129 个仓踩出来的失真
  const G = buildCard({
    repo: { ...base, full_name: 't/delta', pushed_at: d(400), value_level: 'low', user_note: '是什么：一个把 markdown 转成 pdf 的小工具（CLI）' },
    snapshots: [{ taken_at: d(300), stars: 100 }, { taken_at: d(5), stars: 100 }],
    now: NOW,
  })
  ok(!/你曾在这个仓上写下/.test(G.counter), 'auto summary is not a human note: ' + G.counter)
  ok(G.verdict === 'clean', 'auto-summary repo still clean got ' + G.verdict)

  // ⑩ 净判断里不许出现「未知的星标变化」这类占位词（真库 scrapy 卡面踩出来的）
  const judgeAll = [A.judgement, B.judgement, C.judgement, G.judgement].join(' | ')
  ok(!/未知的星标变化|有 未知/.test(judgeAll), 'judgement has no 未知 filler: ' + judgeAll)
} else {
  // holdout：换一套完全不同的仓与数字，规则不许依赖 dev 夹具
  const H1 = buildCard({
    repo: { full_name: 'z/omega', pushed_at: d(1500), stargazers_count: 9, description: null, topics: null, language: null, value_level: 'low', category: null, user_note: null, stargazed_at: d(1600) },
    snapshots: [{ taken_at: d(300), stars: 9 }, { taken_at: d(3), stars: 9 }],
    now: NOW,
  })
  ok(H1.verdict === 'clean', 'H1 clean got ' + H1.verdict)
  const H2 = buildCard({
    repo: { full_name: 'z/sigma', pushed_at: d(2), stargazers_count: 30000, description: 'kernel', topics: 'ai', language: 'C++', value_level: 'high', category: '框架', user_note: null, stargazed_at: d(50) },
    snapshots: [{ taken_at: d(300), stars: 20000 }, { taken_at: d(3), stars: 30000 }],
    now: NOW,
  })
  ok(H2.verdict === 'keep', 'H2 keep got ' + H2.verdict)
  ok(H2.evidence.length >= 3, 'H2 evidence >=3')
  const H3 = buildCard({ repo: { ...base, full_name: 'z/empty' }, snapshots: [], now: NOW })
  ok(typeof H3.uncertain === 'string' && H3.uncertain.length >= 4, 'H3 no snapshots still explains')
  ok(!/\bundefined\b|\bnull\b|\bNaN\b/.test(JSON.stringify(H3)), 'H3 no undefined/null/NaN leak')
}

console.log((holdout ? '== D8-19-1 HOLDOUT ' : '== D8-19-1 DEV ') + pass + '/' + (pass + fail) + ' ==')
if (fail) process.exit(1)
