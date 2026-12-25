/**
 * D1 必修显示 bug 三项验收（真库口径：status 是中文「已确认/待确认」；describeSettings() 实际输出）
 *   1) 统计条按中文 status 正确计数（已确认 N / 待确认 0）；
 *   2) 评定 SegRow「已确认」能高亮（中文 status 归一成英文键）；
 *   3) 设置页 OAuth Client ID 渲染成文本框、提示不含 undefined；数字项行为不变。
 * 无 DOM：假 React 载入 client.js，调 __test 纯函数与组件；不碰真库。
 *   node tests/d8-23-display-check.mjs
 */
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describeSettings } from '../lib/settings.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = readFileSync(join(HERE, '..', 'client.js'), 'utf8')

const store = []
function check(name, cond, detail = '') { store.push({ name, ok: !!cond, detail }) }

// ---- 极简 React 桩（与 page-check 同款）----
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
globalThis.window = { __ModuleLoader__: { load() {} } }
globalThis.document = { createElement: () => ({ setAttribute() {}, appendChild() {}, textContent: '' }), head: { appendChild() {} } }
let cfg = null
globalThis.window.__ModuleLoader__.load = (c) => { cfg = c }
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
function buttons(node, acc = []) {
  if (!node || typeof node !== 'object') return acc
  if (Array.isArray(node)) { node.forEach((n) => buttons(n, acc)); return acc }
  if (typeof node.type === 'function') { buttons(node.type(node.props), acc); return acc }
  if (node.type === 'button') acc.push(node)
  if (node.children) node.children.forEach((n) => buttons(n, acc))
  return acc
}
function inputs(node, acc = []) {
  if (!node || typeof node !== 'object') return acc
  if (Array.isArray(node)) { node.forEach((n) => inputs(n, acc)); return acc }
  if (typeof node.type === 'function') { inputs(node.type(node.props), acc); return acc }
  if (node.type === 'input') acc.push(node)
  if (node.children) node.children.forEach((n) => inputs(n, acc))
  return acc
}

// ---- 1. 统计条：中文 status 正确计数 ----
check('statusKey 中文→英文键', T.statusKey('已确认') === 'confirmed' && T.statusKey('待确认') === 'pending')
check('statusKey 兼容旧英文值', T.statusKey('confirmed') === 'confirmed' && T.statusKey('pending') === 'pending')
check('statusKey 未知值落 pending', T.statusKey('') === 'pending' && T.statusKey(undefined) === 'pending')
{
  const rows = Array.from({ length: 119 }, (_, i) => ({ repo_id: i + 1, full_name: 'a/r' + i, status: '已确认', tags: i < 3 ? ['x'] : [] }))
  const stat = T.computeStats(rows, {})
  check('真库口径 119 条已确认 → 已确认 119 / 待确认 0', stat.confirmed === 119 && stat.pending === 0, JSON.stringify(stat))
  check('标签/升温计数不回归', stat.tagged === 3 && stat.hot === 0, JSON.stringify(stat))
  const mixed = T.computeStats([
    { repo_id: 1, status: '已确认' }, { repo_id: 2, status: '待确认' }, { repo_id: 3, status: 'confirmed' }, { repo_id: 4 },
  ], { 2: { hot: true }, 3: { hot: true } })
  check('中英文混排与缺省值都正确', mixed.confirmed === 2 && mixed.pending === 2 && mixed.hot === 2, JSON.stringify(mixed))
  check('统计逻辑不再直接比英文字面量', !SRC.includes("c.status === 'confirmed'"))
}
{
  // 渲染层：中文 status 的 StarsPage 统计条必须显示正确数字
  const items = [
    { repo_id: 1, full_name: 'a/one', status: '已确认', category: '工具' },
    { repo_id: 2, full_name: 'a/two', status: '已确认', category: '工具' },
    { repo_id: 3, full_name: 'a/three', status: '待确认', category: '工具' },
  ]
  const stars = T.StarsPage({ vm: { groups: [{ category: '工具', header: '工具 · 3', items }], total: 3 } })
  const statSpans = []
  ;(function walk(n) {
    if (!n || typeof n !== 'object') return
    if (Array.isArray(n)) { n.forEach(walk); return }
    if (typeof n.type === 'function') { walk(n.type(n.props)); return }
    if (n.props && String(n.props.className || '').includes('gs-stats')) statSpans.push(texts(n).join(''))
    if (n.children) n.children.forEach(walk)
  })(stars)
  const bar = statSpans.join(' | ')
  check('StarsPage 统计条显示 已确认 2 / 待确认 1', /已确认\s*2/.test(bar) && /待确认\s*1/.test(bar), bar)
}

// ---- 2. 评定 SegRow 高亮 ----
{
  const segOf = (node) => buttons(node).filter((b) => b.props && String(b.props.className || '').includes('gs-seg-btn'))
  const c1 = T.Card({ c: { repo_id: 1, full_name: 'a/b', status: '已确认' } })
  const b1 = segOf(c1)
  const conf1 = b1.find((b) => texts(b).join('') === '已确认')
  const pend1 = b1.find((b) => texts(b).join('') === '待确认')
  check('中文 status=已确认 → 「已确认」按钮为选中态', !!conf1 && conf1.props['aria-pressed'] === 'true' && String(conf1.props.className).includes('gs-seg-on'),
    JSON.stringify(conf1 && conf1.props))
  check('中文 status=已确认 → 「待确认」按钮未选中', !!pend1 && pend1.props['aria-pressed'] === 'false' && !String(pend1.props.className).includes('gs-seg-on'))
  const c2 = T.Card({ c: { repo_id: 2, full_name: 'a/c', status: '待确认' } })
  const conf2 = segOf(c2).find((b) => texts(b).join('') === '已确认')
  const pend2 = segOf(c2).find((b) => texts(b).join('') === '待确认')
  check('中文 status=待确认 → 「待确认」高亮、「已确认」不高亮', pend2.props['aria-pressed'] === 'true' && conf2.props['aria-pressed'] === 'false')
  const c3 = T.Card({ c: { repo_id: 3, full_name: 'a/d', review_status: 'confirmed' } })
  const conf3 = segOf(c3).find((b) => texts(b).join('') === '已确认')
  check('旧英文 review_status=confirmed 仍高亮（兼容）', conf3 && conf3.props['aria-pressed'] === 'true')
}

// ---- 3. 设置页：text 项文本框、提示不含 undefined、int 项不变 ----
const spec = describeSettings()
{
  const textSpec = spec.find((s) => s.key === 'githubOauthClientId')
  check('describeSettings() 含 OAuth Client ID 文本项', !!textSpec && textSpec.type === 'text' && textSpec.maxLen === 80)
  const calls = []
  const node = T.renderSettingField(textSpec, '', (k, v) => calls.push([k, v]))
  const ins = inputs(node)
  const hint = texts(node).join('|')
  check('text 项渲染为 <input type="text">', ins.length === 1 && ins[0].props.type === 'text', JSON.stringify(ins.map((i) => i.props.type)))
  check('text 项提示不含 undefined', !hint.includes('undefined'), hint)
  check('text 项 onChange 回传字符串', (() => { ins[0].props.onChange({ target: { value: 'Iv1.abc' } }); return JSON.stringify(calls) === JSON.stringify([['githubOauthClientId', 'Iv1.abc']]) })(), JSON.stringify(calls))

  const intSpec = spec.find((s) => s.key === 'starThreshold')
  const node2 = T.renderSettingField(intSpec, 5, () => {})
  const ins2 = inputs(node2)
  const hint2 = texts(node2).join('|')
  check('int 项仍是 number 输入 + 原提示', ins2.length === 1 && ins2[0].props.type === 'number' && ins2[0].props.min === 1 && ins2[0].props.max === 50 && hint2.includes('颗 · 默认 5 · 范围 1–50'), hint2)

  const cfg = T.ConfigPage({ vm: { settings: {}, settingsSpec: spec, health: {}, settingsPolicy: [] } })
  const allIns = inputs(cfg)
  const oauthIns = allIns.filter((i) => i.props['aria-label'] === 'OAuth App Client ID')
  const numIns = allIns.filter((i) => i.props.type === 'number')
  check('ConfigPage 用 describeSettings() 渲染出 OAuth 文本框', oauthIns.length >= 1 && oauthIns[0].props.type === 'text', JSON.stringify(allIns.map((i) => [i.props['aria-label'], i.props.type])))
  check('ConfigPage 里没有 undefined 提示', !texts(cfg).join('|').includes('undefined'), texts(cfg).join('|').slice(0, 300))
  check('ConfigPage 数值输入仍是 number', numIns.length >= 1 && numIns.every((i) => i.props.type === 'number'))
}

const failed = store.filter((x) => !x.ok)
for (const x of store) console.log((x.ok ? '  ok   ' : '  FAIL ') + x.name + (x.ok ? '' : ' → ' + x.detail))
console.log('== D1 DISPLAY ' + (store.length - failed.length) + '/' + store.length + ' ==')
if (failed.length) process.exit(1)
