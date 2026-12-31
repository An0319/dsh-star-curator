/**
 * 开发借鉴提醒 · 开关与界面（方案/20 §八 8.2 第 5 步 · d8-41）
 *
 * 开关只放插件面板「数据与健康 → 可调项」一行（默认开）——client.js 零改动、不新增路由：
 *   1) 契约里有 stars.devBorrow；client.js / index.mjs 里没有 devBorrowHint 硬编码（没有第二处开关）
 *   2) 通用 bool 渲染：标签、开/关文案、默认开提示、切换回调给 0/1
 *   3) GET /list：settings.devBorrowHint 默认 1；settingsSpec 含 devBorrowHint（bool, def 1）
 *   4) POST /settings：0/1 可写、落 panel_settings、非法值整批拒；写后开关立刻生效（钩子缓存失效）
 *   5) apply() 在宿主 ctx.on 可用时挂上 agent/pre-step，返回的 dispose 摘钩子
 */
import { EventEmitter } from 'node:events'
import { readFileSync, existsSync, unlinkSync, readdirSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { apply } from '../lib/index.mjs'
import { schemaPath } from './paths.mjs'
import { SETTINGS_SPEC, SETTING_KEYS } from '../lib/settings.mjs'
import { HOOK_SOURCE } from '../lib/remind.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const holdout = process.argv.includes('--holdout')
const dbPath = join(HERE, holdout ? '_borrow_ui_ho.db' : '_borrow_ui.db')
for (const p of [dbPath, dbPath + '-wal', dbPath + '-shm']) if (existsSync(p)) unlinkSync(p)

let pass = 0, fail = 0
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m) } }

const CLIENT = readFileSync(join(ROOT, 'client.js'), 'utf8')
const INDEX = readFileSync(join(ROOT, 'lib', 'index.mjs'), 'utf8')
const Q_SEC = '我想开发一个自动检查安全漏洞的开源项目，扫描代码仓库里的漏洞，给出修复建议'
const NOTE_SEC = '是什么：自动扫描代码仓库里的安全漏洞并给出修复建议的开源工具。\n遇到什么问题用：上线前自动查漏洞。\nLICENSE：MIT\n当前局限：只覆盖常见漏洞模式。'

// ── 1. 契约 + 开关只此一处 ──
{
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
    useEffect() {}, useId() { return 'uid' }, Component: class { constructor(p) { this.props = p || {} } setState() {} },
  }
  let cfg = null
  globalThis.window = { __ModuleLoader__: { load(c) { cfg = c } } }
  globalThis.document = { createElement: () => ({ setAttribute() {}, appendChild() {}, textContent: '' }), head: { appendChild() {} } }
  await import(pathToFileURL(join(ROOT, 'client.js')).href)
  const T = cfg.factory((n) => { if (n === 'react') return ReactStub; throw new Error('unexpected ' + n) }).__test

  const entry = (T.FEATURE_CONTRACT || []).find((f) => f.id === 'stars.devBorrow')
  ok(!!entry && entry.front === 'ConfigPage' && entry.back === '/dsh-star-curator/settings', '契约登记 stars.devBorrow（ConfigPage + /settings）')
  ok((T.FEATURE_CONTRACT || []).length === 24, '契约 24 条（22→23→24，2026-12-31 增 stars.focus）')
  ok(!/['"]devBorrowHint['"]/.test(CLIENT), 'client.js 没有硬编码 devBorrowHint 字面量（通用 settingsSpec 渲染，零改动）')
  ok(!/['"]devBorrowHint['"]/.test(INDEX), 'index.mjs 没有硬编码 devBorrowHint 字面量（开关只一处定义）')
  const libs = readdirSync(join(ROOT, 'lib')).filter((f) => f.endsWith('.mjs') && f !== 'settings.mjs' && f !== 'remind.mjs')
  ok(libs.every((f) => !/['"]devBorrowHint['"]/.test(readFileSync(join(ROOT, 'lib', f), 'utf8'))), '其它 lib 文件都没有第二处 devBorrowHint 字面量')
  ok(SETTING_KEYS.filter((k) => k === 'devBorrowHint').length === 1 && SETTINGS_SPEC.devBorrowHint.label === '开发时提醒：可借鉴的收藏' && SETTINGS_SPEC.devBorrowHint.type === 'bool' && SETTINGS_SPEC.devBorrowHint.def === 1, 'SETTINGS_SPEC.devBorrowHint：默认开、文案正确')

  // ── 2. 通用 bool 行渲染（开/关文案、默认开提示、切换回调）──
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
  const spec = Object.assign({ key: 'devBorrowHint' }, SETTINGS_SPEC.devBorrowHint)
  const seen = []
  const onNode = T.renderSettingField(spec, 1, (k, v) => seen.push([k, v]))
  const offNode = T.renderSettingField(spec, 0, (k, v) => seen.push([k, v]))
  const onTxt = textOf(onNode).join(' ')
  const offTxt = textOf(offNode).join(' ')
  ok(onTxt.includes('开发时提醒：可借鉴的收藏') && onTxt.includes('开') && onTxt.includes('默认开'), '开态行：标签 + 「开」+「默认开」')
  ok(offTxt.includes('关') && offTxt.includes('默认开'), '关态行：「关」+ 仍标「默认开」（默认值不变）')
  const inputsOn = findAll(onNode, (n) => n.type === 'input')
  const inputsOff = findAll(offNode, (n) => n.type === 'input')
  ok(inputsOn.length === 1 && inputsOn[0].props.role === 'switch' && inputsOn[0].props.checked === true, '开态：一个 switch 复选框且 checked')
  ok(inputsOff.length === 1 && inputsOff[0].props.checked === false, '关态：switch 复选框未勾选')
  inputsOn[0].props.onChange({ target: { checked: false } })
  inputsOff[0].props.onChange({ target: { checked: true } })
  ok(seen.length === 2 && seen[0][0] === 'devBorrowHint' && seen[0][1] === 0 && seen[1][1] === 1, '切换回调把 0/1 交给通用保存通道')
}

// ── 3/4/5. 路由 + 集成：apply() 挂钩子、POST /settings 立即生效 ──
{
  {
    const db = new DatabaseSync(dbPath)
    db.exec(readFileSync(schemaPath(), 'utf8'))
    const insFact = db.prepare('INSERT INTO repo_facts(repo_id,full_name,category,value_level,source,revision_hash,description,user_note,archived) VALUES(?,?,?,?,?,?,?,?,?)')
    const insTag = db.prepare('INSERT INTO repo_tags(repo_id,tag,source) VALUES(?,?,?)')
    for (let i = 0; i < 80; i++) {
      insFact.run(1000 + i, 'fill/repo-' + i, '工具', 'mid', 'gh', 'h' + i, '无关的小工具 ' + i, '是什么：跟开发无关的示例仓库 ' + i, 0)
      if (i % 2) insTag.run(1000 + i, '中医', 'user')
    }
    insFact.run(900, 'acme/vuln-scanner', '工具', 'high', 'gh', 'hv', '自动检查代码仓库安全漏洞并给出修复建议的扫描器', NOTE_SEC, 0)
    insTag.run(900, '安全攻防', 'user')
    db.close()
  }

  function mkReq(method, body) { const r = new EventEmitter(); r.method = method; setImmediate(() => { if (body !== undefined) r.emit('data', Buffer.from(JSON.stringify(body))); r.emit('end') }); return r }
  function mkRes() { return { status: 0, body: '', writeHead(s) { this.status = s; return this }, end(s) { this.body = s == null ? '' : String(s) } } }
  const routes = new Map()
  const server = { register({ path, handler }) { routes.set(path, handler); return () => {} } }
  const hooks = []
  let offCalls = 0
  const fakeCtx = {
    get: (n) => (n === 'webServer' ? server : null),
    on(ev, fn) { hooks.push({ ev, fn }); return () => { offCalls++ } },
  }
  const disp = apply(fakeCtx, { dbPath })
  const hook = hooks.find((h) => h.ev === 'agent/pre-step')
  ok(!!hook, 'apply() 在 ctx.on 可用时挂上 agent/pre-step')

  const post = async (path, body) => { const h = routes.get(path); const res = mkRes(); await h(mkReq('POST', body), res); let json = null; try { json = JSON.parse(res.body) } catch (_) {} return { status: res.status, json } }
  const list = async () => { const h = routes.get('/dsh-star-curator/list'); const res = mkRes(); await h(mkReq('GET'), res); return JSON.parse(res.body) }

  const a = await list()
  ok(a.settings && a.settings.devBorrowHint === 1, '/list：settings.devBorrowHint 默认 1（开）')
  ok(Array.isArray(a.settingsSpec) && a.settingsSpec.length === 6 && a.settingsSpec.some((s) => s.key === 'devBorrowHint' && s.type === 'bool' && s.def === 1 && s.label === '开发时提醒：可借鉴的收藏'), '/list：settingsSpec 6 项且含 devBorrowHint（bool, def 1）')
  ok(!a.settingsSpec.some((s) => ['undoWindowHours', 'auditKeep', 'backupKeep'].includes(s.key)), '固定策略仍不在可调项里')

  // 调钩子：开态 → 注入
  const mkDecision = (text) => ({ kind: 'enter', messages: [{ id: 'm', role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', form: 'chat' } }] })
  const mkPayload = (sid, turn) => ({ step: 1, turn, agent: { session: { header: { id: sid, cwd: 'C:/__no_such_dir__' } } }, signal: new AbortController().signal })
  const d1 = mkDecision(Q_SEC)
  const o1 = await hook.fn(mkPayload('u1', 1), async () => d1)
  ok(o1 !== d1 && o1.messages.length === 2 && o1.messages[1].source.kind === HOOK_SOURCE, '钩子（开态）→ 追加借鉴别消息')

  // 关：POST /settings → 立刻生效（缓存失效）
  const r0 = await post('/dsh-star-curator/settings', { settings: { devBorrowHint: 0 } })
  ok(r0.status === 200 && r0.json && r0.json.ok === true && r0.json.settings.devBorrowHint === 0, 'POST /settings 写 devBorrowHint=0 成功')
  ok((r0.json.changed || []).includes('devBorrowHint'), 'changed 里报出 devBorrowHint')
  ok((await list()).settings.devBorrowHint === 0, '/list 反映关态')
  {
    const db = new DatabaseSync(dbPath)
    const row = db.prepare("SELECT value FROM panel_settings WHERE key='devBorrowHint'").get()
    db.close()
    ok(!!row && String(row.value) === '0', 'panel_settings 落了 devBorrowHint=0')
  }
  const d2 = mkDecision(Q_SEC)
  const o2 = await hook.fn(mkPayload('u2', 1), async () => d2)
  ok(o2 === d2, 'POST /settings 后钩子立刻按关态走（缓存失效，不注入）')

  // 非法值整批拒，开关保持关
  const bad = await post('/dsh-star-curator/settings', { settings: { devBorrowHint: 'maybe' } })
  ok(bad.status === 400 && bad.json && /只能是开\/关/.test(bad.json.error || ''), '非法值（maybe）整批拒绝')
  ok((await list()).settings.devBorrowHint === 0, '非法值被拒后开关仍为关（不写半截）')

  // 再打开 → 立刻恢复
  const r1 = await post('/dsh-star-curator/settings', { settings: { devBorrowHint: 1 } })
  ok(r1.status === 200 && r1.json.settings.devBorrowHint === 1, 'POST /settings 写回 1 成功')
  const d3 = mkDecision(Q_SEC)
  const o3 = await hook.fn(mkPayload('u3', 1), async () => d3)
  ok(o3 !== d3 && o3.messages.length === 2, '重新打开后立刻恢复注入')

  // dispose 摘钩子
  disp()
  ok(offCalls >= 1, 'apply() 返回的 dispose 调用宿主摘钩子函数')
}

console.log('PASS d8-41-borrow-ui-check ' + pass + '/' + (pass + fail))
if (fail) process.exitCode = 1
