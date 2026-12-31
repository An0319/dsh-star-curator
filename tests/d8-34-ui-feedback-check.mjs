/**
 * v0.5.0 真机反馈（2026-12-26 21:48 维护者五问）：
 *   1) 顶部「刷新星标」独占一行 → 与「该看一眼 / 没写用途」合成一条动作行
 *   2) 标签太多 → 默认收起（前 12 个），可展开 / 收起；搜索时全量；已选中的始终露出
 *   3) 「整理用途」看不懂 → 改名「没写用途」并加悬停解释
 *   4) 「数据与健康 → 说明」补上健康数字 / 上次同步 / 可调项 / 固定策略 / 登录（上传体检条目 12-30 已删）
 *   5) 版本 0.5.0 对齐（package / lib / contract；2027-01-01 维护者拍板 0.5.0）
 * 全假对象，不联网不碰真库。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const SRC = readFileSync(join(ROOT, 'client.js'), 'utf8')
const IDX = readFileSync(join(ROOT, 'lib', 'index.mjs'), 'utf8')
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const CONTRACT = JSON.parse(readFileSync(join(ROOT, 'contract.json'), 'utf8'))

let pass = 0, fail = 0
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m) } }
const eq = (a, b, m) => ok(a === b, m + '（期望 ' + JSON.stringify(b) + ' 实际 ' + JSON.stringify(a) + '）')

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

const T = cfg ? null : await (async () => {
  await import(pathToFileURL(join(ROOT, 'client.js')).href)
  return cfg.factory((n) => { if (n === 'react') return ReactStub; throw new Error('unexpected ' + n) }).__test
})()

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
  if (pred(node)) acc.push(node)
  ;(node.children || []).forEach((n) => findAll(n, pred, acc))
  return acc
}
const repo = (id, name) => ({ repo_id: id, full_name: name, language: 'JavaScript', stars: 100, status: '已确认', category: '工具', tags: [] })
const mkStars = (extra = {}) => T.StarsPage({
  vm: Object.assign({
    total: 3,
    groups: [{ category: '工具', header: '工具 · 3', items: [repo(1, 'a/one'), repo(2, 'b/two'), repo(3, 'c/three')] }],
    tags: {}, tagIndex: [], valueSignal: {}, settings: { hotPct: 10 },
    settle: { total: 0, items: [], summary: { text: '', hint: '' } },
    sync: { state: 'fresh', last_ok_at: '2026-12-26T12:49:50Z' },
  }, extra),
  onRefresh: () => Promise.resolve({ summary: '已刷新' }),
  onSettleIgnore: () => Promise.resolve(),
})

// ── A. 版本与契约 ──
{
  eq(PKG.version, '0.5.0', 'A1 package.json 版本 0.5.0')
  ok(IDX.includes("const VERSION = '0.5.0'"), 'A2 lib/index.mjs VERSION 0.5.0')
  eq(CONTRACT.version, '0.5.0', 'A3 contract.json 版本 0.5.0')
  ok(Array.isArray(CONTRACT.features) && CONTRACT.features.length === 24, 'A4 契约 24 条（2026-12-31 增 stars.focus；v0.4.23 增 stars.tagVocab；v0.5.0 方案/20 增 stars.devBorrow）')
  ok(CONTRACT.features.some((f) => f.id === 'stars.aiTags'), 'A5 AI 标签契约仍在')
}

// ── B. 顶部动作条合并（刷新星标不再独占一行） ──
{
  ok(!/const refreshBar\b/.test(SRC) && !/const settleBar\b/.test(SRC), 'B1 旧的 refreshBar / settleBar 两行已撤')
  ok(SRC.includes("className: 'w-actions gs-actionbar'"), 'B2 只有一条 gs-actionbar 动作行')
  ok(SRC.includes('refreshBtn') && SRC.includes('viewBtn') && SRC.includes('refreshMsg') && SRC.includes("className: 'gs-views'"), 'B3 刷新按钮 / 视图分段 / 结果提示都在动作条里')

  const tree = mkStars({
    settle: {
      total: 2, items: [{ repo_id: 1, full_name: 'a/one', detail: ['仓库已被作者归档'], reasons: ['archived'] }],
      summary: { text: '', hint: '' },
    },
  })
  const bars = findAll(tree, (n) => n.type === 'div' && String(n.props && n.props.className || '').includes('gs-actionbar'))
  eq(bars.length, 1, 'B4 整页只有一条动作行')
  const barText = textOf(bars[0]).join('|')
  ok(barText.includes('刷新星标'), 'B5 动作行里有刷新星标')
  ok(barText.includes('作者设只读/掉星 2'), 'B6 视图分段里有「作者设只读/掉星 2」（去抽象、去「归档」词）')
  ok(barText.includes('未添加标签 3'), 'B7 视图分段里有「未添加标签 3」（12-31 改；不再提「没写用途」）')
  // 刷新星标按钮的直接父节点就是动作条（不再另起一行）
  const refreshBtn = findAll(bars[0], (n) => textOf(n).join('') === '刷新星标')[0]
  ok(!!refreshBtn, 'B8 动作行里能定位到刷新按钮节点')
  ok(!/gs-stars'[\s\S]{0,80}refreshBtn\b/.test(SRC), 'B9 刷新按钮不再单独挂在页面顶层')

  const emptyTree = T.StarsPage({ vm: { total: 0, groups: [], tagIndex: [], settle: null, settings: {}, sync: null }, onRefresh: () => Promise.resolve({}) })
  const ebars = findAll(emptyTree, (n) => n.type === 'div' && String(n.props && n.props.className || '').includes('gs-actionbar'))
  eq(ebars.length, 1, 'B10 空库也有动作行')
  ok(textOf(ebars[0]).join('').includes('刷新星标'), 'B11 空库仍能点刷新星标')
}

// ── C. 视图分段：全部 / 新增项目 / 未添加标签 / 重点关注（12-31 改；撤「没写用途」） ──
{
  ok(!SRC.includes('整理用途'), 'C1 源码里不再出现看不懂的「整理用途」')
  ok(SRC.includes("'未添加标签 '"), 'C2 视图标签为「未添加标签 N」')
  ok(SRC.includes('还没打任何标签的仓库（可先勾选，再点「让 AI 打标签」）'), 'C3 悬停说明点明「还没打任何标签」+ 引导勾选后让 AI 打标签')
  ok(SRC.includes("'aria-pressed': on") && SRC.includes("' gs-view-on'") && SRC.includes("viewBtn('all', '全部'"), 'C4 视图分段互斥单选：aria-pressed + 选中底色 + 有「全部」可回')
  ok(!SRC.includes('没写用途'), 'C5 源码里不再出现「没写用途」（只帮看清挂起的项目，不提醒旧债务）')
  const nowIso = new Date().toISOString()
  const tree = mkStars({
    groups: [{ category: '工具', header: '工具 · 3', items: [
      Object.assign(repo(1, 'a/one'), { focus: 1 }),
      Object.assign(repo(2, 'b/two'), { stargazed_at: nowIso }),
      repo(3, 'c/three'),
    ] }],
    settle: { total: 0, items: [], summary: { text: '', hint: '没有需要看的' } },
  })
  const bar = findAll(tree, (n) => n.type === 'div' && String(n.props && n.props.className || '').includes('gs-actionbar'))[0]
  const t = textOf(bar).join('|')
  ok(t.includes('新增项目 1'), 'C6 视图分段里渲染出「新增项目 1」（近 7 天星标）')
  ok(t.includes('未添加标签 3'), 'C7 视图分段里渲染出「未添加标签 3」')
  ok(t.includes('重点关注 1'), 'C8 视图分段里渲染出「重点关注 1」')
  ok(!t.includes('没有需要看的'), 'C9 动作条不再重复「该看一眼」摘要文案（挪进该视图面板顶部）')
}

// ── D. 标签收起 / 展开 ──
{
  eq(T.TAG_COLLAPSED, 12, 'D1 收起时默认显示 12 个')
  const tags = Array.from({ length: 20 }, (_, i) => ({ tag: 'tag' + String(i + 1).padStart(2, '0'), count: 20 - i }))
  const v0 = T.tagBarView(tags, {})
  eq(v0.chips.length, 12, 'D2 默认收起只显示 12 个')
  eq(v0.total, 20, 'D3 total 仍是全部 20 个')
  eq(v0.canCollapse, true, 'D4 超过 12 个才出现展开按钮')
  eq(v0.toggle, '展开全部 20 个', 'D5 收起时按钮文案')
  eq(v0.chips[0].tag, 'tag01', 'D6 收起时保留最常用的（顺序不变）')
  const v1 = T.tagBarView(tags, { open: true })
  eq(v1.chips.length, 20, 'D7 展开后显示全部 20 个')
  eq(v1.toggle, '收起标签', 'D8 展开时按钮文案')
  const v2 = T.tagBarView(tags, { q: 'tag1' })
  eq(v2.canCollapse, false, 'D9 搜标签时不折叠')
  eq(v2.chips.length, 10, 'D10 搜索只留匹配的（tag10–tag19）')
  eq(v2.toggle, null, 'D11 搜索时不出展开按钮')
  const v3 = T.tagBarView(tags, { selected: ['tag18'] })
  ok(v3.chips.some((t) => t.tag === 'tag18'), 'D12 已选中的标签即使排在 12 名后也强制露出')
  eq(v3.chips[0].tag, 'tag18', 'D12b 收起态已选中的排最前（单行裁切时不会被裁掉）')
  eq(v3.chips.length, 12, 'D13 收起时最多 12 个（已选中的占名额，不再额外多出）')
  const v4 = T.tagBarView(tags.slice(0, 5), {})
  eq(v4.canCollapse, false, 'D14 不超过 12 个不出展开按钮')
  eq(v4.toggle, null, 'D15 不超过 12 个无按钮')
  ok(T.tagBarView(null, {}).chips.length === 0, 'D16 null 安全')
  ok(T.tagBarView([null, 1, { tag: '' }, { tag: 'ok', count: 1 }], {}).chips.length === 1, 'D17 坏条目被过滤')
  const before = tags.length
  T.tagBarView(tags, { selected: ['tag01'], open: false })
  eq(tags.length, before, 'D18 不修改入参数组')

  // 渲染：20 个标签时默认只出 12 个 chip + 一个「展开全部 20 个」按钮
  const tree = mkStars({ tagIndex: tags })
  const bar = findAll(tree, (n) => n.type === 'div' && String(n.props && n.props.className || '').includes('gs-tagbar'))[0]
  ok(!!bar, 'D19 渲染出标签栏')
  const chipsBox = findAll(bar, (n) => n.type === 'div' && String(n.props && n.props.className || '').includes('gs-tagchips'))[0]
  ok(!!chipsBox, 'D19a 标签 chip 在自己的容器里（只有它换行/滚动，展开按钮不被挤走）')
  const chips = ((chipsBox && chipsBox.children) || []).filter((k) => k && k.type === 'button' && String(k.props && k.props.className || '').includes('gs-tagfilter') && textOf(k).join('') !== '全部')
  eq(chips.length, 12, 'D20 渲染默认 12 个标签 chip')
  const toggle = ((bar && bar.children) || []).filter((k) => k && k.type === 'button' && String(k.props && k.props.className || '').includes('gs-tagtoggle'))[0]
  ok(!!toggle, 'D21 渲染出展开/收起按钮')
  ok(!!chipsBox && !!toggle && bar.children.indexOf(chipsBox) < bar.children.indexOf(toggle), 'D21a 展开按钮排在 chip 容器之后（同一行最右）')
  eq(textOf(toggle).join(''), '展开全部 20 个', 'D22 按钮文案带总数')
  eq(toggle.props['aria-expanded'], false, 'D23 默认 aria-expanded=false')
  eq(toggle.props.type, 'button', 'D24 按钮不是 submit')

  // 标签很少时没有展开按钮
  const tree2 = mkStars({ tagIndex: tags.slice(0, 3) })
  const bar2 = findAll(tree2, (n) => n.type === 'div' && String(n.props && n.props.className || '').includes('gs-tagbar'))[0]
  const tog2 = ((bar2 && bar2.children) || []).filter((k) => k && k.type === 'button' && String(k.props && k.props.className || '').includes('gs-tagtoggle'))
  eq(tog2.length, 0, 'D25 标签少时不出现展开按钮')
  ok(SRC.includes('.gs-tagtoggle{') && SRC.includes('.gs-actionbar{'), 'D26 新样式已定义')
  ok(SRC.includes('.gs-tagbar-open .gs-tagchips{max-height:none}') && SRC.includes("' gs-tagbar-open'"), 'D27 展开后 chip 容器不再被 120px 高度截住（收起按钮始终够得着）')
  ok(SRC.includes('.gs-tagbar{flex-wrap:nowrap') && SRC.includes('.gs-tagtoggle{flex:0 0 auto;margin-left:auto'), 'D28 标签栏单行不换行 + 展开按钮钉在最右（v0.4.23）')
  ok(SRC.includes('.dshw .gs-tagbar-clip .gs-tagchips{flex-wrap:nowrap;overflow:hidden') && SRC.includes("' gs-tagbar-clip'"), 'D29 收起态单行：chip 容器不换行 + 裁切渐隐（12-30 真机反馈）')
}

// ── E. 数据与健康「说明」更新 ──
{
  const must = ['上面的数字', '上次同步', '可调项', '固定策略（只读）', '登录（主路）', '口令上锁', '细粒度令牌']
  must.forEach((k) => ok(SRC.includes("['" + k + "'"), 'E1 说明条目含「' + k + '」'))
  ok(SRC.includes('schema 版本＝本地库结构版本（现在是 v14）'), 'E2 说明写清 schema 版本')
  ok(SRC.includes('最近一次成功把 GitHub 星标完整拉下来的时间'), 'E3 说明写清「上次同步」口径')
  ok(SRC.includes('默认关，打开后才按天记快照'), 'E4 说明写清涨幅开关默认关')
  ok(SRC.includes('备份只留最近 3 份；单条改动 24 小时内可撤销'), 'E5 说明写清固定策略')
  ok(!SRC.includes('上传体检'), 'E6 说明里不再有上传体检条目（12-30 判定删除）')

  const cfg = T.ConfigPage({ vm: { settings: {}, settingsSpec: [], health: {}, sync: { state: 'fresh', last_ok_at: '2026-12-21T03:47:31Z' }, tags: {}, owned: [] } })
  const all = textOf(cfg).join('|')
  ok(all.includes('说明：这页的每个东西是干什么的'), 'E7 说明折叠块还在')
  ok(all.includes('上面的数字') && !all.includes('上传体检'), 'E8 渲染出的说明含健康条目、不含已删的上传体检')
  ok(all.includes('本地状态 · 上次完整拉取：2026-12-21 03:47:31 UTC（不等于 GitHub 当前）'), 'E9 ConfigPage 的 fresh 定稿文案未被误改')
}

// ── F. 红队 / 防回归 ──
{
  ok(!/dangerouslySetInnerHTML/.test(SRC), 'F1 不注入 HTML')
  ok(/aria-expanded/.test(SRC), 'F2 展开按钮有 aria-expanded')
  ok(/flex-wrap:wrap/.test(SRC) && SRC.includes('.gs-actionbar{'), 'F3 动作行允许换行（窄窗不挤爆）')
  ok(SRC.includes('.gs-stars>.w-actions,.gs-stars>.w-toolbar{flex-shrink:0}'), 'F4 矮窗防塌 CSS 仍在')
  // 不因为改名把「归档/掉星」入口丢了
  ok(SRC.includes('作者设只读/掉星 '), 'F5 作者设只读/掉星入口仍在（由「该一眼」改名）')
  // 动作条里不出现「整理用途」旧词
  ok(!textOf(mkStars({ settle: { total: 1, items: [], summary: { hint: '' } } })).join('').includes('整理用途'), 'F6 渲染结果里没有旧词')
}

console.log((fail ? 'FAIL' : 'PASS') + ' d8-34-ui-feedback-check ' + pass + '/' + (pass + fail))
process.exit(fail ? 1 : 0)
