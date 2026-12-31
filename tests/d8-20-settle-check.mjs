/**
 * D8-20-3 验收：「该看一眼」v2（事件驱动：不设到期、不按天数催）
 *   node tests/d8-20-settle-check.mjs [--holdout] [--json]
 *
 * v2（2026-12-26 20:22 维护者质问后重做）：
 *   · 信号只有两个客观事实：archived（仓库被归档）、dropped（比上次快照明显掉星）
 *   · 没有 90 天轮转、没有「没写用途」主动催；2026-12-31 维护者判决：连 organize 统计也撤掉（只是提醒旧债务，没意义）
 *   · 「忽略这次」按原因静音：同一原因不再提，出现新原因仍提醒
 */
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { computeSettle, MAX_ITEMS, DROP_MIN, DROP_PCT, templateNote } from '../lib/settle.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const holdout = process.argv.includes('--holdout')
const jsonOut = process.argv.includes('--json')
const store = []
function check(name, fn) {
  try { fn(); store.push({ name, ok: true }) } catch (e) { store.push({ name, ok: false, error: (e && e.message) || String(e) }) }
}
function eq(a, b, l) { if (a !== b) throw new Error((l || 'value') + ': 期望 ' + JSON.stringify(b) + '，实际 ' + JSON.stringify(a)) }
function ok(v, l) { if (!v) throw new Error(l || '断言失败') }

const NOW = '2026-12-24T00:00:00Z'
function days(n) { return new Date(Date.parse(NOW) - n * 86400000).toISOString().replace(/\.\d{3}Z$/, 'Z') }

/** 造一条 fact：默认普通仓（未归档、无意图、模板备注） */
function fact(id, extra) {
  return Object.assign({
    repo_id: id,
    full_name: 'r/' + id,
    category: '工具',
    user_note: '做什么：一个测试仓库',
    intent: null,
    archived: 0,
    pushed_at: days(30),
    created_at: days(200),
    status: 'pending',
  }, extra || {})
}
/** 两层快照：from → to */
function snaps(from, to) {
  return [{ taken_at: days(10), stars: from }, { taken_at: days(1), stars: to }]
}

function main() {
  // —— A. 模板句识别（判"有没有人真的写过"）
  check('模板句「做什么：…」被识别', () => {
    ok(templateNote('做什么：一个测试仓库'))
    ok(templateNote('  做什么: 冒号半角也算'))
  })
  check('模板句「是什么：…」也被识别', () => {
    ok(templateNote('是什么：Python 界的经典'))
    ok(templateNote('是什么:半角冒号'))
  })
  check('自己写的备注不算模板句', () => {
    ok(!templateNote('我要拿它做 OmniNexus 的检索层'))
    ok(!templateNote(''))
    ok(!templateNote(null))
  })

  // —— B. 事件信号：archived
  check('仓库被作者设只读（archived=1）→ 记「作者设只读」', () => {
    const r = computeSettle({ facts: [fact(1, { archived: 1 })], snapsByRepo: {}, nowIso: NOW })
    eq(r.total, 1)
    eq(r.items[0].reasons[0], 'archived')
    ok(/作者设只读 1/.test(r.summary.text), r.summary.text)
    ok(/设为只读、不再更新/.test(r.items[0].detail[0]), r.items[0].detail[0])
    ok(!/归档/.test(r.summary.text) && !/归档/.test(r.items[0].detail[0]), '文案里不再出现「归档」（维护者：听起来像自己归档的）')
  })
  check('未归档 → 不进清单（没有任何到期催办）', () => {
    const r = computeSettle({ facts: [fact(1)], snapsByRepo: {}, nowIso: NOW })
    eq(r.total, 0)
    ok(/没有需要看的/.test(r.summary.text), r.summary.text)
  })

  // —— C. 事件信号：dropped（明显掉星才算）
  check('明显掉星（100 → 90）→ 记「掉星」并写清颗数', () => {
    const r = computeSettle({ facts: [fact(1)], snapsByRepo: { 1: snaps(100, 90) }, nowIso: NOW })
    eq(r.total, 1)
    eq(r.items[0].reasons[0], 'dropped')
    ok(/掉星 10 颗/.test(r.items[0].detail[0]), r.items[0].detail[0])
  })
  check('只掉 1 星不算（100 → 99）——避免噪音', () => {
    const r = computeSettle({ facts: [fact(1)], snapsByRepo: { 1: snaps(100, 99) }, nowIso: NOW })
    eq(r.total, 0)
  })
  check('小仓掉 2 星（10 → 8）算（≥ max(' + DROP_MIN + ', 10×' + DROP_PCT + ')）', () => {
    const r = computeSettle({ facts: [fact(1)], snapsByRepo: { 1: snaps(10, 8) }, nowIso: NOW })
    eq(r.total, 1)
  })
  check('大仓掉 1%（10000 → 9900）才算，掉 50 不算', () => {
    const a = computeSettle({ facts: [fact(1)], snapsByRepo: { 1: snaps(10000, 9950) }, nowIso: NOW })
    const b = computeSettle({ facts: [fact(1)], snapsByRepo: { 1: snaps(10000, 9900) }, nowIso: NOW })
    eq(a.total, 0)
    eq(b.total, 1)
  })
  check('只有一层快照 / 没快照 → 掉星静默（没有基线不下结论）', () => {
    const one = computeSettle({ facts: [fact(1)], snapsByRepo: { 1: [{ taken_at: days(1), stars: 50 }] }, nowIso: NOW })
    eq(one.total, 0)
    const none = computeSettle({ facts: [fact(1)], snapsByRepo: {}, nowIso: NOW })
    eq(none.total, 0)
  })

  // —— D. 不设到期：确认/保留/很久没碰 都不再轮转（v1 的周期性债务已废）
  check('已确认 + 400 天没碰 + 无客观变化 → 不回来（没有 90 天轮转）', () => {
    const r = computeSettle({ facts: [fact(1, { status: 'confirmed', intent: 'x' })], snapsByRepo: {}, nowIso: NOW })
    eq(r.total, 0)
  })
  check('已确认但仓库被归档 → 照样提（事实不能被确认盖掉）', () => {
    const r = computeSettle({ facts: [fact(1, { status: 'confirmed', archived: 1 })], snapsByRepo: {}, nowIso: NOW })
    eq(r.total, 1)
  })
  check('长期停更（pushed_at 2019 年）不再单独当提醒信号（固定组评审：砍）', () => {
    const r = computeSettle({ facts: [fact(1, { pushed_at: '2019-01-01T00:00:00Z' })], snapsByRepo: {}, nowIso: NOW })
    eq(r.total, 0)
  })

  // —— E. 「没写用途」/ organize 已撤（2026-12-31 维护者判决：只是提醒旧债务，没意义）
  check('computeSettle 不再输出 organize（返回值与 summary 都没有）', () => {
    const r = computeSettle({ facts: [fact(1), fact(2, { intent: '用在检索层' })], snapsByRepo: {}, nowIso: NOW })
    eq(r.total, 0)
    ok(!('organize' in r), '返回值里不该再有 organize')
    ok(!('organize' in r.summary), 'summary 里不该再有 organize')
  })
  check('没写用途的仓不会被自动列进清理清单（不催）', () => {
    const r = computeSettle({ facts: [fact(1, { user_note: null, intent: null }), fact(2, { user_note: '做什么：一个测试仓库', intent: null })], snapsByRepo: {}, nowIso: NOW })
    eq(r.total, 0)
  })
  check('templateNote 纯函数仍保留（识别 AI 模板句，供别处复用）', () => {
    ok(templateNote('做什么：x') === true && templateNote('我要拿它做检索层') === false)
  })

  // —— F. 「忽略这次」按原因静音：同原因不再提，新原因仍提醒
  check('忽略了 archived → 归档原因不再提', () => {
    const r = computeSettle({ facts: [fact(1, { archived: 1 })], snapsByRepo: {}, muted: { 1: 'archived' }, nowIso: NOW })
    eq(r.total, 0)
  })
  check('忽略了 archived，后来又掉星 → 仍提醒（只显示新原因 dropped）', () => {
    const r = computeSettle({ facts: [fact(1, { archived: 1 })], snapsByRepo: { 1: snaps(100, 80) }, muted: { 1: 'archived' }, nowIso: NOW })
    eq(r.total, 1)
    eq(JSON.stringify(r.items[0].reasons), JSON.stringify(['dropped']))
  })
  check('muted 传数组（整仓静音）→ 不出现', () => {
    const r = computeSettle({ facts: [fact(1, { archived: 1 })], snapsByRepo: {}, muted: [1], nowIso: NOW })
    eq(r.total, 0)
    eq(r.summary.muted, 1)
  })

  // —— G. 封顶与排序
  check('封顶 ' + MAX_ITEMS + ' 条：25 个归档仓 → total 25 / items 20 / ids 20 / truncated', () => {
    const facts = []
    for (let i = 1; i <= 25; i++) facts.push(fact(i, { archived: 1 }))
    const r = computeSettle({ facts, snapsByRepo: {}, nowIso: NOW })
    eq(r.total, 25)
    eq(r.items.length, MAX_ITEMS)
    eq(r.ids.length, MAX_ITEMS)
    eq(r.truncated, true)
  })
  check('排序：归档在掉星之前；同级按 repo_id 升序（稳定）', () => {
    const facts = [fact(5, { archived: 1 }), fact(2, { archived: 1 }), fact(9)]
    const r = computeSettle({ facts, snapsByRepo: { 9: snaps(100, 50) }, nowIso: NOW })
    eq(JSON.stringify(r.items.map((x) => x.repo_id)), JSON.stringify([2, 5, 9]))
  })
  check('空库不炸', () => {
    const r = computeSettle({ facts: [], snapsByRepo: {}, nowIso: NOW })
    eq(r.total, 0)
    eq(r.items.length, 0)
  })

  // —— H. 接线（只读，且不新增页签）
  check('宿主 /list 返回 settle 段（事件驱动接线）', () => {
    const src = readFileSync(join(HERE, '..', 'lib', 'index.mjs'), 'utf8')
    ok(src.includes('computeSettle'), 'index 没接 computeSettle')
    ok(src.includes('snapsByRepo'), 'index 没传快照（掉星信号会失效）')
    ok(src.includes("op IN ('mute','unmute')"), 'index 没读静音审计')
    ok(src.includes('/dsh-star-curator/settle/mute'), 'index 缺静音路由')
    ok(/\bsettle,\s*\n?\s*\}\)/.test(src) || src.includes('settle,') && src.includes('pendingAt'), 'list 返回里没有 settle 字段')
  })
  check('前端有「作者设只读/掉星」「忽略这次」入口；「没写用途」视图已撤（不新增页签）', () => {
    const src = readFileSync(join(HERE, '..', 'client.js'), 'utf8')
    ok(src.includes('作者设只读/掉星 '), '前端缺「作者设只读/掉星」入口（由「该一眼」改名，去「归档」词）')
    ok(src.includes('忽略这次'), '前端缺「忽略这次」按钮')
    ok(!src.includes('没写用途 '), '「没写用途」视图入口应已撤掉（12-31 判决）')
    ok(!/settle\.organize/.test(src), '前端不应再读 settle.organize')
  })

  // —— I. holdout：边界
  if (holdout) {
    check('HO：掉星正好等于门槛（10 → 8，门槛 2）算', () => {
      const r = computeSettle({ facts: [fact(1)], snapsByRepo: { 1: snaps(10, 8) }, nowIso: NOW })
      eq(r.total, 1)
    })
    check('HO：快照乱序传入也能取到最近两层', () => {
      const r = computeSettle({ facts: [fact(1)], snapsByRepo: { 1: [{ taken_at: days(1), stars: 80 }, { taken_at: days(10), stars: 100 }] }, nowIso: NOW })
      eq(r.total, 1)
    })
    check('HO：坏时间字符串 / 缺字段不炸', () => {
      const r = computeSettle({ facts: [fact(1, { archived: null, pushed_at: 'not-a-date' })], snapsByRepo: { 1: [{ taken_at: 'bad', stars: 1 }, { taken_at: 'also-bad', stars: 2 }] }, nowIso: NOW })
      ok(r.total >= 0)
    })
    check('HO：muted 为逗号串多原因时逐个过滤', () => {
      const r = computeSettle({ facts: [fact(1, { archived: 1 })], snapsByRepo: { 1: snaps(100, 10) }, muted: { 1: 'archived,dropped' }, nowIso: NOW })
      eq(r.total, 0)
    })
  }

  const failed = store.filter((x) => !x.ok)
  const passed = store.length - failed.length
  if (jsonOut) console.log(JSON.stringify({ total: store.length, passed, failed: failed.length, store }, null, 2))
  else {
    for (const x of store) console.log((x.ok ? '  ok   ' : '  FAIL ') + x.name + (x.ok ? '' : ' → ' + x.error))
    console.log('\n== D8-20-3 该看一眼 v2 · ' + (holdout ? 'HOLDOUT ' : 'DEV ') + passed + '/' + store.length + ' 通过 ==')
    if (failed.length) console.log('失败项：\n' + failed.map((f) => ' - ' + f.name + ' → ' + f.error).join('\n'))
  }
  process.exit(failed.length ? 1 : 0)
}

main()
