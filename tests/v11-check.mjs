/**
 * V1.1 UI 前端红队：搜索/筛选/排序 + 卡片信息 + 备注/分类编辑 + 开 GitHub + 复制信息。
 * 无 DOM，假 React 载入 client.js，调用 __test。
 *   node tests/v11-check.mjs [--holdout]
 */
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = readFileSync(join(HERE, '..', 'client.js'), 'utf8')
const holdout = process.argv.includes('--holdout')
const store = []
function check(name, cond, detail = '') { store.push({ name, ok: !!cond, detail }) }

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
globalThis.window = { __ModuleLoader__: { load(c) {} } }
globalThis.document = { createElement: () => ({ setAttribute() {}, appendChild() {}, textContent: '' }), head: { appendChild() {} } }
let cfg = null
globalThis.window.__ModuleLoader__.load = (c) => { cfg = c }
await import(pathToFileURL(join(HERE, '..', 'client.js')).href + '?v=' + Date.now())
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
function buttons(node, acc = []) {
  if (!node || typeof node !== 'object') return acc
  if (Array.isArray(node)) { node.forEach((n) => buttons(n, acc)); return acc }
  if (typeof node.type === 'function') { buttons(node.type(node.props), acc); return acc }
  if (node.type === 'button') acc.push(node)
  if (node.children) node.children.forEach((n) => buttons(n, acc))
  return acc
}

const rows = [
  { repo_id: 1, full_name: 'octo/alpha', category: '插件', status: '待确认', note: 'Alpha 项目', description: 'Alpha 项目', user_note: '', stars: 120, language: 'JavaScript', pushed_at: '2026-12-20', topics: ['cli'] },
  { repo_id: 2, full_name: 'octo/beta', category: '工具', status: '待确认', note: 'Beta 工具', description: 'Beta 工具', user_note: '我写的备注', stars: 8, language: 'Python', pushed_at: '2026-10-01', topics: [] },
  { repo_id: 3, full_name: 'acme/gamma', category: '学习', status: '已确认', note: 'Gamma 教程', description: 'Gamma 教程', user_note: '', stars: 999, language: 'Go', pushed_at: '2026-12-19', topics: ['docs'] },
]

if (!holdout) {
  check('source has note route', SRC.includes('/dsh-star-curator/note'))
  check('source has category route', SRC.includes('/dsh-star-curator/category'))
  check('source has toolbar css', SRC.includes('gs-toolbar') && SRC.includes('gs-search'))
  check('filterAndSort exported', T && typeof T.filterAndSort === 'function')
  const q = T.filterAndSort(rows, { query: 'alpha' })
  check('search by name/desc', q.length === 1 && q[0].full_name === 'octo/alpha', JSON.stringify(q.map(x => x.full_name)))
  const q2 = T.filterAndSort(rows, { query: '备注' })
  check('search hits user_note', q2.length === 1 && q2[0].repo_id === 2, JSON.stringify(q2.map(x => x.repo_id)))
  const byCat = T.filterAndSort(rows, { category: '工具' })
  check('filter by category', byCat.length === 1 && byCat[0].repo_id === 2)
  const byStars = T.filterAndSort(rows, { sort: 'stars' })
  check('sort stars desc', byStars[0].repo_id === 3 && byStars[2].repo_id === 2, JSON.stringify(byStars.map(x => x.repo_id)))
  const byName = T.filterAndSort(rows, { sort: 'name' })
  check('sort name asc', byName[0].full_name === 'acme/gamma')
  const card = T.Card({ c: rows[0], onNote() {}, onCategory() {} })
  const ct = texts(card)
  check('card shows stars/language', ct.join('|').includes('120') && ct.join('|').includes('JavaScript'), ct.join('|'))
  const cb = buttons(card).flatMap(b => texts(b))
  check('card has edit/copy/open buttons', ['编辑备注', '复制信息', 'GitHub'].every(x => cb.includes(x)), cb.join('|'))
  check('source has search placeholder', SRC.includes('搜索仓库'))
  check('source has sort options', SRC.includes('星数↓') && SRC.includes('更新时间↓'))
  const stars = T.StarsPage({ vm: { groups: [{ category: '工具', header: '工具 · 1', items: [rows[1]] }] }, onNote() {}, onCategory() {} })
  check('stars renders toolbar + card', texts(stars).join('|').includes('工具 · 1') && texts(stars).join('|').includes('octo/beta'))
} else {
  // 空关键词不变、未知分类返回空、无数据安全
  const all = T.filterAndSort(rows, {})
  check('empty filter keeps all', all.length === 3)
  const none = T.filterAndSort(rows, { category: '不存在' })
  check('unknown category -> none', none.length === 0)
  const noStars = T.filterAndSort([{ repo_id: 9, full_name: 'x/y', note: '' }], { sort: 'stars' })
  check('missing stars safe', noStars.length === 1)
  const card = T.Card({ c: { repo_id: 9, full_name: 'x/y', note: '' }, onNote() {}, onCategory() {} })
  const cb = buttons(card).flatMap(b => texts(b))
  check('card minimal safe', cb.includes('编辑备注'))
}

const ok = store.filter(x => x.ok).length
console.log((holdout ? '== V11 HOLDOUT ' : '== V11 DEV ') + ok + '/' + store.length + ' ==')
for (const x of store) if (!x.ok) console.log('  FAIL:', x.name, '|', x.detail)
process.exit(ok === store.length ? 0 : 1)
