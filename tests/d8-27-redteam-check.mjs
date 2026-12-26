/**
 * D5 前红队测试（v0.4.19 部署前代码层审核）
 *
 * 攻击面：本地写路由、撤销链、审计裁剪、标签写、SQL 注入、控制字符、前端外链协议、超长请求体。
 * 全部临时库/临时目录，不碰真库；不改真机任何状态。
 *   node tests/d8-27-redteam-check.mjs
 */
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { EventEmitter } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { apply, resolveDbPath } from '../lib/index.mjs'
import { addTag, removeTag } from '../lib/tags.mjs'
import { schemaPath } from './paths.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const TMP = mkdtempSync(join(tmpdir(), 'dsh-star-redteam-'))
let pass = 0, fail = 0
const ok = (c, m, detail) => { if (c) pass++; else { fail++; console.log('  FAIL:', m, detail == null ? '' : ':: ' + detail) } }

function mkDb(p) {
  const db = new DatabaseSync(p)
  db.exec(readFileSync(schemaPath(), 'utf8'))
  db.prepare("INSERT INTO repo_facts(repo_id,full_name,category,value_level,source,revision_hash,starred,user_note) VALUES(1,'a/b','工具','undecided','gh','h',1,'原始备注')").run()
  db.close()
  return p
}
function routesFor(dbPath) {
  const routes = new Map()
  const server = { register({ path, handler }) { routes.set(path, handler); return () => {} } }
  const disp = apply({ get: (n) => (n === 'webServer' ? server : null) }, { dbPath })
  const mkReq = (method, body) => {
    const r = new EventEmitter(); r.method = method
    setImmediate(() => { if (body !== undefined) r.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))); r.emit('end') })
    return r
  }
  const mkRes = () => ({ status: 0, body: '', writeHead(s) { this.status = s; return this }, end(s) { this.body = s == null ? '' : String(s) } })
  const post = async (p, body) => { const res = mkRes(); await routes.get(p)(mkReq('POST', body), res); let j = null; try { j = res.body ? JSON.parse(res.body) : null } catch (_) {} return { status: res.status, json: j } }
  return { post, disp }
}
const col = (dbPath, sql, ...args) => { const db = new DatabaseSync(dbPath); try { return db.prepare(sql).get(...args) } finally { db.close() } }

// ── R1 /note 写 → /undo 必须恢复原备注（不是清空）──
{
  const p = mkDb(join(TMP, 'r1.db'))
  const { post, disp } = routesFor(p)
  const w = await post('/dsh-star-curator/note', { repo_id: 1, note: '新备注' })
  ok(w.status === 200 && col(p, 'SELECT user_note FROM repo_facts WHERE repo_id=1').user_note === '新备注', 'R1 note written')
  const u = await post('/dsh-star-curator/undo', {})
  ok(u.status === 200, 'R1 undo 200', JSON.stringify(u))
  const v = col(p, 'SELECT user_note FROM repo_facts WHERE repo_id=1').user_note
  ok(v === '原始备注', 'R1 undo restores previous note (got ' + JSON.stringify(v) + ')')
  disp()
}

// ── R2 /category 写 → /undo 必须恢复原分类 ──
{
  const p = mkDb(join(TMP, 'r2.db'))
  const { post, disp } = routesFor(p)
  const w = await post('/dsh-star-curator/category', { repo_id: 1, category: '学习' })
  ok(w.status === 200 && col(p, 'SELECT category FROM repo_facts WHERE repo_id=1').category === '学习', 'R2 category written')
  const u = await post('/dsh-star-curator/undo', {})
  ok(u.status === 200, 'R2 undo 200', JSON.stringify(u))
  const v = col(p, 'SELECT category FROM repo_facts WHERE repo_id=1').category
  ok(v === '工具', 'R2 undo restores previous category (got ' + JSON.stringify(v) + ')')
  disp()
}

// ── R3 审计不自动删（v0.4.21 维护者判决 2026-12-26）：/note 连写 520 次，账本一页不撕 ──
{
  const p = mkDb(join(TMP, 'r3.db'))
  const { post, disp } = routesFor(p)
  for (let i = 0; i < 520; i++) await post('/dsh-star-curator/note', { repo_id: 1, note: 'n' + i })
  const n = col(p, 'SELECT COUNT(*) AS n FROM panel_edit_audit').n
  ok(n === 520, 'R3 audit keeps all rows (no silent prune) after 520 /note writes (got ' + n + ')')
  ok(col(p, 'SELECT COUNT(*) AS n FROM panel_edit_audit WHERE id=1').n === 1, 'R3 oldest audit row still there')
  disp()
}

// ── R4 历史无快照审计行（旧 /note 路由写入 before_json=NULL）撤销不得清空备注 ──
{
  const p = mkDb(join(TMP, 'r4.db'))
  const { post, disp } = routesFor(p)
  const db = new DatabaseSync(p)
  db.prepare("UPDATE repo_facts SET user_note='A' WHERE repo_id=1").run()
  db.prepare("INSERT INTO panel_edit_audit(field,repo_id,value,actor,op,before_json,after_json) VALUES('note',1,'x','维护者',NULL,NULL,NULL)").run()
  db.close()
  await post('/dsh-star-curator/undo', {})
  const v = col(p, 'SELECT user_note FROM repo_facts WHERE repo_id=1').user_note
  ok(v === 'A', 'R4 undo of legacy no-snapshot audit row leaves note intact (got ' + JSON.stringify(v) + ')')
  disp()
}

// ── R5 标签写同样不自动删审计（600 条全留；500 只是界面/撤销显示窗口）──
{
  const p = mkDb(join(TMP, 'r5.db'))
  const db = new DatabaseSync(p)
  for (let i = 0; i < 300; i++) {
    addTag(db, { repo_id: 1, tag: 't' + i, actor: 'rt' })
    removeTag(db, { repo_id: 1, tag: 't' + i, actor: 'rt' })
  }
  const n = db.prepare('SELECT COUNT(*) AS n FROM panel_edit_audit').get().n
  db.close()
  ok(n === 600, 'R5 tag audit keeps all rows (no silent prune) after 600 tag writes (got ' + n + ')')
}

// ── R6 控制字符/双向覆盖字符不得进库（/note 走统一清洗）──
{
  const p = mkDb(join(TMP, 'r6.db'))
  const { post, disp } = routesFor(p)
  const w = await post('/dsh-star-curator/note', { repo_id: 1, note: 'a\u001b[31mb\u202ec\u200b' })
  ok(w.status === 200, 'R6 note accepted')
  const v = col(p, 'SELECT user_note FROM repo_facts WHERE repo_id=1').user_note
  ok(!/[\u001b\u202e\u200b]/.test(v), 'R6 control/bidi/zero-width chars stripped (got ' + JSON.stringify(v) + ')')
  disp()
}

// ── R7 SQL 注入面：参数化写 + 非法输入拒绝 ──
{
  const p = mkDb(join(TMP, 'r7.db'))
  const { post, disp } = routesFor(p)
  const inj = "x'); DROP TABLE repo_facts;--"
  const w1 = await post('/dsh-star-curator/note', { repo_id: 1, note: inj })
  ok(w1.status === 200, 'R7 note with SQL payload accepted as text')
  ok(col(p, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='repo_facts'").n === 1, 'R7 repo_facts survives')
  ok(col(p, 'SELECT COUNT(*) AS n FROM repo_facts').n === 1, 'R7 repo_facts row survives')
  const w2 = await post('/dsh-star-curator/tags/add', { repo_id: 1, tag: "t'); DROP TABLE repo_tags;--" })
  ok(w2.status === 200 || w2.status === 400, 'R7 tag SQL payload handled')
  ok(col(p, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='repo_tags'").n === 1, 'R7 repo_tags survives')
  const w3 = await post('/dsh-star-curator/batch', { op: 'set_status', repo_ids: ['1 OR 1=1'], value: 'confirmed', confirm: true })
  ok(w3.status === 400, 'R7 batch repo_ids injection rejected 400 (got ' + w3.status + ')')
  const w4 = await post('/dsh-star-curator/undo', { audit_id: '1; DROP TABLE panel_edit_audit;--' })
  ok(w4.status === 400 || w4.status === 404, 'R7 undo audit_id injection rejected (got ' + w4.status + ')')
  ok(col(p, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='panel_edit_audit'").n === 1, 'R7 audit table survives')
  disp()
}

// ── R8 前端外链协议：homepage 不得渲染 javascript: 链接 ──
{
  const SRC = readFileSync(join(HERE, '..', 'client.js'), 'utf8')
  ok(/function safeHref\s*\(/.test(SRC), 'R8 client.js defines safeHref')
  const React = {
    Fragment: 'Fragment',
    createElement(type, props, ...kids) { const children = []; const push = (k) => { if (Array.isArray(k)) k.forEach(push); else if (k != null && k !== false) children.push(k) }; push(kids); const p = props || {}; if (children.length && p.children === undefined) p.children = children.length === 1 ? children[0] : children; return { type, props: p, children } },
    useState(init) { return [typeof init === 'function' ? init() : init, () => {}] },
    useRef(v) { return { current: v } }, useEffect() {}, useId() { return 'uid' },
    Component: class { constructor(props) { this.props = props || {} } setState() {} },
  }
  globalThis.window = { __ModuleLoader__: { load() {} } }
  globalThis.document = { createElement: () => ({ setAttribute() {}, appendChild() {}, textContent: '' }), head: { appendChild() {} } }
  let cfg = null
  globalThis.window.__ModuleLoader__.load = (c) => { cfg = c }
  await import(pathToFileURL(join(HERE, '..', 'client.js')).href + '?rt=' + Date.now())
  const mod = cfg.factory((n) => { if (n === 'react') return React; throw new Error('unexpected require ' + n) })
  const T = mod.__test
  ok(typeof T.safeHref === 'function', 'R8 safeHref exported for test')
  if (typeof T.safeHref === 'function') {
    ok(T.safeHref('javascript:alert(1)') === null, 'R8 javascript: blocked')
    ok(T.safeHref('data:text/html,<script>alert(1)</script>') === null, 'R8 data: blocked')
    ok(T.safeHref('vbscript:msgbox(1)') === null, 'R8 vbscript: blocked')
    ok(T.safeHref('https://github.com/a/b') === 'https://github.com/a/b', 'R8 https allowed')
    ok(T.safeHref('http://example.com') === 'http://example.com', 'R8 http allowed')
    ok(T.safeHref('') === null && T.safeHref(null) === null, 'R8 empty/null -> null')
  }
  ok(!/href:\s*sel\.homepage/.test(SRC), 'R8 homepage href goes through safeHref')
}

// ── R9 超长请求体拒绝且不落库 ──
{
  const p = mkDb(join(TMP, 'r9.db'))
  const { post, disp } = routesFor(p)
  const big = { repo_id: 1, note: 'x'.repeat(70000) }
  const r = await post('/dsh-star-curator/note', big)
  ok(r.status !== 200, 'R9 oversized body rejected (got ' + r.status + ')')
  ok(col(p, 'SELECT user_note FROM repo_facts WHERE repo_id=1').user_note === '原始备注', 'R9 oversized body left db untouched')
  disp()
}

// ── R10 信息项（不判失败）：相对 dbPath 会解析到工作区外（配置可信，记录现状）──
{
  const rel = resolveDbPath('../../redteam-escape.db')
  console.log('INFO relative dbPath resolves to: ' + rel)
}

try { rmSync(TMP, { recursive: true, force: true }) } catch (_) {}
console.log('== D8-27 REDTEAM ' + pass + '/' + (pass + fail) + ' ==')
if (fail) process.exitCode = 1
