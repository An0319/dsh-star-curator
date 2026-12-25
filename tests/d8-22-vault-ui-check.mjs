/**
 * D8-22-10/11/12 · 「数据与健康」交互验收（不联网；最小状态化 React 渲染器）
 *
 * 验证的是用户看得见、点得到的行为：
 *   · 保险箱口令框有「显示密码 / 隐藏密码」眼睛开关，切换不改输入值；
 *   · 已启用但上锁时提示「不是退出登录」并引导先解锁（旧保险箱没记口令则说明解锁一次后记住）；
 *   · 「停用上锁」二次确认，调用后端并展示结果；
 *   · 设备授权只拿到 public_repo 时，完成提示里必须给出重新授权指引。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = readFileSync(join(HERE, '..', 'client.js'), 'utf8')

// ---------- 最小状态化 React 运行时 ----------
let cfg = null
const fakeDocument = {
  createElement: () => ({ setAttribute() {}, appendChild() {}, removeChild() {}, style: {}, textContent: '' }),
  head: { appendChild() {} },
  body: { appendChild() {}, removeChild() {} },
}
globalThis.document = fakeDocument
globalThis.window = {
  __ModuleLoader__: { load(c) { cfg = c } },
  open: () => ({ closed: false, location: { href: '' }, close() {} }),
}

function createRuntime() {
  const hooked = new Map()
  let currentInst = null
  let hookIndex = 0
  let pendingEffects = []
  let rootEl = null
  let latest = null
  let scheduled = false
  let uid = 0

  function flatten(kids, out = []) {
    for (const k of kids) {
      if (Array.isArray(k)) flatten(k, out)
      else if (k !== null && k !== undefined && k !== false && k !== true) out.push(k)
    }
    return out
  }

  function schedule() {
    if (scheduled) return
    scheduled = true
    queueMicrotask(() => { scheduled = false; renderTree() })
  }

  const React = {
    Fragment: 'Fragment',
    createElement(type, props, ...kids) {
      const p = props ? { ...props } : {}
      const children = flatten(kids.length ? kids : (p.children === undefined ? [] : [p.children]))
      if (kids.length && p.children === undefined) p.children = children.length === 1 ? children[0] : children
      return { type, props: p, children }
    },
    useState(init) {
      const inst = currentInst
      const i = hookIndex++
      if (!(i in inst.hooks)) inst.hooks[i] = typeof init === 'function' ? init() : init
      const set = (v) => {
        const next = typeof v === 'function' ? v(inst.hooks[i]) : v
        if (!Object.is(next, inst.hooks[i])) { inst.hooks[i] = next; schedule() }
      }
      return [inst.hooks[i], set]
    },
    useRef(init) {
      const inst = currentInst
      const i = hookIndex++
      if (!(i in inst.hooks)) inst.hooks[i] = { current: init }
      return inst.hooks[i]
    },
    useEffect(fn, deps) {
      const inst = currentInst
      const i = hookIndex++
      const cell = inst.hooks[i] || (inst.hooks[i] = { init: false, deps: null, cleanup: null })
      const changed = !cell.init || !deps || !cell.deps || deps.length !== cell.deps.length || deps.some((d, j) => !Object.is(d, cell.deps[j]))
      if (changed) {
        cell.init = true
        cell.deps = deps
        pendingEffects.push({ cell, fn })
      }
    },
    useId() { return 'uid-' + (++uid) },
    Component: class { constructor(props) { this.props = props || {} } setState() {} },
  }

  function renderNode(node, path) {
    if (node === null || node === undefined || node === false || node === true) return null
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map((n, i) => renderNode(n, path + '/' + ((n && n.props && n.props.key != null) ? 'k' + n.props.key : i)))
    if (typeof node !== 'object' || !node.type) return null
    if (typeof node.type === 'function') {
      let inst = hooked.get(path)
      if (!inst) { inst = { hooks: [], effects: [] }; hooked.set(path, inst) }
      const prev = currentInst
      const prevIdx = hookIndex
      currentInst = inst
      hookIndex = 0
      let out
      try { out = node.type(node.props) } finally { currentInst = prev; hookIndex = prevIdx }
      return renderNode(out, path + '/r')
    }
    const kids = (node.children || []).map((c, i) => renderNode(c, path + '/c' + i)).filter((x) => x !== null)
    return { type: node.type, props: node.props || {}, children: kids }
  }

  function renderTree() {
    if (!rootEl) return
    pendingEffects = []
    latest = renderNode(rootEl, 'root')
    const effects = pendingEffects
    pendingEffects = []
    for (const e of effects) {
      try {
        if (typeof e.cell.cleanup === 'function') e.cell.cleanup()
        const c = e.fn()
        e.cell.cleanup = typeof c === 'function' ? c : null
      } catch (_) { e.cell.cleanup = null }
    }
  }

  function mount(component, props) {
    hooked.clear()
    rootEl = { type: component, props: props || {}, children: [] }
    latest = null
    scheduled = false
    renderTree()
  }
  async function flush() {
    for (let i = 0; i < 5; i++) {
      await Promise.resolve()
      await new Promise((r) => setTimeout(r, 0))
      renderTree()
    }
  }
  function walk(node, visit) {
    if (node === null || node === undefined || node === false || node === true) return
    if (typeof node === 'string' || typeof node === 'number') { visit(String(node)); return }
    if (typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach((n) => walk(n, visit)); return }
    visit(node)
    if (node.children) node.children.forEach((n) => walk(n, visit))
  }
  function text(node) {
    const acc = []
    walk(node, (n) => { if (typeof n === 'string') acc.push(n) })
    return acc.join('')
  }
  function buttons() { const a = []; walk(latest, (n) => { if (n.type === 'button') a.push(n) }); return a }
  function inputs() { const a = []; walk(latest, (n) => { if (n.type === 'input') a.push(n) }); return a }
  function findButton(label) { return buttons().find((b) => text(b).includes(label)) }
  function vaultInput() { return inputs().find((i) => String(i.props.placeholder || '').includes('至少 8 位')) }
  return { React, mount, flush, buttons, inputs, text: () => text(latest), findButton, vaultInput }
}

const RT = createRuntime()
await import(pathToFileURL(join(HERE, '..', 'client.js')).href)
const mod = cfg.factory((n) => { if (n === 'react') return RT.React; throw new Error('unexpected require ' + n) })
const T = mod.__test

const AUTH_OFF = {
  configured: false, masked: '', from: '', source: '', checklist: [],
  vault: { enabled: false, unlocked: false, remembered: false },
  device: { clientIdConfigured: true, defaultScope: 'repo', scopeChoices: [] },
}
function props(extra) {
  return {
    vm: { settings: {}, settingsSpec: [], health: {} },
    onAuthLoad: async () => AUTH_OFF,
    ...extra,
  }
}

// ---------- 1. 眼睛开关 ----------
RT.mount(T.ConfigPage, props({}))
await RT.flush()
let vi = RT.vaultInput()
assert.ok(vi, '保险箱口令输入框应存在')
assert.equal(vi.props.type, 'password', '默认必须是密文输入')
let eye = RT.findButton('显示密码')
assert.ok(eye, '口令框旁应有「显示密码」按钮')
vi.props.onChange({ target: { value: 's3cret-pass' } })
await RT.flush()
await eye.props.onClick()
await RT.flush()
vi = RT.vaultInput()
assert.equal(vi.props.type, 'text', '点眼睛后应显示明文')
assert.equal(vi.props.value, 's3cret-pass', '切换可见性不能清掉已输入的口令')
assert.ok(RT.findButton('隐藏密码'), '按钮应变成「隐藏密码」')
await RT.findButton('隐藏密码').props.onClick()
await RT.flush()
assert.equal(RT.vaultInput().props.type, 'password', '再点一次应回到密文')

// ---------- 2. 已启用但上锁 ≠ 未登录 ----------
const LOCKED = {
  configured: false, masked: '', from: '', source: '', checklist: [],
  vault: { enabled: true, unlocked: false, remembered: false },
  device: { clientIdConfigured: true, defaultScope: 'repo', scopeChoices: [] },
}
RT.mount(T.ConfigPage, props({ onAuthLoad: async () => LOCKED }))
await RT.flush()
const lockedText = RT.text().replace(/\s+/g, '')
assert.ok(lockedText.includes('口令上锁已启用'), '上锁态要说明已启用口令上锁')
assert.ok(lockedText.includes('当前已上锁'), '上锁态要明确当前已上锁')
assert.ok(lockedText.includes('不是退出登录'), '上锁态要明确不是退出登录，避免被引去重新授权')
assert.ok(!lockedText.includes('未登录：私有仓看不到'), '上锁态绝不能显示成「未登录」')
assert.ok(lockedText.includes('本机还没记住口令') && lockedText.includes('解锁一次'), '旧保险箱没记住口令时要说清输入一次后自动记住')
const loginBtn = RT.findButton('用 GitHub 登录')
assert.equal(loginBtn, undefined, '上锁态不应提供「用 GitHub 登录」按钮')
const unlockCta = RT.findButton('已上锁')
assert.ok(unlockCta, '上锁态的主按钮应引导先输入口令解锁')
assert.equal(unlockCta.props.disabled, true, '口令没输入前解锁主按钮应禁用')

// ---------- 3. 停用上锁（二次确认 + 结果提示） ----------
let current = {
  configured: true, masked: '{{secret:D8_GH_TOKEN}}', from: 'vault', source: 'vault', checklist: [],
  vault: { enabled: true, unlocked: true, remembered: true },
  device: { clientIdConfigured: true, defaultScope: 'repo', scopeChoices: [] },
}
let disableCalls = 0
RT.mount(T.ConfigPage, props({
  onAuthLoad: async () => current,
  onVaultDisable: async () => {
    disableCalls++
    current = {
      ...AUTH_OFF,
      configured: true, masked: '{{secret:D8_GH_TOKEN}}', from: 'store', source: 'store',
    }
    return { ok: true, disabled: true, moved: 2, remembered: false, backup: 'secret.vault.disabled-20261225', note: '已停用上锁：2 个凭据已退回宿主凭据存储（明文），并已忘掉记住的口令' }
  },
}))
await RT.flush()
let off = RT.findButton('停用上锁')
assert.ok(off, '已启用且解锁时应出现「停用上锁」按钮')
await off.props.onClick()
await RT.flush()
assert.equal(disableCalls, 0, '第一次点击只进入确认，不能立刻停用')
let confirm = RT.findButton('确认停用')
assert.ok(confirm, '第一次点击后应变成二次确认按钮')
await confirm.props.onClick()
await RT.flush()
await new Promise((r) => setTimeout(r, 0))
await RT.flush()
assert.equal(disableCalls, 1, '第二次点击才真正调用停用接口')
const t3 = RT.text()
assert.ok(t3.includes('已停用上锁'), '应显示停用结果：' + t3.slice(-200))
assert.ok(t3.includes('明文'), '应说明令牌已退回明文存储')
assert.ok(t3.includes('忘掉记住的口令'), '应说明已忘掉记住的口令')
assert.ok(RT.vaultInput(), '停用后回到可重新启用的口令输入态')

// ---------- 4. 立即上锁但忘口令失败：必须把失败摊开，不能只报「已锁定」 ----------
current = {
  configured: true, masked: '{{secret:D8_GH_TOKEN}}', from: 'vault', source: 'vault', checklist: [],
  vault: { enabled: true, unlocked: true, remembered: true },
  device: { clientIdConfigured: true, defaultScope: 'repo', scopeChoices: [] },
}
RT.mount(T.ConfigPage, props({
  onAuthLoad: async () => current,
  onVaultLock: async () => ({ ok: false, locked: true, remembered: true, error: '已上锁，但记住的口令没清掉：unset refused' }),
}))
await RT.flush()
const lockBtn = RT.findButton('立即上锁')
assert.ok(lockBtn, '已启用且解锁时应出现「立即上锁」按钮')
await lockBtn.props.onClick()
await RT.flush()
await new Promise((r) => setTimeout(r, 0))
await RT.flush()
const tLock = RT.text()
assert.ok(tLock.includes('记住的口令没清掉') && tLock.includes('unset refused'), '上锁后忘口令失败必须显示具体失败原因：' + tLock.slice(-260))

// ---------- 5. 设备授权完成时只拿到 public_repo → 提示重新授权 ----------
const origSetInterval = globalThis.setInterval
const origClearInterval = globalThis.clearInterval
let tick = null
globalThis.setInterval = (fn) => { tick = fn; return 12345 }
globalThis.clearInterval = () => { tick = null }
try {
  RT.mount(T.ConfigPage, props({
    onAuthDeviceStart: async (scope) => ({ flow_id: 'flow-1', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', interval: 1, scope }),
    onAuthDevicePoll: async () => ({
      state: 'done', masked: '{{secret:D8_GH_TOKEN}}', scope: 'public_repo', requestedScope: 'repo', needsRepoScope: true,
      scopeWarning: '授权只拿到 public_repo：私有仓收藏仍不可见。请重新授权并授予 repo 权限。',
    }),
  }))
  await RT.flush()
  let start = RT.findButton('用 GitHub 登录')
  assert.ok(start, '未登录时应有「用 GitHub 登录」按钮')
  start.props.onClick()
  await RT.flush()
  assert.equal(typeof tick, 'function', '授权等待态应启动轮询定时器')
  await tick()
  await RT.flush()
  const t4 = RT.text()
  assert.ok(t4.includes('public_repo') && t4.includes('私有仓收藏仍不可见'), '授权只拿到公开范围时应在完成提示里明说并提示重新授权：' + t4.slice(0, 300))
  assert.ok(t4.includes('重新授权') && t4.includes('repo'), '必须提示重新授权并授予 repo 权限')
} finally {
  globalThis.setInterval = origSetInterval
  globalThis.clearInterval = origClearInterval
}

// 静态护栏：别又把「显示令牌」的开关引入界面；设备流仍固定请求 repo
assert.equal(/revealToken|showToken|显示令牌/.test(SRC), false, '不应出现显示完整令牌的开关')
assert.ok(SRC.includes("onAuthDeviceStart('repo')"), '登录按钮必须请求 repo scope')
console.log('VAULT UI OK 5/5')
