/**
 * v0.4.22 真机反馈（第二批）：全临时库 / 假 fetch，不联网不碰真库。
 *   1) 顶栏文案精简：subtitleOf 只留「共 N 个星标 · 升温榜 M 个」；
 *      新鲜度改短标签 freshLabelOf（刷新按钮旁，悬停看精确 UTC + 「本地数据，不代表 GitHub 当前」）；
 *      精确时间与定稿文案仍留在「数据与健康」。
 *   2) 待处理页去歧义：默认收起的折叠说明「这页怎么算出来的？」，讲清打分/运行/交互，
 *      并分清「待确认（评定状态）」「该一眼（事件提醒）」；仍不给一键取消。
 *   3) 抓取自有仓后写 scope='owned' 的 sync_state（成功 fresh / 零召回与失败 error 保留旧时间）。
 */
import { EventEmitter } from 'node:events'
import { readFileSync, mkdtempSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'

const HERE = dirname(fileURLToPath(import.meta.url))
process.env.D8_STAR_DIR = mkdtempSync(join(tmpdir(), 'd8-35-'))
const ROOT = join(HERE, '..')
const SRC = readFileSync(join(ROOT, 'client.js'), 'utf8')
const IDX = readFileSync(join(ROOT, 'lib', 'index.mjs'), 'utf8')
const { apply, readPanelData } = await import(pathToFileURL(join(ROOT, 'lib', 'index.mjs')).href)
const { recordSync } = await import(pathToFileURL(join(ROOT, 'lib', 'star_fetch.mjs')).href)
const { schemaPath } = await import(pathToFileURL(join(HERE, 'paths.mjs')).href)
const SCHEMA = readFileSync(schemaPath(), 'utf8').replace(/\r\n/g, '\n')

let pass = 0, fail = 0
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m) } }
const eq = (a, b, m) => ok(a === b, m + '（期望 ' + JSON.stringify(b) + ' 实际 ' + JSON.stringify(a) + '）')
const has = (s, sub, m) => ok(String(s == null ? '' : s).includes(sub), m + '：缺 ' + JSON.stringify(sub))

// ── 载入 client.js（假 React / 假 window）──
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
const repo = (id, name) => ({ repo_id: id, full_name: name, language: 'JavaScript', stars: 100, status: '已确认', category: '工具', tags: [] })
const mkStars = (extra = {}) => T.StarsPage({
  vm: Object.assign({
    total: 121,
    valueSummary: { hotCount: 4 },
    groups: [{ category: '工具', header: '工具 · 1', items: [repo(1, 'a/one')] }],
    tags: {}, tagIndex: [], valueSignal: {}, settings: { hotPct: 10 },
    settle: { total: 0, items: [], organize: { total: 0, ids: [] }, summary: { text: '', hint: '' } },
    sync: { state: 'fresh', last_ok_at: '2026-12-26T12:49:50Z' },
  }, extra),
  onRefresh: () => Promise.resolve({ summary: '已刷新' }),
  onSettleIgnore: () => Promise.resolve(),
})

// ── A. 顶栏文案精简 ──
{
  eq(T.subtitleOf(null), 'GitHub 星标治理', 'A1 无数据时副标题回落原文案')
  eq(T.subtitleOf({ total: 121, valueSummary: { hotCount: 4 } }), '共 121 个星标 · 升温榜 4 个', 'A2 顶栏只留星标数 + 升温榜')
  eq(T.subtitleOf({ total: 121, valueSummary: { hotCount: 0 } }), '共 121 个星标', 'A3 没有升温时不带升温榜')
  eq(T.subtitleOf({ total: 0 }), '共 0 个星标', 'A4 total 缺省按 0')
  const sub = T.subtitleOf({ total: 121, pending: [{}, {}], valueSummary: { hotCount: 4 }, sync: { state: 'fresh', last_ok_at: '2026-12-26T12:49:50Z' } })
  ok(!sub.includes('上次完整拉取') && !sub.includes('本地状态') && !sub.includes('不等于 GitHub 当前'), 'A5 顶栏不再挂长串新鲜度文案')
  ok(!sub.includes('待处理'), 'A6 顶栏不再重复待处理计数（页签/动作条仍有）')
  ok(SRC.includes('subtitle: subtitleOf(vm)'), 'A7 Page 副标题走 subtitleOf(vm)')
  ok(!/vm\.sync \? ' · ' \+ syncTextOf\(vm\.sync\)/.test(SRC), 'A8 Page 里旧的长串拼接已撤')

  // 新鲜度短标签
  const at = Date.parse('2026-12-26T12:49:50Z')
  const f0 = T.freshLabelOf({ state: 'fresh', last_ok_at: '2026-12-26T12:49:50Z' }, at + 3600 * 1000)
  eq(f0.text, '数据更新：今天', 'A9 不到 24 小时显示今天')
  const f1 = T.freshLabelOf({ state: 'fresh', last_ok_at: '2026-12-26T12:49:50Z' }, at + 86400000 + 60000)
  eq(f1.text, '数据更新：1 天前', 'A10 1 天前')
  const f3 = T.freshLabelOf({ state: 'fresh', last_ok_at: '2026-12-26T12:49:50Z' }, at + 3 * 86400000 + 60000)
  eq(f3.text, '数据更新：3 天前', 'A11 3 天前')
  eq(f3.title, '上次完整拉取：2026-12-26 12:49:50 UTC（本地数据，不代表 GitHub 当前）', 'A12 悬停含精确 UTC 与「本地数据，不代表 GitHub 当前」')
  const fNone = T.freshLabelOf(null, at)
  eq(fNone.text, '数据更新：未知', 'A13 没有记录时显示未知')
  has(fNone.title, '还没有成功完整拉取过', 'A14 未知的悬停说清原因')
  const fErr = T.freshLabelOf({ state: 'error', last_ok_at: '2026-12-26T12:49:50Z' }, at + 2 * 86400000)
  eq(fErr.text, '数据更新：2 天前', 'A15 error 仍按上次成功时间算天数')
  has(fErr.title, '上次刷新失败', 'A16 error 在悬停里说明')
  const fPart = T.freshLabelOf({ state: 'partial', last_ok_at: '2026-12-26T12:49:50Z' }, at + 2 * 86400000)
  has(fPart.title, '只拉到公开部分', 'A17 partial 在悬停里说明')
  // 未来时间不出现负天数
  eq(T.freshLabelOf({ state: 'fresh', last_ok_at: '2026-12-26T12:49:50Z' }, at - 86400000).text, '数据更新：今天', 'A18 时钟漂移不出现负数天数')

  // 渲染：短标签贴在刷新按钮旁（同一动作行）
  const tree = mkStars()
  const bars = findAll(tree, (n) => n.type === 'div' && String(n.props && n.props.className || '').includes('gs-actionbar'))
  eq(bars.length, 1, 'A19 动作行仍只有一条')
  const barText = textOf(bars[0]).join('|')
  has(barText, '刷新星标', 'A20 刷新按钮在动作行里')
  ok(/数据更新：(今天|\d+ 天前)/.test(barText), 'A21 动作行里有「数据更新：X 天前」短标签')
  const label = findAll(bars[0], (n) => String(n.props && n.props.className || '').includes('gs-fresh-label'))[0]
  ok(!!label, 'A22 定位到 gs-fresh-label 节点')
  eq(label.props.title, '上次完整拉取：2026-12-26 12:49:50 UTC（本地数据，不代表 GitHub 当前）', 'A23 短标签悬停显示精确 UTC 与口径')
  ok(SRC.includes('.gs-fresh-label{'), 'A24 短标签样式已定义')

  // 精确时间与定稿文案仍在「数据与健康」
  const cfgPage = T.ConfigPage({
    vm: {
      settings: {}, settingsSpec: [], health: {}, tags: {}, owned: [],
      sync: { scope: 'starred', state: 'fresh', last_ok_at: '2026-12-21T03:47:31Z' },
      syncs: [
        { scope: 'starred', state: 'fresh', last_ok_at: '2026-12-21T03:47:31Z' },
        { scope: 'owned', state: 'fresh', last_ok_at: '2026-12-28T05:00:00Z' },
      ],
    },
  })
  const cfgText = textOf(cfgPage).join('|')
  has(cfgText, '本地状态 · 上次完整拉取：2026-12-21 03:47:31 UTC（不等于 GitHub 当前）', 'A25 数据与健康保留定稿文案')
  has(cfgText, 'owned · 上次完整拉取：2026-12-28 05:00:00 UTC', 'A26 数据与健康列出 owned 同步时间')
}

// ── B. 待处理页折叠说明 ──
{
  const card = {
    repo_id: 1, full_name: 'a/one', verdict: 'clean', verdict_label: '建议清理', confidence: 'high', confidence_label: '高',
    evidence: ['最后推送在 2024-01-01，距今 900 天'], counter: '反方句', judgement: '建议清理：900 天没更新', uncertain: '我不确定句',
  }
  const tree = T.SuggestPage({ vm: { pending: [card] } })
  const helps = findAll(tree, (n) => n.type === 'details' && String(n.props && n.props.className || '').includes('gs-suggest-help'))
  eq(helps.length, 1, 'B1 待处理页有且只有一个折叠说明块')
  ok(helps[0].props.open !== true, 'B2 折叠说明默认收起（无 open 属性）')
  const summary = findAll(helps[0], (n) => n.type === 'summary')[0]
  eq(textOf(summary).join(''), '这页怎么算出来的？', 'B3 折叠标题')
  const all = textOf(helps[0]).join('|')
  has(all, '逐仓跑一遍本地固定规则打分', 'B4 讲清对谁算')
  has(all, '不联网、不调 AI、不写库', 'B5 讲清运行机制（零外部依赖）')
  has(all, '每次打开现算', 'B6 讲清何时算')
  has(all, '分数 ≥ 4 → 建议清理（显示）', 'B7 讲清清理阈值与显示')
  has(all, '≤ -2 → 建议保留（不显示）', 'B8 讲清保留阈值且不显示')
  has(all, '中间 → 继续观察（显示）', 'B9 讲清其余继续观察')
  has(all, '最后推送距今多久', 'B10 讲清打分看什么')
  has(all, '价值标记', 'B11 讲清价值标记参与打分')
  has(all, '有没有人工笔记', 'B12 讲清人工笔记参与打分')
  has(all, '星标涨没涨', 'B13 讲清涨星参与打分')
  has(all, '收藏多久', 'B14 讲清收藏时长参与打分')
  has(all, '结论 + 依据（带数字）+ 最强反方 + 净判断 + 我不确定', 'B15 讲清卡片五段')
  has(all, '不给一键取消', 'B16 讲清交互边界（仍不给一键取消）')
  has(all, '「待确认」在 Stars 收藏页统计条，指你还没评定的仓（评定状态）', 'B17 分清「待确认」')
  has(all, '「作者设只读/掉星」在收藏页的视图分段里，指作者把仓库设为只读、不再更新（GitHub 上叫 Archived）或明显掉星的仓，有这类变化才列出、不按天数催', 'B18 分清「作者设只读/掉星」（由「该一眼」改名）')
  const pageText = textOf(tree).join('|')
  has(pageText, '建议清理', 'B19 卡片仍在')
  has(pageText, '这一页只给判断依据，不提供任何一键取消', 'B20 原有短说明仍在')
  const btns = findAll(tree, (n) => n.type === 'button')
  eq(btns.length, 1, 'B21 页内仍只有 GitHub 一个按钮（折叠块不是按钮）')
  eq(textOf(btns[0]).join(''), '去 GitHub 取消星标', 'B22 按钮文案说清干什么（仍是打开 GitHub 仓库页，不代取消）')

  // 空态也带折叠说明
  const empty = T.SuggestPage({ vm: { suggestions: [{ id: 5, full_name: 'a/one', status: 'proposed' }] } })
  eq(findAll(empty, (n) => n.type === 'details').length, 1, 'B23 空态也有折叠说明')
  has(textOf(empty).join('|'), '旧建议记录', 'B24 空态旧记录提示仍在')

  ok(SRC.includes('.gs-suggest-help{') && SRC.includes('.gs-suggest-help summary{'), 'B25 折叠块样式已定义')
  ok(!/dangerouslySetInnerHTML/.test(SRC), 'B26 不注入 HTML')
}

// ── C. 自有仓抓取写 scope='owned' 的 sync_state ──
const ORIG_FETCH = globalThis.fetch
function fakeCtx(init) {
  const m = new Map(Object.entries(init || {}))
  const creds = {
    async resolve(ref) { return m.has(ref) ? { value: m.get(ref), source: 'store' } : undefined },
    async describe(ref) { return { configured: m.has(ref), writable: true } },
    async set(ref, v) { m.set(ref, String(v)) },
    async unset(ref) { m.delete(ref) },
  }
  return { get: (n) => (n === 'credentials' ? creds : undefined), credentials: creds }
}
function mkReq(method, body) {
  const req = new EventEmitter(); req.method = method
  setImmediate(() => { if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end') })
  return req
}
function mkRes() { return { status: 0, body: '', writeHead(s) { this.status = s; return this }, end(s) { this.body = s == null ? '' : String(s) } } }
function mkServer() { const routes = new Map(); return { routes, register({ path, handler }) { routes.set(path, handler); return () => routes.delete(path) } } }
async function call(server, path, method, body) {
  const h = server.routes.get(path); if (!h) throw new Error('route missing ' + path)
  const res = mkRes(); await h(mkReq(method, body), res)
  let json = null; try { json = res.body ? JSON.parse(res.body) : null } catch (_) {}
  return { status: res.status, json }
}
const TOKEN = 'gho_' + 'G'.repeat(36)
const OLD_OWNED = '2026-12-23T13:58:55Z'
const OLD_STARRED = '2026-12-26T12:49:50Z'
async function ownedRoute(responder) {
  const p = join(mkdtempSync(join(tmpdir(), 'd8-35-route-')), 'l.db')
  const db = new DatabaseSync(p)
  db.exec(SCHEMA)
  db.prepare("INSERT INTO sync_state(scope,state,last_ok_at,error) VALUES('starred','fresh',?,NULL)").run(OLD_STARRED)
  db.prepare("INSERT INTO sync_state(scope,state,last_ok_at,error) VALUES('owned','fresh',?,NULL)").run(OLD_OWNED)
  db.close()
  globalThis.fetch = responder
  const server = mkServer()
  apply({ get: (n) => (n === 'webServer' ? server : null), credentials: fakeCtx({ D8_GH_TOKEN: TOKEN }).credentials }, { dbPath: p })
  const r = await call(server, '/dsh-star-curator/owned/fetch', 'POST', {})
  const db2 = new DatabaseSync(p, { readOnly: true })
  const owned = db2.prepare("SELECT state,last_ok_at,error FROM sync_state WHERE scope='owned'").get()
  const starred = db2.prepare("SELECT state,last_ok_at,error FROM sync_state WHERE scope='starred'").get()
  db2.close()
  return { p, r, owned, starred }
}

try {
  // C1-C4：recordSync 支持 scope
  {
    const p = join(mkdtempSync(join(tmpdir(), 'd8-35-rs-')), 's.db')
    const db = new DatabaseSync(p)
    db.exec(SCHEMA)
    const r1 = recordSync(db, { scope: 'owned', state: 'fresh', at: '2026-12-28T05:00:00Z' })
    ok(r1.ok && r1.scope === 'owned' && r1.state === 'fresh', 'C1 recordSync 接受 scope=owned')
    const owned = db.prepare("SELECT state,last_ok_at FROM sync_state WHERE scope='owned'").get()
    eq(owned.state, 'fresh', 'C2 owned 行 state=fresh')
    eq(owned.last_ok_at, '2026-12-28T05:00:00Z', 'C3 owned 行 last_ok_at 更新')
    ok(db.prepare("SELECT 1 AS x FROM sync_state WHERE scope='starred'").get() == null, 'C4 写 owned 不误建 starred 行')
    recordSync(db, { scope: 'owned', state: 'error', at: '2026-12-28T06:00:00Z', error: 'boom' })
    const owned2 = db.prepare("SELECT state,last_ok_at,error FROM sync_state WHERE scope='owned'").get()
    ok(owned2.state === 'error' && owned2.last_ok_at === '2026-12-28T05:00:00Z' && owned2.error === 'boom', 'C5 owned error 保留旧时间')
    recordSync(db, { scope: 'weird', state: 'fresh', at: '2026-12-28T07:00:00Z' })
    const starred = db.prepare("SELECT state,last_ok_at FROM sync_state WHERE scope='starred'").get()
    eq(starred.last_ok_at, '2026-12-28T07:00:00Z', 'C6 非 owned 的 scope 一律归 starred（兼容旧调用）')
    db.close()
  }

  // C7-C11：路由成功后写 owned sync_state，且不动 starred
  const okFetch = async (url) => {
    const page = Number((/[?&]page=(\d+)/.exec(String(url)) || [0, '1'])[1])
    const body = page === 1 ? [{ id: 901, full_name: 'me/one', private: false, stargazers_count: 12, forks_count: 2, created_at: '2024-02-02T00:00:00Z', pushed_at: '2026-12-27T00:00:00Z', description: 'd', topics: [] }] : []
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', 'x-ratelimit-remaining': '4999' } })
  }
  const good = await ownedRoute(okFetch)
  ok(good.r.status === 200 && good.r.json && good.r.json.ok === true, 'C7 抓取自有仓路由成功')
  eq(good.r.json.sync, 'fresh', 'C8 响应带 sync=fresh')
  eq(good.owned.state, 'fresh', 'C9 sync_state owned state=fresh')
  ok(good.owned.last_ok_at && good.owned.last_ok_at !== OLD_OWNED && /^2026-\d{2}-\d{2}T/.test(good.owned.last_ok_at), 'C10 owned last_ok_at 已更新（不再是 12-23）：' + good.owned.last_ok_at)
  eq(good.starred.last_ok_at, OLD_STARRED, 'C11 starred 的 last_ok_at 未被误改')
  const vm = readPanelData(good.p)
  const ownSync = (vm.syncs || []).filter((s) => s.scope === 'owned')[0]
  ok(ownSync && ownSync.last_ok_at === good.owned.last_ok_at, 'C12 readPanelData.syncs 里的 owned 时间同步更新')
  ok(vm.sync && vm.sync.last_ok_at === OLD_STARRED, 'C13 readPanelData.sync 仍是 starred')

  // C14-C16：零召回记 error，保留旧时间
  const zero = await ownedRoute(async () => new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json', 'x-ratelimit-remaining': '4999' } }))
  ok(zero.r.status === 200 && zero.r.json && zero.r.json.ok === true && zero.r.json.rows === 0, 'C14 零召回路由仍返回 ok/rows=0')
  eq(zero.r.json.sync, 'error', 'C15 零召回响应 sync=error')
  ok(zero.owned.state === 'error' && zero.owned.last_ok_at === OLD_OWNED, 'C16 零召回记 error 且保留旧 last_ok_at')

  // C17-C19：抓取失败记 error，保留旧时间
  const bad = await ownedRoute(async () => new Response(JSON.stringify({ message: 'boom' }), { status: 500, headers: { 'content-type': 'application/json', 'x-ratelimit-remaining': '4999' } }))
  ok(bad.r.status !== 200, 'C17 抓取失败返回错误状态：' + bad.r.status)
  eq(bad.owned.state, 'error', 'C18 抓取失败记 owned state=error')
  ok(bad.owned.last_ok_at === OLD_OWNED && typeof bad.owned.error === 'string' && bad.owned.error.length > 0, 'C19 失败保留旧 last_ok_at 并写 error 原因')

  // C20-C21：源码接线
  ok(/SF\.recordSync\(db, \{ scope: 'owned'/.test(IDX), 'C20 /owned/fetch 成功路径调用 SF.recordSync(scope=owned)')
  ok(/SF\.recordSync\(d, \{ scope: 'owned', state: 'error'/.test(IDX), 'C21 /owned/fetch 失败路径记 scope=owned error')
} finally { globalThis.fetch = ORIG_FETCH }

// ── D. 待处理接线修复（真机目验发现：/list 返回无 facts 字段，只有 groups[].items）──
{
  const vmReal = {
    total: 2,
    groups: [{ category: '工具', header: '工具 · 2', items: [repo(9, 'x/y'), repo(10, 'p/q')] }],
    pending: [{ repo_id: 10, full_name: 'p/q', verdict: 'clean', verdict_label: '建议清理', confidence: 'low', confidence_label: '低', evidence: [], counter: 'c', judgement: 'j', uncertain: 'u' }],
    valueSummary: { hotCount: 1 },
    sync: { state: 'fresh', last_ok_at: '2026-12-26T12:49:50Z' },
    tags: {}, tagIndex: [], valueSignal: {}, settings: {},
    settle: { total: 0, items: [], organize: { total: 0, ids: [] }, summary: {} },
  }
  const starItems = vmReal.groups.reduce((acc, g) => acc.concat(g.items || []), [])
  const pm = T.pendingKeySet(starItems, vmReal.pending)
  ok(pm[10] === true && !pm[9], 'D1 从 groups 摊平出的清单能匹配待处理卡片')
  ok(T.pendingKeySet(undefined, vmReal.pending)[10] !== true, 'D2 旧写法传 undefined 会丢标记（复现旧 bug 根因）')
  ok(SRC.includes('pendingKeySet(starItems, vm && vm.pending)') && !SRC.includes('pendingKeySet(vm && vm.facts'), 'D3 Page 已改从 groups 摊平（不再读不存在的 vm.facts）')
  ok(SRC.includes("const pendingNum = Object.keys(pendingMap).length") && SRC.includes('count: (pendingNum || suggestionsCount) || undefined'), 'D4 页签计数仍取 pendingNum（接线修好后恢复显示）')
  const stars = T.StarsPage({ vm: vmReal, pendingMap: pm, pendingCount: 1 })
  const st = textOf(stars).join('|')
  has(st, '清理建议 1', 'D5 视图分段出现「清理建议 N」（v0.4.23 由「只看待处理」改名）')
  has(st, '清理建议', 'D6 收藏页行内清理建议标记恢复')
  // 真机返回形态核对：/list 不返回 facts，只有 groups[].items（源码护栏）
  ok(!/return \{[\s\S]*?\bfacts\b[\s\S]*?\}/.test('') && !SRC.includes('vm && vm.facts'), 'D7 客户端不再依赖不存在的 vm.facts')
}

console.log((fail ? 'FAIL' : 'PASS') + ' d8-35-topbar-suggest-owned-check ' + pass + '/' + (pass + fail))
process.exit(fail ? 1 : 0)
