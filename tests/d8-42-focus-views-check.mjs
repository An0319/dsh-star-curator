/**
 * v14（2026-12-31）推前重点调整验收：
 *   1) 撤「没写用途」视图 → 新增项目（近 7 天星标）/ 未添加标签 / 重点关注（用户自己标的挂起篮子）
 *   2) 重点关注 = repo_facts.focus（schema v14）+ /focus 路由（审计 op=focus，24h 撤销）+ CSV 导出/导入
 *   3) 勾选 → 让 AI 打标签：内容二选一（只添加标签 / 添加标签和备注）+ 可改备注模板（localStorage，不写库）
 *   4) 备注显示保留换行（pre-wrap）
 * 临时库 / 假对象，不联网不碰真库。
 */
import { DatabaseSync } from 'node:sqlite'
import { readFileSync, mkdtempSync, existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const SRC = readFileSync(join(ROOT, 'client.js'), 'utf8')
const IDX = readFileSync(join(ROOT, 'lib', 'index.mjs'), 'utf8')
const CONTRACT = JSON.parse(readFileSync(join(ROOT, 'contract.json'), 'utf8'))
const { schemaSql } = await import(pathToFileURL(join(HERE, 'paths.mjs')).href)
const EDIT = await import(pathToFileURL(join(ROOT, 'lib', 'edit.mjs')).href)
const CI = await import(pathToFileURL(join(ROOT, 'lib', 'csv_import.mjs')).href)
const MODEL = await import(pathToFileURL(join(ROOT, 'lib', 'model.mjs')).href)
const SETTLE = await import(pathToFileURL(join(ROOT, 'lib', 'settle.mjs')).href)

let pass = 0, fail = 0
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m) } }
const eq = (a, b, m) => ok(a === b, m + '（期望 ' + JSON.stringify(b) + ' 实际 ' + JSON.stringify(a) + '）')
const has = (s, sub, m) => ok(String(s == null ? '' : s).includes(sub), m + '：缺 ' + JSON.stringify(sub))
const hasNot = (s, sub, m) => ok(!String(s == null ? '' : s).includes(sub), m + '：不应出现 ' + JSON.stringify(sub))

// ── 极简 React 桩（非状态版 + 状态版可重渲染） ──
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
const memStore = {}
globalThis.window = {
  __ModuleLoader__: { load(c) { globalThis.__cfg = c } },
  localStorage: {
    getItem(k) { return Object.prototype.hasOwnProperty.call(memStore, k) ? memStore[k] : null },
    setItem(k, v) { memStore[k] = String(v) },
    removeItem(k) { delete memStore[k] },
  },
}
globalThis.document = { createElement: () => ({ setAttribute() {}, appendChild() {}, textContent: '' }), head: { appendChild() {} } }
await import(pathToFileURL(join(ROOT, 'client.js')).href)
const T = globalThis.__cfg.factory((n) => { if (n === 'react') return makeReact(false).R; throw new Error('unexpected ' + n) }).__test
const live = makeReact(true)
const T2 = globalThis.__cfg.factory((n) => { if (n === 'react') return live.R; throw new Error('unexpected ' + n) }).__test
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

// ── 临时库 ──
const TMP = mkdtempSync(join(tmpdir(), 'd8-42-'))
let dbSeq = 0
function mkDb() {
  const p = join(TMP, 'f' + (++dbSeq) + '.db')
  const db = new DatabaseSync(p)
  db.exec(schemaSql())
  db.exec("INSERT INTO repo_facts(repo_id,full_name,category,value_level,source,revision_hash,description,user_note,starred) VALUES(1,'a/one','工具','high','gh',NULL,'one',NULL,1),(2,'b/two','学习','mid','gh',NULL,'two','旧备注',1)")
  db.prepare("INSERT INTO repo_reviews(repo_id,review,review_status) VALUES(1,NULL,'confirmed'),(2,NULL,'pending')").run()
  return { db, path: p }
}

// ── A. schema / 迁移 / 备份校验 / 卡片模型 ──
{
  const { db } = mkDb()
  const cols = db.prepare('PRAGMA table_info(repo_facts)').all()
  const fcol = cols.find((c) => c.name === 'focus')
  ok(!!fcol, 'A1 repo_facts 有 focus 列')
  ok(fcol && fcol.notnull === 1 && fcol.dflt_value === '0', 'A2 focus NOT NULL DEFAULT 0（老仓默认不在重点关注）')
  eq(db.prepare('SELECT version FROM schema_version').get().version, 14, 'A3 schema_version = 14')
  eq(db.prepare('SELECT focus FROM repo_facts WHERE repo_id=1').get().focus, 0, 'A4 默认值 0')
  db.close()

  const pyPath = join(HERE, '..', '..', 'D8 星策', 'migrate.py')
  if (existsSync(pyPath)) {
    const py = readFileSync(pyPath, 'utf8')
    has(py, 'REQUIRED_VERSION = 14', 'A5 migrate.py REQUIRED_VERSION=14')
    has(py, 'MIGRATIONS[13] = _m13_to_14', 'A6 migrate.py 登记 MIGRATIONS[13]=_m13_to_14')
    has(py, 'ADD COLUMN focus INTEGER NOT NULL DEFAULT 0', 'A7 迁移语句加 focus 列')
  } else console.log('  SKIP migrate.py（工作区脚本不在本仓）')
  const bkPath = join(HERE, '..', '..', 'D8 星策', 'backup_db.py')
  if (existsSync(bkPath)) {
    has(readFileSync(bkPath, 'utf8'), 'REQUIRED_VERSION = 14', 'A8 backup_db.py REQUIRED_VERSION=14（否则拒恢复 v14 备份）')
  } else console.log('  SKIP backup_db.py（工作区脚本不在本仓）')

  ok(MODEL.ALLOWED_CARD_KEYS.includes('focus') && MODEL.ALLOWED_CARD_KEYS.includes('stargazed_at') && MODEL.ALLOWED_CARD_KEYS.includes('intent'), 'A9 卡片白名单含 focus/stargazed_at/intent')
  const c1 = MODEL.toCard({ repo_id: 1, full_name: 'a/one', focus: 1, intent: 'x', stargazed_at: '2026-12-30T00:00:00Z' }, null)
  eq(c1.focus, 1, 'A10 toCard focus=1 原样')
  eq(MODEL.toCard({ repo_id: 2, full_name: 'b/two', focus: 0 }, null).focus, 0, 'A11 toCard focus=0')
  eq(MODEL.toCard({ repo_id: 2, full_name: 'b/two' }, null).focus, 0, 'A12 toCard 缺 focus → 0')
  eq(MODEL.toCard({ repo_id: 2, full_name: 'b/two', focus: 2 }, null).focus, 0, 'A13 toCard 非法值只认 1')
  eq(c1.stargazed_at, '2026-12-30T00:00:00Z', 'A14 toCard 带 stargazed_at（新增项目视图用）')
}

// ── B. 写：setField focus ──
{
  const { db } = mkDb()
  EDIT.setField(db, { repo_id: 1, field: 'focus', value: 1, actor: 't' })
  eq(db.prepare('SELECT focus FROM repo_facts WHERE repo_id=1').get().focus, 1, 'B1 设为重点关注 → 1')
  const a1 = db.prepare("SELECT op,field,before_json,after_json FROM panel_edit_audit WHERE repo_id=1 ORDER BY id DESC").get()
  ok(a1 && a1.op === 'focus' && a1.field === 'focus' && a1.before_json === '0' && a1.after_json === '1', 'B2 审计 op=focus，before/after 0→1')
  EDIT.setField(db, { repo_id: 1, field: 'focus', value: false, actor: 't' })
  eq(db.prepare('SELECT focus FROM repo_facts WHERE repo_id=1').get().focus, 0, 'B3 false → 0')
  EDIT.setField(db, { repo_id: 1, field: 'focus', value: '1', actor: 't' })
  eq(db.prepare('SELECT focus FROM repo_facts WHERE repo_id=1').get().focus, 1, 'B4 字符串 "1" 也认')
  EDIT.setField(db, { repo_id: 1, field: 'focus', value: 'false', actor: 't' })
  eq(db.prepare('SELECT focus FROM repo_facts WHERE repo_id=1').get().focus, 0, 'B5 字符串 "false" 也认')

  let err = null
  try { EDIT.setField(db, { repo_id: 1, field: 'focus', value: 'maybe', actor: 't' }) } catch (e) { err = e }
  ok(err && err.code === 2, 'B6 不认识的值拒收（code 2）')
  eq(db.prepare('SELECT focus FROM repo_facts WHERE repo_id=1').get().focus, 0, 'B7 拒收时库不变')

  // 撤销
  EDIT.setField(db, { repo_id: 2, field: 'focus', value: 1, actor: 't' })
  EDIT.setField(db, { repo_id: 2, field: 'focus', value: 0, actor: 't' })
  const t = EDIT.lastUndoable(db)
  EDIT.undo(db, { audit_id: t.id })
  eq(db.prepare('SELECT focus FROM repo_facts WHERE repo_id=2').get().focus, 1, 'B8 撤销后回到上一条值（0→1）')
  ok(db.prepare("SELECT COUNT(*) AS n FROM panel_edit_audit WHERE op='undo'").get().n >= 1, 'B9 撤销留审计行')
  db.close()

  // 旧库（缺 focus 列）→ 明确报错码 3
  const p = join(TMP, 'old.db')
  const odb = new DatabaseSync(p)
  odb.exec("CREATE TABLE repo_facts(repo_id INTEGER PRIMARY KEY, full_name TEXT, category TEXT, value_level TEXT, user_note TEXT, intent TEXT, note_updated_at TEXT, updated_at TEXT)")
  odb.exec("INSERT INTO repo_facts(repo_id,full_name) VALUES(1,'a/one')")
  odb.exec("CREATE TABLE repo_reviews(repo_id INTEGER PRIMARY KEY, review TEXT, review_status TEXT, updated_at TEXT)")
  odb.exec("CREATE TABLE panel_edit_audit(id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT DEFAULT (datetime('now')), op TEXT, field TEXT, repo_id INTEGER, before_json TEXT, after_json TEXT, actor TEXT, batch_id TEXT, value TEXT)")
  let e2 = null
  try { EDIT.setField(odb, { repo_id: 1, field: 'focus', value: 1 }) } catch (e) { e2 = e }
  ok(e2 && e2.code === 3 && /缺 focus 列/.test(e2.message) && /migrate\.py up/.test(e2.message), 'B10 旧库缺列 → code 3 + 可执行提示：' + (e2 && e2.message))
  odb.close()
}

// ── C. 宿主接线 ──
{
  has(IDX, "registerPost('/dsh-star-curator/focus'", 'C1 有 /focus 路由')
  has(IDX, "field: 'focus'", 'C2 路由走 setField field=focus（自动审计+撤销）')
  has(IDX, "b.focus != null ? b.focus : b.value", 'C3 路由认 {focus} 也认 {value}')
  has(IDX, "PRAGMA table_info(repo_facts)", 'C4 /list 先看实际列')
  has(IDX, "const hasFocus = colNames.has('focus')", 'C5 旧库缺 focus 列时降级')
  has(IDX, "hasFocus ? {} : { focus: 0 }", 'C6 缺列按 0 补')
  ok(/"intent",\s*"stargazed_at"/.test(IDX.replace(/'/g, '"')) || (IDX.includes('intent,topics,stargazers_count,language,pushed_at,stargazed_at') && IDX.includes("(hasFocus ? ',focus' : '')")), 'C7 /list 查询带 stargazed_at + focus')
  has(CONTRACT.features.map((f) => f.id).join(','), 'stars.focus', 'C8 契约登记 stars.focus')
  const fc = CONTRACT.features.find((f) => f.id === 'stars.focus')
  ok(fc && fc.back === '/dsh-star-curator/focus' && fc.test === 'd8-42-focus-views-check', 'C9 契约 back/test 指向本套件')
  eq(CONTRACT.features.length, 24, 'C10 契约 24 条')
}

// ── D. CSV 导出列 / 导入 focus ──
{
  ok(CI.IMPORT_FIELDS.includes('focus'), 'D1 IMPORT_FIELDS 含 focus')
  eq(CI.FIELD_LABEL.focus, '重点关注', 'D2 导入字段名「重点关注」')
  const csv1 = T.toCsv([{ repo_id: 7, full_name: 'a/one', category: '工具', value_level: 'high', status: 'confirmed', tags: ['x'], focus: 1, stars: 5, language: 'JS', pushed_at: '', description: '', user_note: '' }])
  const cl = csv1.split('\n')
  const hi = cl[0].split(',').indexOf('focus')
  ok(hi > 0 && hi === cl[0].split(',').indexOf('tags') + 1, 'D3 toCsv 表头含 focus 列（紧随 tags）')
  eq(cl[1].split(',')[hi], '"1"', 'D4 toCsv 关注的行写 1')
  const csv0 = T.toCsv([{ repo_id: 8, full_name: 'b/two', tags: [], focus: 0 }])
  eq(csv0.split('\n')[1].split(',')[hi], '"0"', 'D4b toCsv 未关注的行写 0（缺 focus 也写 0）')
  ok(/function toCsv[\s\S]{0,1400}Number\(c\.focus\) === 1 \? 1 : 0/.test(SRC), 'D4c toCsv 行写 focus 1/0')

  const { db } = mkDb()
  // 是 → 补空；否 → 不动；不认识 → 非法行；__CLEAR__ → 1→0
  const plan = CI.planImport(db, 'repo_id,focus\n1,是\n2,否\n')
  eq(plan.fills.length, 1, 'D5 focus=是 且库里是 0 → 补空 1 项')
  ok(plan.fills[0].field === 'focus' && plan.fills[0].incoming === 1, 'D6 补空值 1')
  eq(plan.summary.unchanged_rows, 1, 'D7 focus=否 且库里是 0 → 不变')
  const bad = CI.planImport(db, 'repo_id,focus\n1,随便\n')
  eq(bad.summary.invalid, 1, 'D8 不认识的 focus → 非法行')
  has(bad.invalid[0].reason, '重点关注不认识', 'D9 报错说清字段与可选值')
  has(bad.invalid[0].reason, '是 / 否', 'D10 报错给可选值')

  const res = CI.applyImport(db, { csv: 'repo_id,focus\n1,是\n', decisions: {}, actor: 't', backup: () => ({ ok: true }) })
  ok(res.ok === true && res.changed_rows === 1, 'D11 导入写入 focus')
  eq(db.prepare('SELECT focus FROM repo_facts WHERE repo_id=1').get().focus, 1, 'D12 库里 focus=1')
  ok(db.prepare("SELECT 1 AS x FROM panel_edit_audit WHERE op='import' AND repo_id=1 AND field='focus'").get(), 'D13 审计 op=import field=focus')

  // 再导 focus=0 → 冲突（库里已是 1），要选覆盖；__CLEAR__ 也当 0
  const p2 = CI.planImport(db, 'repo_id,focus\n1,__CLEAR__\n')
  eq(p2.conflicts.length, 1, 'D14 __CLEAR__ 对已关注仓 → 冲突 1 项')
  ok(p2.conflicts[0].key === '1:focus' && p2.conflicts[0].current === 1 && p2.conflicts[0].incoming === 0, 'D15 冲突带 current/incoming 1→0')
  let e = null
  try { CI.applyImport(db, { csv: 'repo_id,focus\n1,__CLEAR__\n', decisions: {}, backup: () => ({ ok: true }) }) } catch (x) { e = x }
  ok(e && e.code === 2, 'D16 冲突没选 → 整批拒')
  const res2 = CI.applyImport(db, { csv: 'repo_id,focus\n1,__CLEAR__\n', decisions: { '1:focus': 'overwrite' }, backup: () => ({ ok: true }) })
  eq(res2.changed_rows, 1, 'D17 覆盖写入 0')
  eq(db.prepare('SELECT focus FROM repo_facts WHERE repo_id=1').get().focus, 0, 'D18 __CLEAR__ → 0')
  // 7 天内整批撤销恢复 focus
  const un = CI.undoImport(db, { batch_id: res2.batch_id })
  ok(un && (un.ok === true || un.undone === true || un.restored != null), 'D19 导入可整批撤销')
  eq(db.prepare('SELECT focus FROM repo_facts WHERE repo_id=1').get().focus, 1, 'D20 撤销导入后 focus 恢复 1')
  db.close()
}

// ── E. 旧视图撤了：settle 不再算 organize ──
{
  const r = SETTLE.computeSettle({ facts: [{ repo_id: 1, full_name: 'a/one', intent: null, user_note: null }], snapsByRepo: {}, muted: [], nowIso: '2026-12-31T00:00:00Z' })
  ok(!('organize' in r), 'E1 computeSettle 不再返回 organize')
  ok(r.summary && !('organize' in r.summary), 'E2 summary 里也没有 organize')
  eq(typeof SETTLE.templateNote, 'function', 'E3 templateNote 纯函数保留（别的入口还在用）')
  ok(!SRC.includes('没写用途'), 'E4 前端不再出现「没写用途」')
  hasNot(SRC, 'organizeOnly', 'E5 前端不再有 organizeOnly')
}

// ── F. 视图分段：新增项目 / 未添加标签 / 重点关注 + 勾选 ──
{
  const now = Date.now()
  const iso = (daysAgo) => new Date(now - daysAgo * 86400000).toISOString()
  const r = (id, name, extra) => Object.assign({ repo_id: id, full_name: name, language: 'JS', stars: 10, status: '已确认', category: '工具', focus: 0, stargazed_at: '' }, extra || {})
  const repos = [
    r(1, 'a/new', { stargazed_at: iso(1) }),                 // 近 7 天 + 无标签
    r(2, 'b/focus', { focus: 1, stargazed_at: iso(8) }),     // 重点关注（8 天前，不算新增）
    r(3, 'c/tagged', { stargazed_at: iso(3) }),              // 近 7 天 + 有标签
    r(4, 'd/old', { stargazed_at: '' }),                     // 无星标时间 + 无标签
  ]
  const vmBase = () => ({
    total: 4, groups: [{ category: '工具', header: '工具 · 4', items: repos }],
    tags: { 2: ['工具'], 3: ['工具'] }, tagIndex: [{ tag: '工具', count: 2 }], valueSignal: {}, settings: {},
    settle: { total: 0, items: [], summary: { archived: 0, dropped: 0, text: '', hint: '' } }, sync: {},
  })
  const props = { vm: vmBase(), onRefresh: () => Promise.resolve({ summary: '已刷新' }) }

  const tree0 = T.StarsPage(props)
  const bar0 = byCls(tree0, 'gs-actionbar')[0]
  const bt0 = textOf(bar0).join('|')
  has(bt0, '新增项目 2', 'F1 视图「新增项目 2」（近 7 天星标，按 stargazed_at）')
  has(bt0, '未添加标签 2', 'F2 视图「未添加标签 2」')
  has(bt0, '重点关注 1', 'F3 视图「重点关注 1」')
  hasNot(bt0, '没写用途', 'F4 不再有「没写用途」')
  const vbtns = findAll(byCls(bar0, 'gs-views')[0], (n) => n.type === 'button')
  eq(vbtns.length, 4, 'F5 视图 chip = 全部 + 3 个（清理建议/作者设只读为 0 不占位）')
  has(String(byCls(bar0, 'gs-views')[0].props['aria-label']), '看哪些仓库', 'F6 视图分段有 aria-label')

  // 点视图 → 真的筛
  let tree = rerender(() => T2.StarsPage(props))
  let tx = textOf(tree).join('|')
  ok(tx.includes('a/new') && tx.includes('b/focus') && tx.includes('c/tagged') && tx.includes('d/old'), 'F7 默认「全部」4 个仓')

  btnByText(tree, '新增项目 2').props.onClick()
  tree = rerender(() => T2.StarsPage(props))
  tx = textOf(tree).join('|')
  ok(tx.includes('a/new') && tx.includes('c/tagged') && !tx.includes('b/focus') && !tx.includes('d/old'), 'F8 点「新增项目 2」→ 只剩近 7 天星标（7 天边界：1 天/3 天在，8 天不在）')

  btnByText(tree, '未添加标签 2').props.onClick()
  tree = rerender(() => T2.StarsPage(props))
  tx = textOf(tree).join('|')
  ok(tx.includes('a/new') && tx.includes('d/old') && !tx.includes('c/tagged') && !tx.includes('b/focus'), 'F9 点「未添加标签 2」→ 只剩还没打标签的（可在众多项目中一眼找到）')

  btnByText(tree, '重点关注 1').props.onClick()
  tree = rerender(() => T2.StarsPage(props))
  tx = textOf(tree).join('|')
  ok(tx.includes('b/focus') && !tx.includes('a/new') && !tx.includes('c/tagged') && !tx.includes('d/old'), 'F10 点「重点关注 1」→ 只剩自己标的挂起篮子')

  btnByText(tree, '全部').props.onClick()
  tree = rerender(() => T2.StarsPage(props))
  tx = textOf(tree).join('|')
  ok(tx.includes('a/new') && tx.includes('b/focus') && tx.includes('c/tagged') && tx.includes('d/old'), 'F11 点「全部」→ 回到全量')

  // 7 天边界精确：6.9 天算、7.1 天不算
  const edgeProps = { vm: Object.assign(vmBase(), { groups: [{ category: '工具', header: '工具 · 2', items: [r(11, 'e/in', { stargazed_at: iso(6.9) }), r(12, 'f/out', { stargazed_at: iso(7.1) })] }], tags: {}, tagIndex: [] }), onRefresh: () => Promise.resolve({}) }
  has(textOf(byCls(T.StarsPage(edgeProps), 'gs-actionbar')[0]).join('|'), '新增项目 1', 'F12 7 天边界：6.9 天算新增、7.1 天不算')
  // 坏时间不算新增
  const badProps = { vm: Object.assign(vmBase(), { groups: [{ category: '工具', header: '工具 · 1', items: [r(13, 'g/bad', { stargazed_at: 'not-a-date' })] }], tags: {}, tagIndex: [] }), onRefresh: () => Promise.resolve({}) }
  hasNot(textOf(byCls(T.StarsPage(badProps), 'gs-actionbar')[0]).join('|'), '新增项目', 'F13 坏时间不算新增（不占位）')

  // 行首勾选 → 勾选条出现 → 让 AI 打标签（scope=picked）
  const p2 = { vm: vmBase(), onRefresh: () => Promise.resolve({}), onAiJump: () => Promise.resolve('manual') }
  let t3 = rerender(() => T2.StarsPage(p2))
  const boxes = findAll(t3, (n) => n.type === 'input' && n.props && n.props.type === 'checkbox' && String(n.props.className || '').includes('gs-pick'))
  ok(boxes.length >= 4, 'F14 每行行首有勾选框（gs-pick）')
  const box1 = boxes.find((b) => String(b.props['aria-label'] || '').includes('a/new'))
  ok(!!box1, 'F15 勾选框带 aria-label（含仓名）')
  box1.props.onChange({ target: { checked: true } })
  t3 = rerender(() => T2.StarsPage(p2))
  let t3x = textOf(t3).join('|')
  has(t3x, '已选 1 个', 'F16 勾选后出现勾选条「已选 1 个」')
  const bb = byCls(t3, 'gs-batchbar')[0]
  ok(!!bb, 'F17 勾选条渲染')
  const aiBtn = findAll(bb, (n) => n.type === 'button' && textOf(n).join('') === '让 AI 打标签')[0]
  ok(!!aiBtn && typeof aiBtn.props.onClick === 'function', 'F18 勾选条里有「让 AI 打标签」')
  aiBtn.props.onClick()
  t3 = rerender(() => T2.StarsPage(p2))
  t3x = textOf(t3).join('|')
  has(t3x, '让 AI 打标签 · 跳到 DSH 聊天', 'F19 点勾选条按钮 → 打开弹窗')
  has(t3x, '已勾选的（1）', 'F20 弹窗范围有「已勾选的（1）」')
  has(t3x, '这一批 1 个（已勾选 1 个）', 'F21 本批就是勾选的那 1 个（不按每批 N 个切）')
  const dlg = byCls(t3, 'gs-imp-box')[0]
  has(textOf(dlg).join('|'), '只添加标签', 'F22 弹窗内容二选一：只添加标签')
  has(textOf(dlg).join('|'), '添加标签和备注', 'F23 弹窗内容二选一：添加标签和备注')
  ok(!findAll(dlg, (n) => n.type === 'textarea' && n.props && n.props['aria-label'] === '备注格式模板').length, 'F24 默认只打标签：不显示模板输入框')

  // 切到「添加标签和备注」→ 出模板输入框（默认五段）
  const noteBtn = findAll(dlg, (n) => n.type === 'button' && textOf(n).join('') === '添加标签和备注')[0]
  noteBtn.props.onClick()
  t3 = rerender(() => T2.StarsPage(p2))
  t3x = textOf(t3).join('|')
  const tplBox = findAll(t3, (n) => n.type === 'textarea' && n.props && n.props['aria-label'] === '备注格式模板')[0]
  ok(!!tplBox, 'F25 选「添加标签和备注」→ 出现备注模板输入框')
  has(tplBox.props.value, '是什么：', 'F26 默认模板含五段第一段')
  has(tplBox.props.value, '当前局限（Limitations）：', 'F27 默认模板含五段最后一段')
  const promptBox = findAll(t3, (n) => n.type === 'textarea' && n.props && n.props['aria-label'] === '提示词预览')[0]
  ok(!!promptBox && promptBox.props.value.includes('user_note'), 'F28 提示词跟着内容变成带 user_note')
  has(promptBox.props.value, '备注模板（user_note 逐段照这个写', 'F29 提示词里带备注模板段')
  has(promptBox.props.value, '是什么：', 'F30 提示词里含模板内容')

  // 改模板 → 存 localStorage + 提示词跟着变
  tplBox.props.onChange({ target: { value: '一句话：[说清它是啥]\n坑：[写清局限]' } })
  t3 = rerender(() => T2.StarsPage(p2))
  const prompt2 = findAll(t3, (n) => n.type === 'textarea' && n.props && n.props['aria-label'] === '提示词预览')[0]
  has(prompt2.props.value, '一句话：[说清它是啥]', 'F31 改模板 → 提示词立刻按新模板重算')
  has(prompt2.props.value, '坑：[写清局限]', 'F32 新模板第二段也在')
  eq(memStore['dsh-star-curator.aiNoteTemplate'], '一句话：[说清它是啥]\n坑：[写清局限]', 'F33 模板记在本机 localStorage（不写库）')
  ok(!/localStorage[\s\S]{0,80}(fetch|writeJson|post\()/.test(SRC), 'F34 localStorage 模板不触发任何后端写')

  // 关掉弹窗后，改过的模板下次打开还在
  memStore['dsh-star-curator.aiNoteTemplate'] = '旧模板：[测试]'
  eq(T.aiNoteTemplateLoad(), '旧模板：[测试]', 'F35 aiNoteTemplateLoad 读回本机保存的模板')
  delete memStore['dsh-star-curator.aiNoteTemplate']
  eq(T.aiNoteTemplateLoad(), T.AI_NOTE_TEMPLATE_DEFAULT, 'F36 没存过 → 回落默认五段模板')
}

// ── G. 纯函数：提示词按情况变 / 模板清洗 / 勾选池 ──
{
  const def = T.AI_NOTE_TEMPLATE_DEFAULT.split('\n')
  eq(def.length, 5, 'G1 默认备注模板五段')
  has(def[0], '是什么：', 'G2 第一段 是什么')
  has(def[1], '遇到什么问题用：', 'G3 第二段 遇到什么问题用')
  has(def[2], '在什么场景中用：', 'G4 第三段 在什么场景中用')
  has(def[3], 'LICENSE（开源协议）：', 'G5 第四段 LICENSE')
  has(def[4], '当前局限（Limitations）：', 'G6 第五段 当前局限')

  const repos = [{ repo_id: 1, full_name: 'a/one', language: 'JS', stars: 5, description: 'd' }, { repo_id: 2, full_name: 'b/two', language: 'Go', stars: 6, description: 'e' }]
  const pTags = T.buildAiTagPrompt(repos, { mode: 'standard', vocab: ['工具', 'MCP'], content: 'tags' })
  const pNote = T.buildAiTagPrompt(repos, { mode: 'standard', vocab: ['工具', 'MCP'], content: 'note', template: 'A：[写 a]\nB：[写 b]' })
  has(pTags, 'repo_id,full_name,tags', 'G7 只打标签：表头无 user_note')
  hasNot(pTags, '备注模板', 'G8 只打标签：不带备注模板段')
  has(pNote, 'repo_id,full_name,tags,user_note', 'G9 标签+备注：表头带 user_note')
  has(pNote, '打标签并写备注', 'G10 首句说明内容（随内容变）')
  has(pNote, 'A：[写 a]', 'G11 自定义模板进提示词')
  has(pNote, 'B：[写 b]', 'G12 自定义模板第二段进提示词')
  has(pNote, '仓库清单（repo_id | full_name', 'G13 清单段仍在')
  ok(pNote.length > pTags.length, 'G14 带备注的提示词更长（多模板与规则）')

  // 模板清洗：CRLF→LF、去控制字符、空模板回落默认、超长截 1200
  const pCrlf = T.buildAiTagPrompt(repos, { content: 'note', template: '甲：[x]\r\n乙：[y]' })
  has(pCrlf, '甲：[x]\n乙：[y]', 'G15 模板 CRLF 归一成 LF')
  const pCtl = T.buildAiTagPrompt(repos, { content: 'note', template: '甲：\u0001[x]' })
  ok(!pCtl.includes('\u0001'), 'G16 模板控制字符清掉')
  const pEmpty = T.buildAiTagPrompt(repos, { content: 'note', template: '   ' })
  has(pEmpty, '是什么：', 'G17 空模板回落默认五段')
  const pLong = T.buildAiTagPrompt(repos, { content: 'note', template: '长'.repeat(1500) })
  ok(!pLong.includes('长'.repeat(1300)), 'G18 模板超长截到 1200 字（不把提示词撑爆）')

  // 勾选池：picked 按 all 顺序、不截断；不在 all 的忽略
  const all = [{ repo_id: 1, full_name: 'a', tags: [] }, { repo_id: 2, full_name: 'b', tags: ['x'] }, { repo_id: 3, full_name: 'c', tags: [] }]
  const pk = T.aiTagPick(all, all, { scope: 'picked', size: '1', picked: [3, 1, 99] })
  eq(pk.batch.length, 2, 'G19 已勾选 2 个（不存在的 99 忽略）')
  eq(pk.batch[0].repo_id, 1, 'G20 已勾选按列表顺序')
  eq(pk.total, 2, 'G21 total = 已勾选数')
  const un = T.aiTagPick(all, all, { scope: 'untagged', size: '20', picked: [1] })
  eq(un.total, 2, 'G22 未添加标签池 = 2（不管勾选）')
  const sh = T.aiTagPick(all, all.slice(0, 1), { scope: 'shown', size: '20' })
  eq(sh.batch.length, 1, 'G23 当前筛选结果池按 shown')
}

// ── H. 备注换行 / 重点关注按钮 / 徽标 / 卡片 ──
{
  has(SRC, '.dshw .gs-note{white-space:pre-wrap;overflow-wrap:anywhere}', 'H1 备注 CSS 保留换行（pre-wrap）')
  ok(/className: 'gs-note'/.test(SRC), 'H2 备注 dd 用 gs-note 类')
  const note = '是什么：一个工具\n遇到什么问题用：省事\n当前局限（Limitations）：无'
  const card = T.Card({ c: { repo_id: 1, full_name: 'a/one', user_note: note, tags: [], status: 'confirmed', category: '工具', value_level: 'high' }, onFocus() {} })
  const dd = byCls(card, 'gs-note')[0]
  ok(!!dd && textOf(dd).join('') === note, 'H3 备注原样渲染（换行字符保留，由 CSS 显示为多行）')

  const calls = []
  const cardOff = T.Card({ c: { repo_id: 1, full_name: 'a/one', user_note: '', tags: [], status: 'confirmed', category: '工具', value_level: 'high', focus: 0 }, onFocus: (id, on) => calls.push([id, on]) })
  const fbtn = findAll(cardOff, (n) => n.type === 'button' && textOf(n).join('') === '重点关注')[0]
  ok(!!fbtn, 'H4 卡片动作区有「重点关注」按钮')
  fbtn.props.onClick()
  eq(JSON.stringify(calls), JSON.stringify([[1, true]]), 'H5 点它 → onFocus(id, true)')
  const cardOn = T.Card({ c: { repo_id: 1, full_name: 'a/one', user_note: '', tags: [], status: 'confirmed', category: '工具', value_level: 'high', focus: 1 }, onFocus: (id, on) => calls.push([id, on]) })
  const fbtn2 = findAll(cardOn, (n) => n.type === 'button' && textOf(n).join('') === '取消重点关注')[0]
  ok(!!fbtn2, 'H6 已关注时按钮变「取消重点关注」')
  fbtn2.props.onClick()
  eq(JSON.stringify(calls[1]), JSON.stringify([1, false]), 'H7 再点 → onFocus(id, false)')

  const row = T.LedgerRow({ c: { repo_id: 2, full_name: 'b/two', focus: 1, tags: [], status: 'confirmed', category: '工具', value_level: 'high' }, checked: false, onCheck() {}, pending: false, signal: {}, meta: '' })
  has(textOf(row).join('|'), '重点关注', 'H8 已关注的行有「重点关注」徽标')
  has(SRC, '.gs-badge-focus{border-color:var(--w-accent)', 'H9 徽标样式用主题强调色')
  ok(byCls(row, 'gs-pick').length === 1, 'H10 行首勾选框渲染')

  has(SRC, "writeJson('/dsh-star-curator/focus'", 'H11 Page 写 /focus')
  ok(/const focus = async \(id, on\) => \{[\s\S]{0,260}writeJson\('\/dsh-star-curator\/focus'[\s\S]{0,120}await load\(\)/.test(SRC), 'H12 写成功后重新 load（数字现算）')
  has(SRC, 'onFocus: focus', 'H13 StarsPage 接上 onFocus')
  has(SRC, 'content: \'tags\', template: aiNoteTemplateLoad()', 'H14 弹窗状态默认 content=tags + 本机模板')
  has(SRC, "AI_NOTE_STORAGE_KEY = 'dsh-star-curator.aiNoteTemplate'", 'H15 模板存储键')
  has(SRC, "'aria-label': '备注格式模板'", 'H16 模板输入框有 aria-label')
  ok(T.selfCheck().length === 0, 'H17 selfCheck 全绿')
}

console.log((fail ? 'FAIL' : 'PASS') + ' d8-42-focus-views-check ' + pass + '/' + (pass + fail))
process.exit(fail ? 1 : 0)
