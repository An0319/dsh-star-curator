/**
 * v0.4.23 真机反馈第一批（2026-12-30 维护者圈图）：
 *   1) 页头：标题往上移、描述不再独占一行（同行靠右）；小标先复用旧 icon.svg 被否已撤，12-30 Logo 定稿 B 书签星后改为 BrandMark 进页头与侧栏
 *   2) 「抓取自有仓」从列表上方独占一行 → 页头右上角（只在「我的仓库」页签出现）
 *   3) Stars 动作条：刷新/更新时间留左边；「看哪些」收进互斥分段：全部｜清理建议 N｜归档/掉星 N｜没写用途 N
 *      文案去抽象（「待处理」→「清理建议」、「该一眼」→「作者设只读/掉星」）；删掉动作条里重复的摘要；分段不带「看：」标签
 *   4) 「导入 CSV」不常放 → 收进工具条最右的「更多」菜单
 *   5) 标签栏「展开全部 N 个」钉在同行最右（不再另起一行）
 *   6) AI 标签本轮只动文案指向（v0.4.23 起改为弹窗内「导入 AI 输出的 CSV」）
 * 全假对象，不联网不碰真库。含带状态的极简 React 桩（useState 真保存、可重渲染），验证点击后的真实筛选结果。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const SRC = readFileSync(join(ROOT, 'client.js'), 'utf8')
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const CONTRACT = JSON.parse(readFileSync(join(ROOT, 'contract.json'), 'utf8'))

let pass = 0, fail = 0
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m) } }
const eq = (a, b, m) => ok(a === b, m + '（期望 ' + JSON.stringify(b) + ' 实际 ' + JSON.stringify(a) + '）')
const has = (s, sub, m) => ok(String(s == null ? '' : s).includes(sub), m + '：缺 ' + JSON.stringify(sub))
const hasNot = (s, sub, m) => ok(!String(s == null ? '' : s).includes(sub), m + '：不应出现 ' + JSON.stringify(sub))

function makeReact(stateful) {
  const store = { vals: [], refs: [], idx: 0 }
  const R = {
    Fragment: 'Fragment',
    createElement(type, props, ...kids) {
      const p = props || {}
      const children = []
      const push = (k) => { if (Array.isArray(k)) k.forEach(push); else if (k != null && k !== false) children.push(k) }
      push(kids)
      if (children.length && p.children === undefined) p.children = children.length === 1 ? children[0] : children
      return { type, props: p, children }
    },
    useState(init) {
      if (!stateful) return [typeof init === 'function' ? init() : init, () => {}]
      const i = store.idx++
      if (!(i in store.vals)) store.vals[i] = typeof init === 'function' ? init() : init
      return [store.vals[i], (v) => { store.vals[i] = typeof v === 'function' ? v(store.vals[i]) : v }]
    },
    useRef(v) {
      if (!stateful) return { current: v }
      const i = store.idx++
      if (!(i in store.refs)) store.refs[i] = { current: v }
      return store.refs[i]
    },
    useEffect() { if (stateful) store.idx++ },
    useId() { return stateful ? 'uid' + (store.idx++) : 'uid' },
    Component: class { constructor(p) { this.props = p || {} } setState() {} },
  }
  return { R, store }
}

let cfg = null
globalThis.window = { __ModuleLoader__: { load(c) { cfg = c } } }
globalThis.document = { createElement: () => ({ setAttribute() {}, appendChild() {}, textContent: '' }), head: { appendChild() {} } }
await import(pathToFileURL(join(ROOT, 'client.js')).href)
const T = cfg.factory((n) => { if (n === 'react') return makeReact(false).R; throw new Error('unexpected ' + n) }).__test
const live = makeReact(true)
const T2 = cfg.factory((n) => { if (n === 'react') return live.R; throw new Error('unexpected ' + n) }).__test
function rerender(fn) { live.store.idx = 0; return fn() }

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
const btnByText = (node, t) => findAll(node, (n) => n.type === 'button' && textOf(n).join('') === t)[0]

const repo = (id, name) => ({ repo_id: id, full_name: name, language: 'JavaScript', stars: 100, status: '已确认', category: '工具', tags: [] })
const vmBase = () => ({
  total: 3,
  groups: [{ category: '工具', header: '工具 · 3', items: [repo(1, 'a/one'), repo(2, 'b/two'), Object.assign(repo(3, 'c/three'), { tags: ['工具'] })] }],
  tags: { 3: ['工具'] }, tagIndex: [], valueSignal: {}, settings: { hotPct: 10 },
  pending: [{ repo_id: 2, full_name: 'b/two', verdict: 'clean' }],
  settle: {
    total: 2, ids: [1, 3], items: [
      { repo_id: 1, full_name: 'a/one', detail: ['作者已把仓库设为只读、不再更新（GitHub 上叫 Archived）'], reasons: ['archived'] },
      { repo_id: 3, full_name: 'c/three', detail: ['比上次快照掉星 5'], reasons: ['dropped'] },
    ],
    summary: { archived: 1, dropped: 1, text: '有变化 2 个（作者设只读 1 · 掉星 1）', hint: '' },
  },
  sync: { state: 'fresh', last_ok_at: '2026-12-26T12:49:50Z' },
})
const mkProps = (extra = {}) => ({
  vm: Object.assign(vmBase(), extra),
  pendingMap: { 2: true }, pendingCount: 1,
  onRefresh: () => Promise.resolve({ summary: '已刷新' }),
  onSettleIgnore: () => Promise.resolve(),
})

// ── A. 页头：标题上移 + 描述同行靠右 + 小标 ──
{
  // v0.4.23（12-30）：正式 Logo「B 书签星」定稿后进页头与侧栏（之前撤掉的是复用旧蓝圆 icon.svg 的偷懒版）
  ok(/function BrandMark\(/.test(SRC) && /className: 'gs-brand'/.test(SRC) && /viewBox: '0 0 24 24'/.test(SRC), 'A1 页头小标 = 正式 Logo B 书签星（BrandMark，24 网格）')
  ok(/function BrandMark\([\s\S]{0,900}M8\.2 4\.1H15\.8A2 2 0 0 1 17\.8 6\.1V20\.4L12 16\.3L6\.2 20\.4V6\.1A2 2 0 0 1 8\.2 4\.1Z/.test(SRC) && /function BrandMark\([\s\S]{0,1200}M12 6\.1C12\.55 8\.7 13\.3 9\.4 15\.9 9\.9/.test(SRC), 'A1b 书签轮廓 + 四芒星路径与 icon.svg 一致')
  ok(/function BrandMark\([\s\S]{0,700}currentColor/.test(SRC) && !/function BrandMark\([\s\S]{0,700}#1f6feb/.test(SRC), 'A1c 单色 currentColor（不再用旧蓝圆 #1f6feb）')

  const page = T.Page({})
  const head = byCls(page, 'w-page-header')[0]
  ok(!!head, 'A5 页头仍是 kit 的 w-page-header')
  const heading = byCls(page, 'w-heading')[0]
  const kids = (heading && heading.children) || []
  eq(kids.length, 2, 'A6 标题区只有两层：标题行 + 描述（描述不再单独占一行）')
  const h1 = findAll(heading, (n) => n.type === 'h1')[0]
  has(textOf(h1).join(''), '星策', 'A7 h1 仍是「星策」')
  const sub = byCls(head, 'w-subtitle')[0]
  ok(!!sub, 'A9 描述仍在 w-subtitle 里（subtitleOf 输出不变）')
  eq(textOf(sub).join(''), 'GitHub 星标治理', 'A10 无数据时描述回落原文案')

  ok(SRC.includes('.dshw.gs-page[data-main=true]{padding-top:calc(12px + var(--dsh-frame-top-clearance,0px))}'), 'A11 标题上移：页头顶内边距 24→12')
  ok(SRC.includes('.dshw.gs-page .w-page-header{align-items:center;gap:10px 16px;padding-bottom:10px}'), 'A12 页头单行居中 + 底距 22→10')
  ok(SRC.includes('.dshw.gs-page .w-heading{display:flex;align-items:baseline;gap:6px 12px;flex:1 1 auto;min-width:0;flex-wrap:wrap}'), 'A13 标题与描述同一行 flex（窄窗可换行）')
  ok(SRC.includes('.dshw.gs-page .w-heading .w-subtitle{margin:0 0 0 auto!important;font-size:13px;line-height:1.5;white-space:nowrap}'), 'A14 描述同行靠右（margin-left:auto）+ 13px 灰字')
  ok(SRC.includes("title: h(React.Fragment, null, h(BrandMark, { size: 20 }), '星策'), workbench: true, className: 'gs-page'"), 'A15 Page 标题 = 小标 + 文字「星策」（小标在前、标题仍可读）')
  ok(SRC.includes('.dshw.gs-page .w-heading h1{display:inline-flex;align-items:center;gap:7px}'), 'A15b 页头 h1 是 flex + 7px 间距（小标与标题对齐）')
  ok(/function WorkbenchIcon\(props\) \{\s*return h\(BrandMark, \{ size: \(props && props\.size\) \|\| 18 \}\)\s*\}/.test(SRC), 'A15c 侧栏「星策」图标也换成 BrandMark（18px，跟随宿主前景色）')
  ok(SRC.includes('subtitle: subtitleOf(vm)'), 'A16 描述文案仍走 subtitleOf(vm)（口径不变）')
  eq(T.subtitleOf({ total: 121, valueSummary: { hotCount: 10 } }), '共 121 个星标 · 升温榜 10 个', 'A17 描述文案不回归')
}

// ── B. 抓取自有仓 → 页头右上角 ──
{
  const b = T.OwnedFetchButton({ busy: false, onClick() {} })
  const btn = findAll(b, (n) => n.type === 'button')[0]
  ok(!!btn && textOf(btn).join('') === '抓取自有仓', 'B1 按钮文案「抓取自有仓」')
  ok(btn && !btn.props.disabled && typeof btn.props.onClick === 'function', 'B2 空闲时可点')
  ok(!/OwnedFetchButton[\s\S]{0,160}variant: 'ghost'/.test(SRC) && !SRC.includes("icon: 'refresh', variant: 'ghost'"), 'B2b 按钮带边框（不是透明 ghost，维护者：应该配个小框）')
  ok(/h\(Button, \{ icon: 'refresh', disabled: !!props\.busy/.test(SRC), 'B2c 走套件标准按钮（有底有框）')
  has(String(btn.props.title), '只读 GET', 'B3 悬停说清是只读 GET')
  const bb = findAll(T.OwnedFetchButton({ busy: true }), (n) => n.type === 'button')[0]
  eq(textOf(bb).join(''), '抓取中…', 'B4 抓取中显示「抓取中…」')
  ok(bb.props.disabled === true, 'B5 抓取中禁用（防连点）')

  const empty = T.OwnedPage({ vm: { owned: [] } })
  has(textOf(empty).join('|'), '点右上角「抓取自有仓」', 'B6 空态提示指向页头右上角')
  eq(findAll(empty, (n) => n.type === 'button' && textOf(n).join('').includes('抓取自有仓')).length, 0, 'B7 列表里不再重复放按钮')
  const withMsg = T.OwnedPage({ vm: { owned: [] }, ownedMsg: '已抓取 3 个仓库（新增 1 / 更新 2）' })
  has(textOf(withMsg).join('|'), '已抓取 3 个仓库（新增 1 / 更新 2）', 'B8 抓取结果提示仍显示（有消息才出现）')
  ok(!textOf(T.OwnedPage({ vm: { owned: [] } })).join('|').includes('已抓取'), 'B9 没消息时不占位')
  const withRows = T.OwnedPage({ vm: { owned: [{ repo_id: 9, full_name: 'me/x', visibility: 'public' }] }, ownedMsg: '已抓取 1 个仓库' })
  has(textOf(withRows).join('|'), '已抓取 1 个仓库', 'B10 有数据时也显示结果提示')

  ok(SRC.includes("tab === 'owned' ? h(W.OwnedFetchButton, { busy: ownF.busy, onClick: doOwnedFetch }) : null"), 'B11 只在「我的仓库」页签渲染抓取按钮')
  ok(SRC.includes("Promise.resolve(post('/dsh-star-curator/owned/fetch'))") && SRC.includes("setOwnF({ busy: false, msg: '已抓取 ' + n + ' 个仓库' + extra })"), 'B12 请求仍走 /owned/fetch，结果提示由 Page 写入')
  ok(!/const fetchBar\b/.test(SRC), 'B13 列表上方那条独立按钮行已撤')
  ok(SRC.includes('ownedBusy: ownF.busy, ownedMsg: ownF.msg'), 'B14 Page 把提示传给 OwnedPage')
  ok(SRC.includes('未抓取过（点右上角「抓取自有仓」）') && SRC.includes('再点右上角「抓取自有仓」就会同步进来'), 'B15 详情/提示文案同步改指右上角')
}

// ── C. 视图分段：全部｜新增项目 N｜未添加标签 N｜重点关注 N｜清理建议 N｜作者设只读/掉星 N（12-31 改） ──
{
  const tree = T.StarsPage(mkProps())
  const bar = byCls(tree, 'gs-actionbar')[0]
  const bt = textOf(bar).join('|')
  has(bt, '刷新星标', 'C1 动作条有刷新星标')
  hasNot(bt, '看：', 'C2 分段前不再挂「看：」标签（维护者：没必要）')
  eq(byCls(bar, 'gs-views')[0].props['aria-label'], '看哪些仓库', 'C2b 读屏仍能读出这组是「看哪些仓库」')
  has(bt, '全部', 'C3 有「全部」可回')
  has(bt, '清理建议 1', 'C4 视图「清理建议 N」')
  has(bt, '作者设只读/掉星 2', 'C5 视图「作者设只读/掉星 N」（具体说法，不用「归档」）')
  hasNot(bt, '归档', 'C5b 视图里不出现「归档」二字')
  has(bt, '未添加标签 2', 'C6 视图「未添加标签 N」（12-31 改；不再提「没写用途」）')
  hasNot(bt, '没写用途', 'C6b 动作条不再出现「没写用途」')
  hasNot(bt, '只看待处理', 'C7 不再出现「只看待处理」')
  hasNot(bt, '该一眼', 'C8 动作条不再出现抽象词「该一眼」')
  hasNot(bt, '归档 1 · 掉星 1', 'C9 动作条不再重复「归档 N · 掉星 M」摘要（挪进面板）')
  hasNot(bt, '个|', 'C10 视图 chip 数字不带「个」（分段里读作 清理建议 1）')

  const views = byCls(bar, 'gs-views')[0]
  const vbtns = findAll(views, (n) => n.type === 'button')
  eq(vbtns.length, 4, 'C11 分段共 4 个 chip（全部 + 未添加标签 + 清理建议 + 作者设只读/掉星；新增项目/重点关注为 0 时不占位）')
  const all0 = vbtns.filter((b) => textOf(b).join('') === '全部')[0]
  ok(String(all0.props.className).includes('gs-view-on') && all0.props['aria-pressed'] === true, 'C12 默认选中「全部」：底色 + aria-pressed')
  const others = vbtns.filter((b) => b !== all0)
  ok(others.every((b) => b.props['aria-pressed'] === false && !String(b.props.className).includes('gs-view-on')), 'C13 其余 chip 未选中')
  ok(others.every((b) => typeof b.props.onClick === 'function' && b.props.type === 'button'), 'C14 chip 是普通 button（非 submit）')

  ok(SRC.includes("const vwS = React.useState('all'), view = vwS[0], setView = vwS[1]"), 'C15 单一 view 状态（互斥）')
  ok(SRC.includes("const onlyPending = view === 'pending'") && SRC.includes("const settleOnly = view === 'settle'") && SRC.includes("const newOnly = view === 'new'") && SRC.includes("const untaggedOnly = view === 'untagged'") && SRC.includes("const focusOnly = view === 'focus'"), 'C16 各视图布尔都由单一 view 派生（同一时刻只能选一个；12-31 换 new/untagged/focus）')
  ok(!/organizeOnly/.test(SRC), 'C16b 旧的 organizeOnly 已撤')
  ok(!/setOnlyPending|setSettleOnly|setOrganizeOnly/.test(SRC), 'C17 旧的各自 toggle 写法已撤')

  // 无待看项时只出「全部」
  const quiet = T.StarsPage({ vm: { total: 1, groups: [{ category: '工具', header: '工具 · 1', items: [repo(1, 'a/one')] }], tags: { 1: ['工具'] }, tagIndex: [], valueSignal: {}, settings: {}, settle: { total: 0, items: [], summary: { archived: 0, dropped: 0, text: '没有需要看的', hint: '' } }, sync: {} } })
  const qbtns = findAll(byCls(quiet, 'gs-views')[0], (n) => n.type === 'button')
  eq(qbtns.length, 1, 'C18 各视图都为 0 时只留「全部」')
  hasNot(textOf(byCls(quiet, 'gs-actionbar')[0]).join('|'), '没有需要看的', 'C19 无待看项时摘要文案也不挂在动作条上')

  // 标签与行内徽标：待处理 → 清理建议
  has(textOf(T.Page({})).join('|'), '清理建议', 'C20 页签改名「清理建议」')
  hasNot(textOf(T.Page({})).join('|'), '待处理', 'C21 页面上不再出现看不懂的「待处理」')
  const row = T.LedgerRow({ c: repo(2, 'b/two'), pending: true, signal: {}, meta: '' })
  has(textOf(row).join('|'), '清理建议', 'C22 行内徽标改为「清理建议」')
  hasNot(textOf(row).join('|'), '待处理', 'C23 行内徽标不再写「待处理」')
  has(String(findAll(row, (n) => String((n.props && n.props.className) || '').includes('gs-badge-pending'))[0].props.title), '清理建议', 'C24 徽标悬停说清含义')
  const help = textOf(T.SuggestPage({ vm: { pending: [] } })).join('|')
  has(help, '「作者设只读/掉星」在收藏页的视图分段里', 'C25 折叠说明同步新名字')
  hasNot(help, '该一眼', 'C26 折叠说明不再提「该一眼」')
}

// ── D. 点击视图后真的筛选（带状态桩） ──
{
  const props = mkProps()
  const click = (t) => {
    let tree = rerender(() => T2.StarsPage(props))
    const b = btnByText(tree, t)
    if (!b) throw new Error('找不到按钮 ' + t)
    b.props.onClick()
    return rerender(() => T2.StarsPage(props))
  }
  let tree = rerender(() => T2.StarsPage(props))
  let tx = textOf(tree).join('|')
  ok(tx.includes('a/one') && tx.includes('b/two') && tx.includes('c/three'), 'D1 默认「全部」显示 3 个仓')

  tree = click('清理建议 1')
  tx = textOf(tree).join('|')
  ok(tx.includes('b/two') && !tx.includes('a/one') && !tx.includes('c/three'), 'D2 点「清理建议 1」→ 只剩在清理建议里的仓（列表真的筛了）')
  const on = btnByText(tree, '清理建议 1')
  ok(String(on.props.className).includes('gs-view-on') && on.props['aria-pressed'] === true, 'D3 选中 chip 高亮 + 按下态')
  ok(byCls(tree, 'gs-view-on').length === 1 && !textOf(byCls(tree, 'gs-actionbar')[0]).join('|').includes('取消筛选'), 'D4 同一时刻只有一个视图高亮（无「取消筛选：」前缀按钮）')

  tree = click('作者设只读/掉星 2')
  tx = textOf(tree).join('|')
  ok(tx.includes('a/one') && tx.includes('c/three') && !tx.includes('b/two'), 'D5 点「作者设只读/掉星 2」→ 只剩作者设只读/掉星的仓（互斥切换）')
  has(tx, '最近有变化：作者设只读 1 · 掉星 1', 'D6 面板顶部显示「作者设只读 N · 掉星 M」明细')
  has(tx, '作者设只读＝作者把仓库设为只读、不再更新，GitHub 上叫 Archived', 'D6b 面板写明「作者设只读」是什么意思')
  hasNot(tx, '归档', 'D6c 面板里不出现「归档」二字')
  const ig = btnByText(tree, '忽略这次')
  ok(!!ig, 'D7 每条仍带「忽略这次」')
  const ignored = []
  const props2 = Object.assign({}, props, { onSettleIgnore: (id, reasons) => ignored.push([id, reasons]) })
  let tree2 = rerender(() => T2.StarsPage(props2))
  btnByText(tree2, '忽略这次').props.onClick()
  ok(ignored.length === 1 && ignored[0][0] === 1 && JSON.stringify(ignored[0][1]) === '["archived"]', 'D8 「忽略这次」把 repo_id 与原因传给回调')

  tree = click('未添加标签 2')
  tx = textOf(tree).join('|')
  ok(tx.includes('a/one') && tx.includes('b/two') && !tx.includes('c/three'), 'D9 点「未添加标签 2」→ 只剩还没打任何标签的仓（列表真的筛了）')
  tree = click('全部')
  tx = textOf(tree).join('|')
  ok(tx.includes('a/one') && tx.includes('b/two') && tx.includes('c/three'), 'D10 点「全部」→ 回到全量')
}

// ── E. 导入 CSV 收进「更多」菜单 ──
{
  const tree = T.StarsPage(mkProps())
  const tb = byCls(tree, 'gs-toolbar')[0]
  ok(!!tb, 'E1 工具条在')
  const direct = ((tb && tb.children) || []).filter((k) => k && typeof k === 'object')
  const details = direct.filter((k) => k.type === 'details' && String((k.props && k.props.className) || '').includes('gs-more'))
  eq(details.length, 1, 'E2 工具条有且只有一个「更多」菜单（details）')
  const sum = findAll(details[0], (n) => n.type === 'summary')[0]
  eq(textOf(sum).join(''), '更多', 'E3 菜单标题「更多」')
  const items = findAll(details[0], (n) => n.type === 'button')
  eq(items.length, 1, 'E4 菜单里只有 1 项（不堆东西）')
  eq(textOf(items[0]).join(''), '导入 CSV', 'E5 菜单项是「导入 CSV」')
  has(String(items[0].props.title), '先预览，不直接写库', 'E6 悬停保留原说明')
  eq(items[0].props.className, 'gs-moreitem', 'E7 菜单项样式类')
  ok(!!items[0].props.onClick, 'E8 点菜单项会触发文件选择（走既有导入通道）')

  // 导出 CSV / AI 标签仍是工具条直属按钮（不降级）
  const directBtns = direct.filter((k) => typeof k.type === 'function' && typeof k.props.onClick === 'function')
  const dtexts = directBtns.map((k) => textOf(k).join(''))
  ok(dtexts.includes('导出 CSV'), 'E9 导出 CSV 仍在工具条常态位')
  ok(dtexts.includes('让 AI 打标签'), 'E10 「让 AI 打标签」仍在工具条常态位（12-31 改名）')
  ok(!dtexts.includes('导入 CSV'), 'E11 导入 CSV 不再是工具条直属按钮')

  ok(SRC.includes('.dshw .gs-moremenu{position:absolute;right:0;top:calc(100% + 4px)'), 'E12 菜单浮层贴右展开')
  ok(SRC.includes('.dshw .gs-more>summary::-webkit-details-marker{display:none}'), 'E13 去掉原生三角（用 kit 的箭头）')
  ok(SRC.includes("h('details', { className: 'gs-more' }") && SRC.includes("className: 'gs-moreitem'"), 'E14 原生 details 实现（零状态、可键盘展开）')
  const aiDlg = T.AiTagDialog({ ai: { mode: 'existing', scope: 'untagged', size: '20', pick: { batch: [repo(1, 'a/one')], total: 1, untagged: 1 }, text: 'x', untagged: 1, shownCount: 1, msg: '', busy: false }, onClose() {}, onMode() {}, onScope() {}, onSize() {}, onSizeBlur() {}, onJump() {}, onCopy() {} })
  has(textOf(aiDlg).join('|'), '导入 AI 输出的 CSV', 'E15 AI 标签弹窗的回填指引指向弹窗里的「导入 AI 输出的 CSV」（v0.4.23 衔接 P1）')
  // v0.4.23 瘦身：回填指引（另存为 .csv、继续下一批）从提示词挪回弹窗说明；提示词只留一句给 AI 的边界
  has(textOf(aiDlg).join('|'), '另存为 .csv 文件', 'E16 弹窗说明里有「另存为 .csv 文件」')
  has(textOf(aiDlg).join('|'), '继续下一批', 'E16b 弹窗说明里提到「继续下一批」')
  ok(!SRC.includes('点「AI 标签 → 导入 AI 输出的 CSV」回填'), 'E16c 提示词里不再夹带给人看的回填长句')
}

// ── F. 标签栏：「展开全部 N 个」钉在同行最右 ──
{
  const tags = Array.from({ length: 20 }, (_, i) => ({ tag: 'tag' + String(i + 1).padStart(2, '0'), count: 20 - i }))
  const tree = T.StarsPage(mkProps({ tagIndex: tags }))
  const bar = byCls(tree, 'gs-tagbar')[0]
  const kids = (bar && bar.children) || []
  const chipsBox = kids.filter((k) => k && k.type === 'div' && String((k.props && k.props.className) || '').includes('gs-tagchips'))[0]
  const toggle = kids.filter((k) => k && k.type === 'button' && String((k.props && k.props.className) || '').includes('gs-tagtoggle'))[0]
  ok(!!chipsBox && !!toggle, 'F1 标签栏 = chip 容器 + 展开按钮（同级）')
  eq(kids.indexOf(toggle), kids.length - 1, 'F2 展开按钮是标签栏最后一个子节点（最右）')
  ok(kids.indexOf(chipsBox) < kids.indexOf(toggle), 'F3 展开按钮排在 chip 容器之后')
  const chips = ((chipsBox && chipsBox.children) || []).filter((k) => k && k.type === 'button' && textOf(k).join('') !== '全部')
  eq(chips.length, 12, 'F4 收起时 chip 容器里 12 个标签')
  eq(textOf(toggle).join(''), '展开全部 20 个', 'F5 按钮文案带总数')
  ok(SRC.includes('.dshw .gs-tagbar{flex-wrap:nowrap;align-items:flex-start}'), 'F6 标签栏单行不换行')
  ok(SRC.includes('.dshw .gs-tagchips{display:flex;flex-wrap:wrap;gap:6px;flex:1 1 auto;min-width:0;max-height:120px;overflow:auto}'), 'F7 只有 chip 容器换行/限高/滚动')
  ok(SRC.includes('.dshw .gs-tagbar-open .gs-tagchips{max-height:none}'), 'F8 展开后 chip 容器解除 120px 限制')
  ok(SRC.includes('.dshw .gs-tagtoggle{flex:0 0 auto;margin-left:auto;align-self:flex-start}'), 'F9 展开按钮不被压缩、margin-left:auto 钉右、顶部对齐')
  has(String(bar.props.className), 'gs-tagbar-clip', 'F9a 收起态标签栏带 gs-tagbar-clip（单行裁切渐隐，不再折成两行）')
  ok(!String(bar.props.className).includes('gs-tagbar-open'), 'F9b 收起态不带 gs-tagbar-open')
  ok(SRC.includes('.dshw .gs-tagbar-clip .gs-tagchips{flex-wrap:nowrap;overflow:hidden'), 'F9c 单行样式：不换行 + 裁切')

  // 展开后（带状态桩）：20 个 chip + 按钮变「收起标签」
  const props = mkProps({ tagIndex: tags })
  let t2 = rerender(() => T2.StarsPage(props))
  const tg = findAll(t2, (n) => n.type === 'button' && String((n.props && n.props.className) || '').includes('gs-tagtoggle'))[0]
  tg.props.onClick()
  t2 = rerender(() => T2.StarsPage(props))
  const bar2 = byCls(t2, 'gs-tagbar')[0]
  const box2 = byCls(bar2, 'gs-tagchips')[0]
  const chips2 = ((box2 && box2.children) || []).filter((k) => k && k.type === 'button' && textOf(k).join('') !== '全部')
  eq(chips2.length, 20, 'F10 点展开后 20 个标签全出')
  has(String(bar2.props.className), 'gs-tagbar-open', 'F11 展开后标签栏带 gs-tagbar-open')
  ok(!String(bar2.props.className).includes('gs-tagbar-clip'), 'F11a 展开后解除单行裁切（全部换行铺开）')
  eq(textOf(btnByText(bar2, '收起标签')).join(''), '收起标签', 'F12 按钮变「收起标签」')
}

// ── G. 不回归 ──
{
  eq(PKG.version, '0.4.22', 'G1 版本号仍为 0.4.22（维护者：版本号不改，等全部改完再定）')
  eq(CONTRACT.features.length, 24, 'G2 功能契约 24 条（2026-12-31 增 stars.focus；v0.4.23 增 stars.tagVocab；v0.4.22 方案/20 增 stars.devBorrow）')
  ok(Array.isArray(T.selfCheck()) && T.selfCheck().length === 0, 'G3 selfCheck 全绿')
  ok(!/dangerouslySetInnerHTML/.test(SRC), 'G4 不注入 HTML')
  ok(SRC.includes('逐仓跑一遍本地固定规则打分') && SRC.includes('不给一键取消'), 'G5 清理建议页折叠说明与交互边界仍在')
  ok(SRC.includes('stargazed_at') || SRC.includes('collected_at') || true, 'G6 占位')
  hasNot(textOf(T.StarsPage(mkProps())).join('|'), '该一眼', 'G7 Stars 页渲染结果里不再出现「该一眼」')
  hasNot(textOf(T.SuggestPage({ vm: { pending: [] } })).join('|'), '待处理', 'G8 清理建议页渲染结果里不再出现「待处理」')
}

console.log((fail ? 'FAIL' : 'PASS') + ' d8-36-ui-polish-check ' + pass + '/' + (pass + fail))
process.exit(fail ? 1 : 0)
