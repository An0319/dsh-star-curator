/**
 * D8-11-7 红队：四页整页 client（结构 + 无 DOM 渲染冒烟）。
 * 用假 window.__ModuleLoader__ / 假 React 载入 client.js，调用 __test 组件检查产物。
 *   node tests/page-check.mjs            # DEV
 *   node tests/page-check.mjs --holdout  # HOLDOUT
 */
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = readFileSync(join(HERE, '..', 'client.js'), 'utf8')

const dev = []
const ho = []
function check(store, name, cond, detail = '') { store.push({ name, ok: !!cond, detail }) }

// ---- 极简 React DOM 无关桩 ----
const React = {
  Fragment: 'Fragment',
  createElement(type, props, ...kids) {
    const children = []
    const push = (k) => { if (Array.isArray(k)) k.forEach(push); else if (k != null && k !== false) children.push(k) }
    push(kids)
    const p = props || {}
    if (children.length && p.children === undefined) p.children = children.length === 1 ? children[0] : children
    return { type, props: p, children }
  },
  useState(init) { return [typeof init === 'function' ? init() : init, () => {}] },
  useRef(v) { return { current: v } },
  useEffect() {},
  useId() { return 'uid' + (React.__uid = (React.__uid || 0) + 1) },
  Component: class { constructor(props) { this.props = props || {} } setState() {} },
}
const fakeDocument = { createElement: () => ({ setAttribute() {}, appendChild() {}, textContent: '' }), head: { appendChild() {} } }
let cfg = null
globalThis.window = { __ModuleLoader__: { load(c) { cfg = c } } }
globalThis.document = fakeDocument

await import(pathToFileURL(join(HERE, '..', 'client.js')).href)
const mod = cfg.factory((n) => { if (n === 'react') return React; throw new Error('unexpected require ' + n) })
const T = mod.__test

function texts(node, acc = []) {
  if (node == null) return acc
  if (typeof node === 'string' || typeof node === 'number') { acc.push(String(node)); return acc }
  if (Array.isArray(node)) { node.forEach((n) => texts(n, acc)); return acc }
  if (typeof node.type === 'function') { texts(node.type(node.props), acc); return acc }
  if (node.children) node.children.forEach((n) => texts(n, acc))
  return acc
}
function byClass(node, cls, acc = []) {
  if (!node || typeof node !== 'object') return acc
  if (Array.isArray(node)) { node.forEach((n) => byClass(n, cls, acc)); return acc }
  if (typeof node.type === 'function') { byClass(node.type(node.props), cls, acc); return acc }
  if (node.props && String(node.props.className || '').split(/\s+/).includes(cls)) acc.push(node)
  if (node.children) node.children.forEach((n) => byClass(n, cls, acc))
  return acc
}
function typeSet(node, acc = new Set()) {
  if (!node || typeof node !== 'object') return acc
  if (Array.isArray(node)) { node.forEach((n) => typeSet(n, acc)); return acc }
  if (typeof node.type === 'function') { acc.add(node.type); typeSet(node.type(node.props), acc); return acc }
  if (node.children) node.children.forEach((n) => typeSet(n, acc))
  return acc
}
function buttons(node, acc = []) {
  if (!node || typeof node !== 'object') return acc
  if (Array.isArray(node)) { node.forEach((n) => buttons(n, acc)); return acc }
  if (typeof node.type === 'function') { buttons(node.type(node.props), acc); return acc }
  if (node.type === 'button') acc.push(node)
  if (node.children) node.children.forEach((n) => buttons(n, acc))
  return acc
}

function devTest() {
  check(dev, 'factory exports plugin', mod.plugin && typeof mod.plugin.apply === 'function')
  check(dev, 'source has action route', SRC.includes('/dsh-star-curator/action'))
  check(dev, 'source has page shell', SRC.includes('gs-page') && SRC.includes('gs-navitem'))
  // Page 四 tab
  const page = T.Page({ onClose() {} })
  const tx = texts(page)
  for (const t of ['我的仓库', 'Stars 收藏', '清理建议', '数据与健康']) check(dev, 'tab ' + t, tx.includes(t), tx.join('|'))
  // Owned
  const owned = T.OwnedPage({ vm: { owned: [{ repo_id: 1, full_name: 'An0319/OmniNexus', visibility: 'public' }] } })
  const ot = texts(owned)
  check(dev, 'owned renders repo+visibility', ot.includes('An0319/OmniNexus') && ot.includes('public'), ot.join('|'))
  check(dev, 'owned empty state', texts(T.OwnedPage({ vm: {} })).join('').includes('暂无自有仓库'))
  // Owned 交互：行可点、详情有 GitHub 动作
  const ownedEl = T.OwnedPage({ vm: { owned: [{ repo_id: 7, full_name: 'me/repo', visibility: 'private' }] } })
  const ownedBtns = buttons(ownedEl)
  check(dev, 'owned rows clickable', ownedBtns.length >= 1 && typeof ownedBtns[0].props.onClick === 'function', 'buttons=' + ownedBtns.length)
  check(dev, 'owned has github action', SRC.includes('在 GitHub 打开') && SRC.includes('openGithub'))
  check(dev, 'owned empty-detail cue', texts(ownedEl).join('|').includes('选择一个仓库'))
  // Stars
  const stars = T.StarsPage({ vm: { groups: [{ category: 'idea', header: 'idea · 1', items: [{ repo_id: 9, full_name: 'x/y', status: '待确认', category: 'idea', revision_hash: 'abc' }] }] } })
  const st = texts(stars)
  check(dev, 'stars renders header+repo', st.includes('idea · 1') && st.includes('x/y'), st.join('|'))
  // D8-19-1 修订（维护者 2026-12-24）：待处理页不再给「去取消」按钮，改成辩证卡 + GitHub 跳转。
  const spEmpty = T.SuggestPage({ vm: { suggestions: [{ id: 5, full_name: 'a/one', reason: '过时', status: 'proposed' }] } })
  const seLabels = buttons(spEmpty).flatMap((b) => texts(b))
  check(dev, 'pending page has no cancel buttons',
    !seLabels.includes('同意取消') && !seLabels.includes('暂缓') && !seLabels.includes('保留'), seLabels.join('|'))
  const emptyText = texts(spEmpty).join('|')
  check(dev, 'pending page mentions old records read-only', emptyText.includes('旧建议记录'), emptyText)

  const opened = []
  globalThis.window.open = (u) => opened.push(u)
  const pendCard = {
    full_name: 'a/one', verdict: 'clean', verdict_label: '建议清理', confidence: 'high', confidence_label: '高',
    evidence: ['最后推送在 2024-01-01，距今 900 天', '星标 12 个，收藏于 2025-05-03（600 天前）', '只有 2 次快照，涨星趋势算不出来（至少要 2 次）'],
    counter: '它 12 个星标、900 天没更新；真要留它的理由通常是"以后还要翻它的实现"',
    judgement: '建议清理：900 天没更新、星标 12 且不涨',
    uncertain: '我不知道你本地是不是还留着它的 clone',
  }
  const sp = T.SuggestPage({ vm: { pending: [pendCard] } })
  const spText = texts(sp).join('|')
  check(dev, 'pending card shows four sections',
    spText.includes('建议清理') && spText.includes('反方') && spText.includes('净判断') && spText.includes('我不确定'), spText)
  check(dev, 'pending card shows evidence lines', spText.includes('距今 900 天') && spText.includes('星标 12 个'), spText)
  check(dev, 'pending card shows confidence', spText.includes('置信度高'), spText)
  const gb = buttons(sp).find((b) => texts(b).join('').includes('GitHub'))
  if (gb) gb.props.onClick()
  check(dev, 'github button opens repo', opened[0] === 'https://github.com/a/one', JSON.stringify(opened))
  check(dev, 'github button is the only action', buttons(sp).length === 1, String(buttons(sp).length))
  // Config
  check(dev, 'health page shows db+schema+audit', (() => {
    const t = texts(T.ConfigPage({ vm: { dbPath: 'x.db', schema: 7, total: 129, auditRows: 12, auditKeep: 500, undoWindowHours: 24, tagIndex: [{ tag: 'a', count: 1 }], sync: { state: 'fresh' } } })).join('|')
    return t.includes('x.db') && t.includes('v7') && t.includes('12') && t.includes('500') && !t.includes('python refresh_stars.py')
  })())
  // D8-15：相对时间 + 标签编辑 + 翻译按钮
  check(dev, 'relative time 3 天前', (() => {
    const pushed = new Date(Date.now() - 3 * 86400000 - 60000).toISOString()
    const el = T.Card({ c: { repo_id: 1, full_name: 'a/b', pushed_at: pushed } })
    return texts(el).join('|').includes('3 天前')
  })())
  const tagCalls = []
  const card2 = T.Card({
    c: { repo_id: 5, full_name: 'a/c', tags: ['爬虫', '数据'] },
    onTagAdd: (id, t) => tagCalls.push(['add', id, t]),
    onTagRemove: (id, t) => tagCalls.push(['del', id, t]),
  })
  const c2t = texts(card2)
  check(dev, 'card shows tags', c2t.includes('爬虫') && c2t.includes('数据'), c2t.join('|'))
  const c2b = buttons(card2)
  const tagX = c2b.find((b) => b.props && String(b.props['aria-label'] || '').includes('移除标签'))
  check(dev, 'tag remove wired', !!tagX, 'buttons=' + c2b.length)
  if (tagX) { tagX.props.onClick(); check(dev, 'tag remove payload', JSON.stringify(tagCalls) === JSON.stringify([['del', 5, '爬虫']]), JSON.stringify(tagCalls)) }
  check(dev, 'tag input present', SRC.includes('gs-taginput') && SRC.includes('/dsh-star-curator/tags/add'))
  // D8-15 修订：说明（网站源）与备注（自写）必须两栏独立，不互相回退
  const sep1 = texts(T.Card({ c: { repo_id: 11, full_name: 's/one', description: '站点描述', user_note: '我的备注' } })).join('|')
  check(dev, 'card shows 说明 and 备注 separately', sep1.includes('说明') && sep1.includes('站点描述') && sep1.includes('备注') && sep1.includes('我的备注'), sep1.slice(0, 300))
  const sep2 = texts(T.Card({ c: { repo_id: 12, full_name: 's/two', description: 'only site' } })).join('|')
  check(dev, 'empty note shows placeholder not description', sep2.includes('only site') && sep2.includes('未填写'), sep2.slice(0, 300))
  const sep3 = texts(T.Card({ c: { repo_id: 13, full_name: 's/three', user_note: 'only mine' } })).join('|')
  check(dev, 'empty description shows dash not note', sep3.includes('only mine') && !sep3.includes('无简介'), sep3.slice(0, 300))
  // 标签筛选栏
  // 7-B（G6/G7/G8/G10/G11）：导出 / 概览 / 相关度 / 键盘 / 密度
  check(dev, 'export csv button present', texts(stars).join('|').includes('导出 CSV'))
  check(dev, 'overview stats bar present', texts(stars).join('|').includes('已确认') && texts(stars).join('|').includes('升温'))
  const csv = T.toCsv([{ repo_id: 7, full_name: 'a/b', category: '工具', value_level: 'high', status: 'confirmed', tags: ['爬虫', 'OCR'], stars: 12, language: 'Python', pushed_at: '2026-12-01T00:00:00Z', description: '有"引号"的说明', user_note: '我的备注' }])
  check(dev, 'csv header + escaping', csv.split('\n')[0] === 'repo_id,full_name,category,value_level,status,tags,focus,stars,language,pushed_at,description,user_note' && csv.includes('"有""引号""的说明"') && csv.includes('"爬虫|OCR"') && csv.split('\n')[1].startsWith('"7","a/b","工具","high","confirmed","爬虫|OCR","0",'), csv.slice(0, 160))
  check(dev, 'csv row count', csv.split('\n').length === 2)
  const pool = [{ repo_id: 1, full_name: 'zzz/x', description: 'pdf 工具' }, { repo_id: 2, full_name: 'pdf-reader/core', description: 'x' }, { repo_id: 3, full_name: 'a/b', description: 'x', tags: ['pdf'] }]
  const ranked = T.filterAndSort(pool, { query: 'pdf', sort: 'cat' })
  check(dev, 'search ranks name before tag before description', ranked[0].repo_id === 2 && ranked[1].repo_id === 3 && ranked[2].repo_id === 1, ranked.map(function (c) { return c.repo_id }).join(','))
  check(dev, 'score weights', T.score({ full_name: 'pdf' }, 'pdf') === 5 && T.score({ full_name: 'a', tags: ['pdf'] }, 'pdf') === 3)
  check(dev, 'keyboard handlers in source', SRC.includes("e.key === '/'") && SRC.includes("e.key === 'j'") && SRC.includes("e.key === 'Escape'"))
  check(dev, 'density toggle removed (维护者判无意义)', !SRC.includes('gs-dense') && !SRC.includes('flipDensity'))
  check(dev, 'feature contract exported', Array.isArray(T.FEATURE_CONTRACT) && T.FEATURE_CONTRACT.length >= 10 && typeof T.KIT_VERSION === 'string')
  // 7-C（U1–U13）：骨架三态 / 组头吸顶 / ↑N 释义 / aria / 首字母头像 / 动效降级
  const skel = texts(T.Skeleton({ rows: 3 })).join('|')
  check(dev, 'skeleton renders rows', typeof skel === 'string' && SRC.includes('gs-skel'))
  check(dev, 'group head sticky class in source', SRC.includes('gs-group-head') && SRC.includes('position:sticky'))
  check(dev, 'up-arrow explained via tooltip not text', SRC.includes('↑N = 比上次快照多 N 星') && !texts(stars).join('|').includes('快捷键：'))
  check(dev, 'aria labels on toolbar controls', SRC.includes("'aria-label': '按分类筛选'") && SRC.includes("'aria-label': '排序方式'"))
  check(dev, 'reduced motion guard', SRC.includes('prefers-reduced-motion: reduce'))
  check(dev, 'focus-visible ring', SRC.includes(':focus-visible'))
  check(dev, 'initials fallback', T.initials('An0319/OmniNexus') === 'AO' && T.initials('solo') === 'S' && T.initials('') === '?')
  check(dev, 'avatar renders initials', texts(T.Avatar({ name: 'An0319/OmniNexus' })).join('') === 'AO')
  check(dev, 'narrow container rule', SRC.includes('max-width:760px'))
  // 运行时自检（契约第二道锁）：缺符号必须能报出来
  check(dev, 'selfCheck green on current build', Array.isArray(T.selfCheck()) && T.selfCheck().length === 0)
  check(dev, 'selfCheck detects missing symbol', JSON.stringify(T.selfCheck([{ id: 'x.y', front: 'toCsv' }], {})) === '["x.y"]')
  check(dev, 'selfCheck skips prop-kind entries', T.selfCheck([{ id: 'x.z', front: 'onValue', kind: 'prop' }], {}).length === 0)
  const withTags = T.StarsPage({ vm: { groups: [{ category: 'idea', header: 'idea · 1', items: [{ repo_id: 9, full_name: 'x/y' }] }], tags: { 9: ['爬虫'] }, tagIndex: [{ tag: '爬虫', count: 1 }] } })
  check(dev, 'tag filter bar', texts(withTags).join('|').includes('爬虫'), texts(withTags).join('|').slice(0, 200))
  // ---- D8-14 · 7-A 前端接线 ----
  const cCalls = []
  const card = T.Card({ c: { repo_id: 9, full_name: 'x/y', status: '待确认', category: 'idea', value_level: 'low', review_status: 'pending' }, onValue: (id, v) => cCalls.push(['value', id, v]), onStatus: (id, v) => cCalls.push(['status', id, v]) })
  const cb = buttons(card)
  const cl = cb.flatMap((b) => texts(b))
  check(dev, 'card value seg buttons', cl.includes('高') && cl.includes('中') && cl.includes('低') && cl.includes('待定'), cl.join('|'))
  check(dev, 'card status seg buttons', cl.includes('待确认') && cl.includes('已确认'), cl.join('|'))
  const seg = (t) => cb.find((b) => texts(b).includes(t) && b.props.className && String(b.props.className).includes('gs-seg-btn'))
  seg('高').props.onClick(); seg('已确认').props.onClick()
  check(dev, 'card seg wired', JSON.stringify(cCalls) === JSON.stringify([['value', 9, 'high'], ['status', 9, 'confirmed']]), JSON.stringify(cCalls))
  const onOff = seg('待定')
  check(dev, 'current value marked pressed', onOff.props['aria-pressed'] === 'false', String(onOff.props['aria-pressed']))
  // 批量入口 + 路由
  const tb = buttons(stars).flatMap((b) => texts(b))
  check(dev, 'stars has batch entry', tb.includes('批量改'), tb.join('|'))
  check(dev, 'source has batch route', SRC.includes('/dsh-star-curator/batch') && SRC.includes('gs-batchbar'))
  check(dev, 'source has undo route + button', SRC.includes('/dsh-star-curator/undo') && SRC.includes('撤销上一次改动'))
  // 涨星徽标：signal 里的 delta 进 row meta
  const sgStars = T.StarsPage({ vm: { groups: [{ category: 'idea', header: 'idea · 1', items: [{ repo_id: 9, full_name: 'x/y', stars: 128, status: '待确认' }] }], valueSignal: { 9: { deltaStars: 28, hot: true } } } })
  check(dev, 'stars shows delta badge', texts(sgStars).join('|').includes('↑28'), texts(sgStars).join('|'))
  // D8-17-5：徽标必须挂在行上（独立元素 + 类名），而不是塞进 meta 文本
  const hotBadges = byClass(sgStars, 'gs-badge-hot')
  check(dev, 'delta badge is its own element', hotBadges.length === 1, String(hotBadges.length))
  check(dev, 'delta badge text', hotBadges.length === 1 && texts(hotBadges[0]).join('') === '↑28')
  check(dev, 'delta badge explained via title', hotBadges.length === 1 && /比上次快照多 28 星/.test(String(hotBadges[0].props.title)))
  const metas = byClass(sgStars, 'w-row-meta').map((n) => texts(n).join(''))
  check(dev, 'meta line no longer carries ↑N', metas.every((m) => !m.includes('↑')), metas.join('|'))
  // 语言变动徽标（signal.newLanguage）
  const langStars = T.StarsPage({ vm: { groups: [{ category: 'idea', header: 'idea · 1', items: [{ repo_id: 11, full_name: 'a/b' }] }], valueSignal: { 11: { newLanguage: { from: 'Python', to: 'TypeScript' } } } } })
  const langBadge = byClass(langStars, 'gs-badge').filter((n) => !String(n.props.className).includes('gs-badge-hot'))
  check(dev, 'language change badge', langBadge.length === 1 && texts(langBadge[0]).join('') === 'TypeScript', String(langBadge.length))
  // 行组件必须是稳定类型：内联定义会让 React 每次渲染都当新组件 → 整列卸载重挂 → 点仓库后滚动条回顶（维护者 2026-12-23 bug）
  const rowTypes = [...typeSet(sgStars)].filter((t) => t === T.LedgerRow)
  check(dev, 'rows use the stable LedgerRow type', rowTypes.length === 1, String(rowTypes.length))
  check(dev, 'LedgerRow is a factory-scope component (not re-created per render)',
    typeof T.LedgerRow === 'function' && SRC.indexOf('function LedgerRow') < SRC.indexOf('function StarsPage'))
  // 撤销按钮：vm.undoable 存在才出现
  check(dev, 'undo button hidden without undoable', !texts(T.Page({})).join('|').includes('撤销上一次改动'))
  // D8-22-3：归到「待处理」的仓库仍然留在收藏页，但要打上「待处理」标（维护者原话：特殊显示）。
  const pendVm = {
    facts: [
      { repo_id: 9, full_name: 'x/y', stars: 128 },
      { repo_id: 10, full_name: 'p/q', stars: 5 },
    ],
    groups: [{ category: 'idea', header: 'idea · 2', items: [{ repo_id: 9, full_name: 'x/y', stars: 128 }, { repo_id: 10, full_name: 'p/q', stars: 5 }] }],
    suggestions: [],
    pending: [{ repo_id: 10, full_name: 'p/q', verdict: 'clean' }],
    tags: {}, valueSignal: {}, sync: {}, total: 2,
  }
  const pended = T.StarsPage({ vm: pendVm, pendingMap: { 10: true }, pendingCount: 1 })
  const pendedTxt = texts(pended).join('|')
  check(dev, 'stars page keeps pending repos visible', pendedTxt.includes('p/q'), pendedTxt)
  check(dev, 'stars page marks pending rows', pendedTxt.includes('清理建议'), pendedTxt)
  check(dev, 'pending row gets its own class',
    /props\.pending \? ' gs-row-pending'/.test(SRC))
  check(dev, 'only-pending view carries its count', pendedTxt.includes('清理建议 1'), pendedTxt)
  check(dev, 'stars tab count stays the full total (no hidden subtraction)',
    /id: 'stars', label: 'Stars 收藏', count: vm \? Number\(vm\.total \|\| 0\)/.test(SRC) && !/Number\(vm\.total \|\| 0\) - pendingNum/.test(SRC))
  check(dev, 'pending marks come from dialectic cards, not the empty suggestions table',
    SRC.includes('pendingKeySet(starItems, vm && vm.pending)') && SRC.includes('(vm && vm.groups)'))
  // D8-22-1：没配 client_id 时按钮不许消失，且点它先把你送到 GitHub 建 App 页
  check(dev, 'login button survives missing client id',
    SRC.includes('onClick: needCid ? function () { setShowCid(true); openOauthAppPage() } : startLogin'))
  check(dev, 'missing client id opens the OAuth app page',
    SRC.includes('https://github.com/settings/applications/new?'))
  // D8-21-C → D8-22-12：刷新失败保留后端给出的下一步（缺 scope / 限流 / 撤销各不相同），
  // 不能再用一句「先去 GitHub 登录」覆盖 403 的真实原因。
  check(dev, 'refresh failure says what to do next', SRC.includes("刷新失败：' + m"))
}

function hoTest() {
  // D8-19-1：旧建议状态不再产生操作按钮，只在空态里以「旧建议记录 N 条」计数出现
  const out = texts(T.SuggestPage({ vm: { suggestions: [{ id: 1, full_name: 'a/b', status: 'kept' }, { id: 2, full_name: 'c/d', status: 'agreed' }] }, onAction() {} })).join('|')
  check(ho, 'resolved suggestions are not actionable', !out.includes('同意取消') && !out.includes('暂缓'), out)
  // 空态文案换成「没有需要处理的仓」
  check(ho, 'suggest empty state', out.includes('没有需要处理的仓'), out)
  // 有 pending 时必须渲染依据行，且不许出现任何取消类按钮
  const sp = T.SuggestPage({ vm: { pending: [{ full_name: 'z/q', verdict: 'watch', verdict_label: '继续观察', confidence: 'low', confidence_label: '低', evidence: ['只有 0 次快照，涨星趋势算不出来（至少要 2 次）'], counter: 'x', judgement: '继续观察：y', uncertain: 'z' }] } })
  check(ho, 'pending card renders evidence', texts(sp).join('|').includes('涨星趋势算不出来'), texts(sp).join('|'))
  // config syncs json state
  check(ho, 'config sync json', texts(T.ConfigPage({ vm: { syncs: [{ state: 'fresh' }, { state: 'owned' }] } })).join('|').includes('fresh'))
}

function report(store, title) {
  const ok = store.filter((x) => x.ok).length
  console.log(`== ${title} ${ok}/${store.length} ==`)
  for (const x of store) if (!x.ok) console.log('  FAIL:', x.name, '|', x.detail)
  return ok === store.length
}

if (process.argv.includes('--holdout')) { hoTest(); process.exit(report(ho, 'HOLDOUT') ? 0 : 1) }
devTest(); process.exit(report(dev, 'DEV') ? 0 : 1)
