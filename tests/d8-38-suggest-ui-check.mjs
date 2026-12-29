/**
 * v0.4.23（2026-12-30 03:13 真机反馈「清理建议页 UI 很乱」）—— 专家评审后的版面：
 *   1) 按结论分组：建议清理（默认展开）在前；继续观察收进原生 <details>（建议清理为 0 时默认展开）；
 *   2) 卡片摘要先行：仓名 + 结论 + 置信度 + 一行净判断（去掉与结论标签重复的前缀）+ 去 GitHub 按钮；
 *   3) 依据 / 反方 / 我不确定 收进卡内折叠（点开看），五段内容一条不少；
 *   4) 每张卡都重复的那句「我不确定」抽到页脚说一次（其余不确定照原样留在卡里）；
 *   5) 页内仍只有 GitHub 一个按钮（打开仓库页，不代取消、不登记）。
 * 全假对象，不联网不碰真库。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const SRC = readFileSync(join(ROOT, 'client.js'), 'utf8')

let pass = 0, fail = 0
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m) } }
const eq = (a, b, m) => ok(a === b, m + '（期望 ' + JSON.stringify(b) + ' 实际 ' + JSON.stringify(a) + '）')
const has = (s, sub, m) => ok(String(s == null ? '' : s).includes(sub), m + '：缺 ' + JSON.stringify(sub))
const hasNot = (s, sub, m) => ok(!String(s == null ? '' : s).includes(sub), m + '：不应出现 ' + JSON.stringify(sub))

const ReactStub = {
  Fragment: 'Fragment',
  createElement(type, props, ...kids) {
    const p = props || {}
    const children = []
    const push = (k) => { if (Array.isArray(k)) k.forEach(push); else if (k != null && k !== false) children.push(k) }
    push(kids)
    if (children.length && p.children === undefined) p.children = children.length === 1 ? children[0] : children
    return { type, props: p, children }
  },
  useState(init) { return [typeof init === 'function' ? init() : init, () => {}] },
  useRef(v) { return { current: v } },
  useEffect() {}, useId() { return 'uid' },
  Component: class { constructor(p) { this.props = p || {} } setState() {} },
}
let cfg = null
globalThis.window = { __ModuleLoader__: { load(c) { cfg = c } } }
globalThis.document = { createElement: () => ({ setAttribute() {}, appendChild() {}, textContent: '' }), head: { appendChild() {} } }
await import(pathToFileURL(join(ROOT, 'client.js')).href)
const T = cfg.factory((n) => { if (n === 'react') return ReactStub; throw new Error('unexpected ' + n) }).__test

const textOf = (node, acc = []) => {
  if (node == null) return acc
  if (typeof node === 'string' || typeof node === 'number') { acc.push(String(node)); return acc }
  if (Array.isArray(node)) { node.forEach((n) => textOf(n, acc)); return acc }
  if (typeof node.type === 'function') { textOf(node.type(node.props), acc); return acc }
  ;(node.children || []).forEach((n) => textOf(n, acc))
  return acc
}
const findAll = (node, pred, acc = []) => {
  if (!node || typeof node !== 'object') return acc
  if (Array.isArray(node)) { node.forEach((n) => findAll(n, pred, acc)); return acc }
  if (typeof node.type === 'function') { findAll(node.type(node.props), pred, acc); return acc }
  if (pred(node)) acc.push(node)
  ;(node.children || []).forEach((n) => findAll(n, pred, acc))
  return acc
}
const byCls = (node, cls) => findAll(node, (n) => String((n.props && n.props.className) || '').split(/\s+/).includes(cls))
const isEl = (t) => (n) => n.type === t

const COMMON = T.SUG_UNSURE_COMMON
const card = (id, name, verdict, extra = {}) => Object.assign({
  repo_id: id, full_name: name,
  verdict, verdict_label: verdict === 'clean' ? '建议清理' : '继续观察',
  confidence: 'high', confidence_label: '高',
  evidence: ['最后推送在 2026-03-23，距今 280 天', '星标 921 个，收藏于 2026-04-18（254 天前）', '近 1 天星标 0（921 → 921）'],
  counter: '它的用途是对得上你收藏时的场景的，留着不占地方，删了要重新判断一次',
  judgement: (verdict === 'clean' ? '建议清理' : '继续观察') + '：280 天没更新、星标 921 且不涨',
  uncertain: '只有 1 次快照，涨星趋势算不出来；' + COMMON,
}, extra)

// ── A. 纯函数 ──
{
  eq(T.sugJudgeText(card(1, 'a/one', 'clean')), '280 天没更新、星标 921 且不涨', 'A1 净判断去掉与结论标签重复的「建议清理：」前缀')
  eq(T.sugJudgeText({ verdict_label: '继续观察', judgement: '继续观察：y' }), 'y', 'A2 继续观察同样去前缀')
  eq(T.sugJudgeText({ verdict_label: '建议清理', judgement: '另一句结论' }), '另一句结论', 'A3 没有前缀就原样保留')
  eq(T.sugJudgeText({}), '—', 'A4 空值给破折号')
  const p1 = T.sugUnsureParts({ uncertain: '只有 1 次快照，涨星趋势算不出来；' + COMMON })
  eq(p1.rest, '只有 1 次快照，涨星趋势算不出来', 'A5 共通句摘出去，其余不确定照原样留')
  eq(p1.common, true, 'A6 标出含共通句')
  const p2 = T.sugUnsureParts({ uncertain: COMMON })
  eq(p2.rest, '', 'A7 只有共通句时卡里不再重复')
  eq(p2.common, true, 'A8 仍标出含共通句')
  const p3 = T.sugUnsureParts({ uncertain: '我不知道你本地是不是还留着它的 clone' })
  eq(p3.rest, '我不知道你本地是不是还留着它的 clone', 'A9 措辞不同不当成共通句（不吞内容）')
  eq(p3.common, false, 'A10 措辞不同 common=false')
  eq(T.sugUnsureParts({}).rest, '', 'A11 空值安全')
  eq(T.sugUnsureParts({ uncertain: 'a；；' + COMMON + '；b' }).rest, 'a；b', 'A12 多段不确定按原顺序拼回')
}

// ── B. 分组：建议清理在前，继续观察收进 details ──
{
  const pending = [card(1, 'a/clean-one', 'clean'), card(2, 'b/watch-one', 'watch'), card(3, 'c/clean-two', 'clean'), card(4, 'd/watch-two', 'watch')]
  const tree = T.SuggestPage({ vm: { pending } })
  const cleanG = byCls(tree, 'gs-sug-gclean')[0]
  const watchG = byCls(tree, 'gs-sug-gwatch')[0]
  ok(!!cleanG && !!watchG, 'B1 两组都在：建议清理 / 继续观察')
  ok(byCls(tree, 'gs-sug-gclean').length === 1 && byCls(tree, 'gs-sug-gwatch').length === 1, 'B2 每组各一个')
  ok(tree.children.indexOf(cleanG) < tree.children.indexOf(watchG), 'B3 建议清理排在继续观察前面')
  has(textOf(byCls(cleanG, 'gs-sug-ghead')[0]).join('|'), '建议清理', 'B4 组头写「建议清理」')
  has(textOf(byCls(cleanG, 'gs-sug-ghead')[0]).join('|'), '2', 'B5 组头带本组个数 2')
  eq(byCls(cleanG, 'gs-sug-card').length, 2, 'B6 建议清理组里 2 张卡')
  eq(watchG.type, 'details', 'B7 继续观察用原生 details（零状态、可键盘展开）')
  ok(watchG.props.open !== true, 'B8 有建议清理时继续观察默认收起')
  eq(byCls(watchG, 'gs-sug-card').length, 2, 'B9 继续观察组里 2 张卡')
  const sum = findAll(watchG, isEl('summary'))[0]
  has(textOf(sum).join('|'), '继续观察', 'B10 折叠标题写「继续观察」')
  has(textOf(sum).join('|'), '2', 'B11 折叠标题带个数 2')
  has(textOf(sum).join('|'), '再攒一次快照再判', 'B12 折叠标题说明为什么是继续观察')
  hasNot(textOf(cleanG).join('|'), 'b/watch-one', 'B13 继续观察的卡不在建议清理组里')
  hasNot(textOf(watchG).join('|'), 'a/clean-one', 'B14 建议清理的卡不在继续观察组里')

  // 没有建议清理时，继续观察默认展开（否则页面只剩一行摘要）
  const onlyWatch = T.SuggestPage({ vm: { pending: [card(2, 'b/watch-one', 'watch')] } })
  eq(byCls(onlyWatch, 'gs-sug-gclean').length, 0, 'B15 没有建议清理时不出空组')
  eq(byCls(onlyWatch, 'gs-sug-gwatch')[0].props.open, true, 'B16 只剩继续观察时默认展开')
}

// ── C. 卡片：摘要先行 + 卡内折叠，五段内容一条不少 ──
{
  const c1 = card(1, 'a/clean-one', 'clean')
  const tree = T.SuggestPage({ vm: { pending: [c1] } })
  const cards = byCls(tree, 'gs-sug-card')
  eq(cards.length, 1, 'C1 一张卡')
  const el = cards[0]
  has(String(el.props.className), 'gs-sug-clean', 'C2 建议清理卡带 gs-sug-clean（结论标签用醒目色）')
  const idBox = byCls(el, 'gs-sug-id')[0]
  has(textOf(idBox).join('|'), 'a/clean-one', 'C3 卡头有仓名')
  has(textOf(idBox).join('|'), '建议清理', 'C4 卡头有结论标签')
  has(textOf(idBox).join('|'), '置信度高', 'C5 卡头有置信度')
  const judge = byCls(el, 'gs-sug-judge')[0]
  ok(!!judge, 'C6 有净判断摘要行')
  has(textOf(judge).join(''), '280 天没更新、星标 921 且不涨', 'C7 摘要行是净判断的理由')
  has(textOf(judge).join(''), '净判断', 'C8 摘要行标了「净判断」')
  hasNot(textOf(judge).join(''), '建议清理：建议清理', 'C9 摘要行不再重复结论词')

  const more = byCls(el, 'gs-sug-more')[0]
  ok(!!more && more.type === 'details', 'C10 依据/反方/我不确定 在卡内 details 折叠里')
  ok(more.props.open !== true, 'C11 卡内折叠默认收起')
  const sum = findAll(more, isEl('summary'))[0]
  has(textOf(sum).join(''), '依据 3 条', 'C12 折叠标题报依据条数')
  has(textOf(sum).join(''), '反方', 'C13 折叠标题点出反方（为什么可能该留）')
  has(textOf(sum).join(''), '我不确定', 'C14 有其余不确定时折叠标题点出我不确定')
  const ev = byCls(more, 'gs-sug-ev')[0]
  eq((ev && ev.children ? ev.children.length : 0), 3, 'C15 依据 3 条全在（ol 列表）')
  has(textOf(more).join('|'), '距今 280 天', 'C16 依据原文不变')
  has(textOf(more).join('|'), '反方', 'C17 反方在')
  has(textOf(more).join('|'), '它的用途是对得上你收藏时的场景的', 'C18 反方原文在')
  has(textOf(more).join('|'), '只有 1 次快照，涨星趋势算不出来', 'C19 其余不确定在')
  hasNot(textOf(more).join('|'), COMMON, 'C20 共通那句不在卡里重复')
  const pageText = textOf(tree).join('|')
  has(pageText, '我不确定', 'C21 页面里仍有「我不确定」')
  has(pageText, '每张卡的「我不确定」里都有一条共通的', 'C22 页脚统一交代共通那句')
  has(pageText, COMMON, 'C23 共通那句在页脚出现一次')
  has(pageText, '这一页只给判断依据，不提供任何一键取消', 'C24 页首短说明仍在（交互边界）')
  hasNot(pageText, '待处理', 'C25 页面不出现「待处理」')
  ok(!/dangerouslySetInnerHTML/.test(SRC), 'C26 不注入 HTML')

  // 只有共通句的卡：卡内不出现空的「我不确定」，折叠标题也不提
  const c2 = card(2, 'b/only-common', 'clean', { uncertain: COMMON })
  const t2 = T.SuggestPage({ vm: { pending: [c2] } })
  const m2 = byCls(t2, 'gs-sug-more')[0]
  hasNot(textOf(m2).join('|'), '我不确定', 'C27 不确定只有共通句时卡内不出现「我不确定」')
  has(textOf(t2).join('|'), COMMON, 'C28 共通句仍在页脚出现')
  // 没有 uncertain 字段的旧卡也不炸
  const c3 = card(3, 'c/no-uncertain', 'watch', { uncertain: '' })
  ok(textOf(T.SuggestPage({ vm: { pending: [c3] } })).join('|').includes('c/no-uncertain'), 'C29 缺 uncertain 的卡照常渲染')
}

// ── D. 按钮：每卡一个，仍只打开 GitHub，不代取消 ──
{
  const opened = []
  globalThis.window.open = (u) => opened.push(u)
  const tree = T.SuggestPage({ vm: { pending: [card(1, 'a/one', 'clean'), card(2, 'b/two', 'watch')] } })
  const btns = findAll(tree, isEl('button'))
  eq(btns.length, 2, 'D1 两张卡共两个按钮（每卡一个，页内没有别的按钮）')
  eq(textOf(btns[0]).join(''), '去 GitHub 取消星标', 'D2 按钮文案说清是去 GitHub 自己取消')
  has(String(btns[0].props.title || ''), '不会替你取消', 'D3 悬停说明本页不代取消')
  btns[0].props.onClick()
  eq(opened[0], 'https://github.com/a/one', 'D4 点击打开对应仓库的 GitHub 页')
  btns[1].props.onClick()
  eq(opened[1], 'https://github.com/b/two', 'D5 第二张卡同理')
  const labels = btns.map((b) => textOf(b).join(''))
  ok(!labels.includes('同意取消') && !labels.includes('暂缓') && !labels.includes('保留') && !labels.includes('我已处理'), 'D6 没有任何取消/暂缓/保留/我已处理按钮')
  eq(findAll(tree, (n) => n.type === 'button' && /取消/.test(textOf(n).join(''))).length, 2, 'D7 带「取消」字样的按钮只有「去 GitHub 取消星标」两个')
}

// ── E. 说明折叠块与空态不回归 ──
{
  const card1 = card(1, 'a/one', 'clean')
  const tree = T.SuggestPage({ vm: { pending: [card1] } })
  const helps = findAll(tree, (n) => n.type === 'details' && String(n.props && n.props.className || '').includes('gs-suggest-help'))
  eq(helps.length, 1, 'E1 仍只有一个「这页怎么算出来的？」折叠块')
  ok(helps[0].props.open !== true, 'E2 说明折叠块仍默认收起')
  has(textOf(helps[0]).join('|'), '逐仓跑一遍本地固定规则打分', 'E3 打分机制说明仍在')
  has(textOf(helps[0]).join('|'), '不给一键取消', 'E4 交互边界仍在')
  const empty = T.SuggestPage({ vm: { pending: [] } })
  has(textOf(empty).join('|'), '没有需要处理的仓', 'E5 空态不变')
  eq(findAll(empty, isEl('details')).length, 1, 'E6 空态只有说明一个 details')
  eq(findAll(empty, isEl('button')).length, 0, 'E7 空态没有按钮')
  const empty2 = T.SuggestPage({ vm: { pending: [], suggestions: [{ id: 5, full_name: 'a/one', status: 'proposed' }] } })
  has(textOf(empty2).join('|'), '旧建议记录', 'E8 空态旧记录提示仍在')
}

// ── F. 样式与契约 ──
{
  const need = ['.dshw .gs-sug-note{', '.dshw .gs-sug-group{', '.dshw .gs-sug-ghead{', '.dshw .gs-sug-card{', '.dshw .gs-sug-judge{', '.dshw .gs-sug-more>summary{', '.dshw .gs-sug-ev{', '.dshw .gs-sug-line{', '.dshw .gs-sug-foot{']
  need.forEach((s, i) => ok(SRC.includes(s), 'F' + (i + 1) + ' 样式已定义 ' + s))
  ok(SRC.includes('.dshw .gs-sug-clean .gs-sug-verdict{'), 'F10 建议清理结论标签单独配色')
  ok(SRC.includes('details.gs-sug-gwatch>summary::-webkit-details-marker{display:none}'), 'F11 继续观察折叠去掉原生三角（用 ▸/▾）')
  ok(SRC.includes('h(SUG_UNSURE_COMMON)') || SRC.includes('SUG_UNSURE_COMMON'), 'F12 共通不确定句收成常量')
  ok(!/data-sug|onUnstar|unstar\s*\(/i.test(SRC), 'F13 没有引入任何取消星标的路由/回调')
}

console.log((fail ? 'FAIL' : 'PASS') + ' d8-38-suggest-ui-check ' + pass + '/' + (pass + fail))
process.exit(fail ? 1 : 0)
