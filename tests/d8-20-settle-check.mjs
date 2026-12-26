/**
 * D8-20-3 验收：「该看一眼」沉降队列（只筛不判、只读不动）
 *   node tests/d8-20-settle-check.mjs [--holdout] [--json]
 *
 * 背景（真实数字）：库里 129 条复核状态全是 pending，一条没动过；备注 129/129 全是
 * 「做什么：…」这种 AI 模板句。人面对 129 条一条都不碰，筛成十几条才会真去看。
 * 这一格只做「把人不会主动想起来的那些，按理由捞出来」，不做任何自动处置。
 */
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { schemaSql } from './paths.mjs'
import { computeSettle, STALE_DAYS, LIB_GRACE_DAYS, templateNote } from '../lib/settle.mjs'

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

/** 造一条 fact：默认"沉默仓"——没有意图、备注是模板句 */
function fact(id, extra) {
  return Object.assign({
    repo_id: id,
    full_name: 'r/' + id,
    category: '工具',
    user_note: '做什么：一个测试仓库',
    intent: null,
    note_updated_at: null,
    created_at: days(200),
    status: 'pending',
  }, extra || {})
}

function main() {
  // —— A. 模板句识别（判"有没有人真的写过"）
  check('模板句「做什么：…」被识别', () => {
    ok(templateNote('做什么：一个测试仓库'))
    ok(templateNote('  做什么: 冒号半角也算'))
  })
  check('模板句「是什么：…」也被识别（真库 129 条全是这个前缀）', () => {
    ok(templateNote('是什么：Python 界的经典'))
    ok(templateNote('是什么:半角冒号'))
  })
  check('自己写的备注不算模板句', () => {
    ok(!templateNote('我要拿它做 OmniNexus 的检索层'))
    ok(!templateNote(''))
    ok(!templateNote(null))
  })

  // —— B. 无意图（腿 A：收藏了但从没想过干什么）
  check('意图为空 + 模板备注 → 记「无意图」', () => {
    const r = computeSettle({ facts: [fact(1)], auditLast: {}, nowIso: NOW })
    eq(r.groups.noIntent.length, 1)
    eq(r.groups.noIntent[0].reasons[0], 'no_intent')
  })
  check('写了意图 → 不进无意图组', () => {
    const r = computeSettle({ facts: [fact(1, { intent: '用在检索层' })], auditLast: {}, nowIso: NOW })
    eq(r.groups.noIntent.length, 0)
  })
  check('自己写过备注（非模板）→ 不算无意图（他已经想过）', () => {
    const r = computeSettle({ facts: [fact(1, { user_note: '我要拿它做检索层' })], auditLast: {}, nowIso: NOW })
    eq(r.groups.noIntent.length, 0)
  })
  check('刚确认/保留过（90 天内）不会立刻回来（冷却期）', () => {
    const r = computeSettle({ facts: [fact(1, { status: 'confirmed', intent: 'x' }), fact(2, { status: 'kept', intent: 'x' })], auditLast: { 1: days(10), 2: days(10) }, nowIso: NOW })
    eq(r.groups.stale.length, 0)
  })
  check('已确认但 90 天没碰 → 按陈旧回来（v0.4.21 B2：确认≠永久免打扰）', () => {
    const r = computeSettle({ facts: [fact(1, { status: 'confirmed', intent: 'x' })], auditLast: { 1: days(STALE_DAYS + 5) }, nowIso: NOW })
    eq(r.groups.stale.length, 1)
  })

  // —— C. 陈旧（腿 B：很久没碰过）
  check('错过人工改动 ≥ ' + STALE_DAYS + ' 天 → 记「陈旧」', () => {
    const r = computeSettle({ facts: [fact(1, { intent: 'x' })], auditLast: { 1: days(STALE_DAYS + 5) }, nowIso: NOW })
    eq(r.groups.stale.length, 1)
  })
  check('刚碰过 → 不陈旧', () => {
    const r = computeSettle({ facts: [fact(1, { intent: 'x' })], auditLast: { 1: days(3) }, nowIso: NOW })
    eq(r.groups.stale.length, 0)
  })
  check('没审计记录时按入库时间算（且留 ' + LIB_GRACE_DAYS + ' 天宽限）', () => {
    const young = computeSettle({ facts: [fact(1, { intent: 'x', created_at: days(LIB_GRACE_DAYS - 10) })], auditLast: {}, nowIso: NOW })
    eq(young.groups.stale.length, 0, '库龄不足却判陈旧（刚整理完就催，是噪音）')
    const old = computeSettle({ facts: [fact(2, { intent: 'x', created_at: days(STALE_DAYS + 30) })], auditLast: {}, nowIso: NOW })
    eq(old.groups.stale.length, 1)
  })

  // —— D. 汇总口径
  check('summary 给出总数与两条腿的分项', () => {
    const r = computeSettle({
      // 1、2 是刚入库的沉默仓（只该进"无意图"）；3 是 400 天没碰的老仓（只该进"陈旧"）
      facts: [fact(1, { created_at: days(10) }), fact(2, { created_at: days(10) }), fact(3, { intent: 'x', created_at: days(10) })],
      auditLast: { 3: days(400) },
      nowIso: NOW,
    })
    eq(r.total, 3)
    eq(r.summary.noIntent, 2)
    eq(r.summary.stale, 1)
    ok(String(r.summary.text).includes('3'), 'summary 文本缺总数：' + r.summary.text)
  })
  check('一条仓只会出现一次（两条腿取并集去重）', () => {
    const r = computeSettle({ facts: [fact(1, { intent: null, created_at: days(400) })], auditLast: {}, nowIso: NOW })
    eq(r.total, 1)
    ok(r.items[0].reasons.length >= 2, '并集没合并理由：' + JSON.stringify(r.items[0].reasons))
  })
  check('整库都没写用途时不当清单用（降级为提示）', () => {
    const facts = []
    for (let i = 1; i <= 12; i++) facts.push(fact(i, { created_at: days(10) }))
    const r = computeSettle({ facts: facts, auditLast: {}, nowIso: NOW })
    eq(r.total, 0, '12 条全无意图被当成 12 条候选，等于没筛')
    ok(r.summary.hint && String(r.summary.hint).includes('12/12'), '没有全库提示：' + JSON.stringify(r.summary.hint))
  })
  check('少数没写用途时照常列出来（有区分力才算候选）', () => {
    const facts = []
    for (let i = 1; i <= 12; i++) facts.push(fact(i, { created_at: days(10), intent: i <= 9 ? '已想好用途' : null }))
    const r = computeSettle({ facts: facts, auditLast: {}, nowIso: NOW })
    eq(r.total, 3)
    eq(r.summary.hint, null)
  })
  check('空库不炸', () => {
    const r = computeSettle({ facts: [], auditLast: {}, nowIso: NOW })
    eq(r.total, 0)
    eq(r.items.length, 0)
  })

  // —— E. 接线（只读，且不新增页签）
  check('宿主 /list 返回 settle 段', () => {
    const src = readFileSync(join(HERE, '..', 'lib', 'index.mjs'), 'utf8')
    ok(src.includes('computeSettle'), 'index 没接 computeSettle')
    // 返回体是 Object.assign(vm, { ... settle })，因此查"赋了 settle 且在返回体里"
    ok(src.includes('settle = computeSettle'), 'index 里没算 settle')
    ok(/\bsettle,\s*\n?\s*\}\)/.test(src) || src.includes('settle,') && src.includes('pendingAt'), 'list 返回里没有 settle 字段')
  })
  check('前端有「该看一眼」入口（不新增页签）', () => {
    const src = readFileSync(join(HERE, '..', 'client.js'), 'utf8')
    ok(src.includes('该看一眼'), '前端缺入口文案')
  })

  // —— F. holdout：时间边界
  if (holdout) {
    check('HO：正好 ' + STALE_DAYS + ' 天算陈旧（边界含等号）', () => {
      const r = computeSettle({ facts: [fact(1, { intent: 'x' })], auditLast: { 1: days(STALE_DAYS) }, nowIso: NOW })
      eq(r.groups.stale.length, 1)
    })
    check('HO：未来时间戳（时钟漂移）不算陈旧也不炸', () => {
      const r = computeSettle({ facts: [fact(1, { intent: 'x' })], auditLast: { 1: '2030-01-01T00:00:00Z' }, nowIso: NOW })
      eq(r.groups.stale.length, 0)
    })
    check('HO：坏时间字符串不炸', () => {
      const r = computeSettle({ facts: [fact(1, { intent: 'x', created_at: 'not-a-date' })], auditLast: { 1: 'also-bad' }, nowIso: NOW })
      ok(r.total >= 0)
    })
  }

  const failed = store.filter((x) => !x.ok)
  const passed = store.length - failed.length
  if (jsonOut) console.log(JSON.stringify({ total: store.length, passed, failed: failed.length, store }, null, 2))
  else {
    for (const x of store) console.log((x.ok ? '  ok   ' : '  FAIL ') + x.name + (x.ok ? '' : ' → ' + x.error))
    console.log('\n== D8-20-3 该看一眼 · ' + (holdout ? 'HOLDOUT ' : 'DEV ') + passed + '/' + store.length + ' 通过 ==')
    if (failed.length) console.log('失败项：\n' + failed.map((f) => ' - ' + f.name + ' → ' + f.error).join('\n'))
  }
  process.exit(failed.length ? 1 : 0)
}

main()
