/**
 * D8-13 红队：左侧主导航「两槽接线」契约断言。
 * 用假 window.__ModuleLoader__ / 假 React / 假 ctx 载入 client.js，跑 plugin.apply 捕获
 * 注入的槽位与注册项，断言：main 与 sidebar.panellist 共享同一 id、panellist order=58、
 * footer.action 已撤、settings.section 保留降级。
 *   node tests/slots-check.mjs            # DEV
 *   node tests/slots-check.mjs --holdout  # HOLDOUT
 */
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const EXPECTED_ID = 'dsh-star-curator.workbench'
const EXPECTED_ORDER = 58

const dev = []
const ho = []
function check(store, name, cond, detail = '') { store.push({ name, ok: !!cond, detail }) }

// ---- 极简 React / DOM 桩（只够 apply 跑注册，不渲染）----
const React = {
  Fragment: 'Fragment',
  createElement(type, props, ...kids) { return { type, props: props || {}, children: kids } },
  useState(init) { return [typeof init === 'function' ? init() : init, () => {}] },
  useRef(v) { return { current: v } },
  useEffect() {},
  Component: class { constructor(props) { this.props = props || {} } setState() {} },
}
const fakeDocument = { createElement: () => ({ setAttribute() {}, appendChild() {}, textContent: '', parentNode: null }), head: { appendChild() {} } }
let cfg = null
globalThis.window = { __ModuleLoader__: { load(c) { cfg = c } }, addEventListener() {}, removeEventListener() {} }
globalThis.document = fakeDocument

await import(pathToFileURL(join(HERE, '..', 'client.js')).href)
const mod = cfg.factory((n) => { if (n === 'react') return React; throw new Error('unexpected require ' + n) })

// ---- 假 ctx：记录 inject 的槽位名与 register 的 (config, comp) ----
function makeCtx() {
  const injected = []
  const regs = []
  const effects = []
  const ctx = {
    effect(fn) { effects.push(fn); const c = fn(); if (typeof c === 'function') effects.push(c); return c },
    slots: {
      inject(name, fn) { injected.push(name); return fn() },
      register(config, comp) { regs.push({ config, comp }); return { dispose() {} } },
    },
  }
  return { ctx, injected, regs }
}
const byName = (regs, n) => regs.filter((r) => r.config && r.config.name === n)
const labelOf = (config) => (typeof config.label === 'function' ? config.label() : config.label)

async function devTest() {
  const { ctx, regs } = makeCtx()
  const r = mod.plugin.apply(ctx)
  if (r && typeof r.then === 'function') await r

  const mains = byName(regs, 'main')
  const pannels = byName(regs, 'sidebar.panellist')
  const settings = byName(regs, 'settings.section')
  const footers = byName(regs, 'sidebar.footer.action')

  check(dev, 'main 已注册 1 个', mains.length === 1, 'mains=' + mains.length)
  check(dev, 'sidebar.panellist 已注册 1 个', pannels.length === 1, 'pannels=' + pannels.length)
  const main = mains[0] ? mains[0].config : null
  const pan = pannels[0] ? pannels[0].config : null

  check(dev, 'main.key 存在', !!(main && main.key), JSON.stringify(main))
  check(dev, 'main.key === panellist.id', !!(main && pan && main.key === pan.id), (main && main.key) + ' vs ' + (pan && pan.id))
  check(dev, 'panellist.id 符合约定值', !!(pan && pan.id === EXPECTED_ID), pan && pan.id)
  check(dev, 'main.key 符合约定值', !!(main && main.key === EXPECTED_ID), main && main.key)
  check(dev, 'panellist.order=58', !!(pan && pan.order === EXPECTED_ORDER), pan && pan.order)
  check(dev, 'panellist.label=星策', !!(pan && labelOf(pan) === '星策'), pan && labelOf(pan))
  check(dev, 'main 自带 workbench 标记(inject)', (() => {
    // inject 字段若存在，应含 workbench:true；允许宿主注入函数返回同样标记
    if (!main) return false
    try { const inj = typeof main.inject === 'function' ? main.inject() : null; return inj && inj.workbench === true } catch (e) { return false }
  })(), JSON.stringify(main && main.inject))

  check(dev, 'footer.action 已撤（不再注册）', footers.length === 0, 'footers=' + footers.length)
  check(dev, 'settings.section 保留降级', settings.length === 1, 'settings=' + settings.length)
  check(dev, 'main 组件是函数(可渲染)', !!(mains[0] && typeof mains[0].comp === 'function'))
  check(dev, 'panellist 组件是函数', !!(pannels[0] && typeof pannels[0].comp === 'function'))
}

async function hoTest() {
  // 幂等：apply 连跑两次不抛，且两次都稳定产出同样的 main/panellist 契约
  let threw = null
  const snapshots = []
  for (let i = 0; i < 2; i++) {
    const { ctx, regs } = makeCtx()
    try { const r = mod.plugin.apply(ctx); if (r && typeof r.then === 'function') await r } catch (e) { threw = e }
    const m = byName(regs, 'main')[0]
    const p = byName(regs, 'sidebar.panellist')[0]
    snapshots.push({ key: m && m.config.key, id: p && p.config.id, order: p && p.config.order })
  }
  check(ho, 'apply 连跑两次不抛', !threw, String(threw && threw.message))
  check(ho, '两次接线契约一致', JSON.stringify(snapshots[0]) === JSON.stringify(snapshots[1]), JSON.stringify(snapshots))
  check(ho, '契约稳定命中 id/order', snapshots.every((s) => s.key === EXPECTED_ID && s.id === EXPECTED_ID && s.order === EXPECTED_ORDER), JSON.stringify(snapshots))
}

function report(store, title) {
  const ok = store.filter((x) => x.ok).length
  console.log(`== ${title} ${ok}/${store.length} ==`)
  for (const x of store) if (!x.ok) console.log('  FAIL:', x.name, '|', x.detail)
  return ok === store.length
}

if (process.argv.includes('--holdout')) {
  await hoTest()
  process.exit(report(ho, 'HOLDOUT') ? 0 : 1)
}
await devTest()
process.exit(report(dev, 'DEV') ? 0 : 1)
