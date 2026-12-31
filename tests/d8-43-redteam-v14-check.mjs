/**
 * 代码层红队测试 · v14 / 0.5.0 前（方案/22）
 *
 * 攻击面（全部临时库/临时目录，不碰真库）：
 *   A 请求体：多字节跨 chunk、字节上限、非对象 JSON、非法 JSON
 *   B 设置：原型链键、多键写入原子性
 *   C 标签：rename batchId 碰撞、merge 原子性/同批、标签审计不得被「撤销最近一次」误抓
 *   D 撤销：import_undo 行不能单独撤、标签行不能撤
 *   E 路由：/settle/mute 参数化、注入值不落库
 *   F CSV：导出公式注入（= + - @ TAB CR）与导入回程无损
 *   G 前端静态面：无 innerHTML/eval/new Function/document.write
 *   node tests/d8-43-redteam-v14-check.mjs
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { EventEmitter } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { apply } from '../lib/index.mjs'
import * as SET from '../lib/settings.mjs'
import * as TAGS from '../lib/tags.mjs'
import * as EDIT from '../lib/edit.mjs'
import * as CI from '../lib/csv_import.mjs'
import { schemaPath } from './paths.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const TMP = mkdtempSync(join(tmpdir(), 'dsh-star-redteam14-'))
let pass = 0, fail = 0
const ok = (c, m, detail) => { if (c) pass++; else { fail++; console.log('  FAIL:', m, detail == null ? '' : ':: ' + detail) } }

function mkDb(p) {
  const db = new DatabaseSync(p)
  db.exec(readFileSync(schemaPath(), 'utf8'))
  db.prepare("INSERT INTO repo_facts(repo_id,full_name,category,value_level,source,revision_hash,starred,user_note) VALUES(1,'a/b','工具','undecided','gh','h',1,'原始备注')").run()
  db.prepare("INSERT INTO repo_facts(repo_id,full_name,category,value_level,source,revision_hash,starred,user_note) VALUES(2,'c/d','工具','undecided','gh','h',1,'另一个')").run()
  db.close()
  return p
}
function routesFor(dbPath) {
  const routes = new Map()
  const server = { register({ path, handler }) { routes.set(path, handler); return () => {} } }
  const disp = apply({ get: (n) => (n === 'webServer' ? server : null) }, { dbPath })
  const mkReq = (method, body) => {
    const r = new EventEmitter(); r.method = method
    setImmediate(() => {
      if (body === undefined) { r.emit('end'); return }
      if (Array.isArray(body)) { for (const b of body) r.emit('data', b); r.emit('end'); return }
      if (typeof body === 'string' || Buffer.isBuffer(body)) { r.emit('data', Buffer.isBuffer(body) ? body : Buffer.from(body)); r.emit('end'); return }
      r.emit('data', Buffer.from(JSON.stringify(body))); r.emit('end')
    })
    return r
  }
  const mkRes = () => ({ status: 0, body: '', writeHead(s) { this.status = s; return this }, end(s) { this.body = s == null ? '' : String(s) } })
  const post = async (p, body) => { const res = mkRes(); await routes.get(p)(mkReq('POST', body), res); let j = null; try { j = res.body ? JSON.parse(res.body) : null } catch (_) {} return { status: res.status, json: j } }
  return { post, disp }
}
const col = (dbPath, sql, ...args) => { const db = new DatabaseSync(dbPath); try { return db.prepare(sql).get(...args) } finally { db.close() } }

// ── A1 多字节 UTF-8 跨 chunk 不得被截坏 ──
{
  const p = mkDb(join(TMP, 'a1.db'))
  const { post, disp } = routesFor(p)
  const buf = Buffer.from(JSON.stringify({ repo_id: 1, note: '中文测试' }), 'utf8')
  const at = buf.indexOf(Buffer.from('中', 'utf8')) + 1
  const w = await post('/dsh-star-curator/note', [buf.subarray(0, at), buf.subarray(at)])
  const v = col(p, 'SELECT user_note FROM repo_facts WHERE repo_id=1').user_note
  ok(w.status === 200 && v === '中文测试', 'A1 multi-byte char split across chunks survives (status ' + w.status + ', got ' + JSON.stringify(v) + ')')
  disp()
}

// ── A2 请求体上限按字节算（多字节字符不能绕过 64KB 上限）──
{
  const p = mkDb(join(TMP, 'a2.db'))
  const { post, disp } = routesFor(p)
  const body = { repo_id: 1, tag: '中'.repeat(30000) } // 字符数 < 65536，UTF-8 字节数 ~90KB
  const raw = JSON.stringify(body)
  ok(raw.length < 65536 && Buffer.byteLength(raw, 'utf8') > 65536, 'A2 fixture: chars<limit, bytes>limit')
  const w = await post('/dsh-star-curator/tags/add', raw)
  ok(w.status === 400, 'A2 oversized multi-byte body rejected 400 (got ' + w.status + ')')
  const n = col(p, 'SELECT COUNT(*) AS n FROM repo_tags').n
  ok(n === 0, 'A2 nothing written (got ' + n + ' tag rows)')
  disp()
}

// ── A3 非对象 JSON 拒绝（/settings 传 [] 或 null 不能当空设置成功）──
{
  const p = mkDb(join(TMP, 'a3.db'))
  const { post, disp } = routesFor(p)
  for (const raw of ['[]', 'null', '"str"', '123']) {
    const w = await post('/dsh-star-curator/settings', raw)
    ok(w.status === 400, 'A3 non-object JSON body rejected 400 for ' + raw + ' (got ' + w.status + ')')
  }
  disp()
}

// ── A4 非法 JSON → 400（不是 500）──
{
  const p = mkDb(join(TMP, 'a4.db'))
  const { post, disp } = routesFor(p)
  const w = await post('/dsh-star-curator/note', '{"repo_id":')
  ok(w.status === 400, 'A4 invalid JSON rejected 400 (got ' + w.status + ')')
  disp()
}

// ── B1 原型链键按「不是可调项」拒绝，不污染原型 ──
{
  const p = mkDb(join(TMP, 'b1.db'))
  const { post, disp } = routesFor(p)
  const raw = '{"__proto__":{"polluted":1},"constructor":{"x":1},"hotPct":10}'
  const w = await post('/dsh-star-curator/settings', raw)
  ok(w.status === 400, 'B1 prototype keys rejected 400 (got ' + w.status + ')')
  ok(w.json && /不是可调项/.test(String(w.json.error || '')), 'B1 error says 不是可调项 (got ' + JSON.stringify(w.json && w.json.error) + ')')
  ok(({}).polluted === undefined, 'B1 Object.prototype not polluted')
  disp()
}

// ── B2 多键写入原子：第二个键写失败 → 第一个键也不能留在库里 ──
{
  const p = mkDb(join(TMP, 'b2.db'))
  const db = new DatabaseSync(p)
  db.exec("CREATE TRIGGER fail_stars BEFORE INSERT ON panel_settings WHEN NEW.key='starsGrowth' BEGIN SELECT RAISE(ABORT,'boom'); END")
  const out = SET.setSettings(db, { hotPct: 20, starsGrowth: 1 })
  ok(out.ok === false, 'B2 setSettings reports failure')
  const after = SET.getSettings(db)
  ok(after.hotPct === 10, 'B2 first key rolled back with failed batch (hotPct=' + after.hotPct + ')')
  db.close()
}

// ── C1 renameTag 的 batch_id 同毫秒不得碰撞 ──
{
  const p = mkDb(join(TMP, 'c1.db'))
  const db = new DatabaseSync(p)
  TAGS.addTag(db, { repo_id: 1, tag: 'x', actor: 'rt' })
  TAGS.addTag(db, { repo_id: 1, tag: 'y', actor: 'rt' })
  const realNow = Date.now
  Date.now = () => 1700000000000
  let r1, r2
  try {
    r1 = TAGS.renameTag(db, { from: 'x', to: 'x2', actor: 'rt' })
    r2 = TAGS.renameTag(db, { from: 'y', to: 'y2', actor: 'rt' })
  } finally { Date.now = realNow }
  ok(r1.batch_id && r2.batch_id && r1.batch_id !== r2.batch_id, 'C1 renameTag batch ids unique within same ms (' + r1.batch_id + ' vs ' + r2.batch_id + ')')
  db.close()
}

// ── C2 mergeTags 原子：任一来源不存在 → 整个合并不留半截 ──
{
  const p = mkDb(join(TMP, 'c2.db'))
  const db = new DatabaseSync(p)
  TAGS.addTag(db, { repo_id: 1, tag: 'a', actor: 'rt' })
  TAGS.addTag(db, { repo_id: 1, tag: 'b', actor: 'rt' })
  let err = null
  try { TAGS.mergeTags(db, { from: ['a', 'nope'], to: 'c', actor: 'rt' }) } catch (e) { err = e }
  ok(err && err.code === 1, 'C2 mergeTags rejects missing source')
  const tags = TAGS.tagsOf(db, 1)
  ok(tags.includes('a') && tags.includes('b') && !tags.includes('c'), 'C2 failed merge leaves tags untouched (got ' + JSON.stringify(tags) + ')')
  db.close()
}

// ── C3 mergeTags 多来源同一 batch_id（撤销/追溯按批成组）──
{
  const p = mkDb(join(TMP, 'c3.db'))
  const db = new DatabaseSync(p)
  TAGS.addTag(db, { repo_id: 1, tag: 'a', actor: 'rt' })
  TAGS.addTag(db, { repo_id: 1, tag: 'b', actor: 'rt' })
  const m = TAGS.mergeTags(db, { from: ['a', 'b'], to: 'c', actor: 'rt' })
  const rows = db.prepare("SELECT DISTINCT batch_id FROM panel_edit_audit WHERE op='tag_rename'").all()
  ok(m.ok && rows.length === 1 && rows[0].batch_id, 'C3 merged tag renames share one batch_id (got ' + JSON.stringify(rows.map((r) => r.batch_id)) + ')')
  db.close()
}

// ── C4 标签审计不得被「撤销最近一次」误抓；指定撤销给明确原因 ──
{
  const p = mkDb(join(TMP, 'c4.db'))
  const db = new DatabaseSync(p)
  EDIT.setField(db, { repo_id: 1, field: 'note', value: '先改备注', actor: 'rt' })
  TAGS.addTag(db, { repo_id: 1, tag: '标签一', actor: 'rt' })
  const lu = EDIT.lastUndoable(db)
  ok(lu && lu.field === 'note', 'C4 lastUndoable skips tag audits and returns the note edit (got ' + JSON.stringify(lu) + ')')
  const tagRow = db.prepare("SELECT id FROM panel_edit_audit WHERE op='tag_add' ORDER BY id DESC").get()
  let err = null
  try { EDIT.undo(db, { audit_id: tagRow.id }) } catch (e) { err = e }
  ok(err && err.code === 2 && /标签/.test(err.message), 'C4 undo of tag audit rejected with clear 标签 message (got ' + (err && err.message) + ')')
  const u = EDIT.undo(db, {})
  ok(u.ok && db.prepare('SELECT user_note FROM repo_facts WHERE repo_id=1').get().user_note === '原始备注', 'C4 undo still restores the note edit')
  db.close()
}

// ── D1 import_undo 审计行不能被 /undo 单独撤销（明确拒绝，不是 unknown field）──
{
  const p = mkDb(join(TMP, 'd1.db'))
  const db = new DatabaseSync(p)
  db.prepare("INSERT INTO panel_edit_audit(field,repo_id,value,actor,op,before_json,after_json) VALUES('undo',1,'1','导入','import_undo','\"x\"','\"y\"')").run()
  const id = db.prepare("SELECT id FROM panel_edit_audit WHERE op='import_undo'").get().id
  let err = null
  try { EDIT.undo(db, { audit_id: id }) } catch (e) { err = e }
  ok(err && err.code === 2 && /导入/.test(err.message), 'D1 undo of import_undo row rejected with clear message (got ' + (err && err.message) + ')')
  db.close()
}

// ── E1 /settle/mute：注入型 reason 不落库、mute/unmute 正常；源码走参数绑定 ──
{
  const p = mkDb(join(TMP, 'e1.db'))
  const { post, disp } = routesFor(p)
  const w = await post('/dsh-star-curator/settle/mute', { repo_id: 1, mute: true, reason: "archived'); DROP TABLE panel_edit_audit;--" })
  ok(w.status === 200 && w.json && w.json.muted === true, 'E1 mute 200')
  const row = col(p, "SELECT op,value FROM panel_edit_audit WHERE op='mute' ORDER BY id DESC LIMIT 1")
  ok(row && row.op === 'mute' && !/[^a-z_,]/.test(String(row.value || '')), 'E1 mute audit value sanitized (got ' + JSON.stringify(row && row.value) + ')')
  ok(col(p, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='panel_edit_audit'").n === 1, 'E1 audit table survives')
  const w2 = await post('/dsh-star-curator/settle/mute', { repo_id: 1, mute: false })
  ok(w2.status === 200 && w2.json && w2.json.muted === false, 'E1 unmute 200')
  ok(col(p, "SELECT COUNT(*) AS n FROM panel_edit_audit WHERE op='unmute'").n === 1, 'E1 unmute audit row written')
  const SRC = readFileSync(join(HERE, '..', 'lib', 'index.mjs'), 'utf8')
  ok(!/VALUES\('mute',\?,\?,\?,'"\s*\+\s*\(on \?/.test(SRC), 'E1 mute route uses bound op parameter (no SQL string concat)')
  disp()
}

// ── F1 CSV 导出防公式注入 + 导入回程无损 ──
async function loadClient() {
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
  await import(pathToFileURL(join(HERE, '..', 'client.js')).href + '?rt43=' + Date.now())
  return cfg.factory((n) => { if (n === 'react') return React; throw new Error('unexpected require ' + n) }).__test
}
{
  const T = await loadClient()
  ok(typeof T.toCsv === 'function', 'F1 toCsv exported')
  const base = { repo_id: 1, full_name: 'a/b', category: '工具', value_level: 'high', status: 'confirmed', tags: [], focus: 0, stars: 1, language: 'JS', pushed_at: '', description: '', user_note: '' }
  const cellOf = (csv, head) => { const cl = csv.split('\n'); const i = cl[0].split(',').indexOf(head); return cl[1].split(',')[i] }
  const csv1 = T.toCsv([Object.assign({}, base, { user_note: '=1+1', description: '+cmd', language: '-x', full_name: '@a/b' })])
  ok(cellOf(csv1, 'user_note') === '"\'=1+1"', 'F1 note starting with = guarded (got ' + cellOf(csv1, 'user_note') + ')')
  ok(cellOf(csv1, 'description') === '"\'+cmd"', 'F1 description starting with + guarded (got ' + cellOf(csv1, 'description') + ')')
  ok(cellOf(csv1, 'language') === '"\'-x"', 'F1 language starting with - guarded (got ' + cellOf(csv1, 'language') + ')')
  ok(cellOf(csv1, 'full_name') === '"\'@a/b"', 'F1 full_name starting with @ guarded (got ' + cellOf(csv1, 'full_name') + ')')
  const csvTab = T.toCsv([Object.assign({}, base, { user_note: '\t=1+1' })])
  ok(/^"'\t/.test(cellOf(csvTab, 'user_note')), 'F1 leading TAB guarded (got ' + JSON.stringify(cellOf(csvTab, 'user_note')) + ')')
  const csvCr = T.toCsv([Object.assign({}, base, { user_note: '\r=1+1' })])
  ok(/^"'\r/.test(cellOf(csvCr, 'user_note')), 'F1 leading CR guarded (got ' + JSON.stringify(cellOf(csvCr, 'user_note')) + ')')
  // 普通文本不得被加前缀
  const csvPlain = T.toCsv([Object.assign({}, base, { user_note: '普通备注' })])
  ok(cellOf(csvPlain, 'user_note') === '"普通备注"', 'F1 plain text untouched')
  // 回程：导出 → 导入，备注/标签原样还原（不把防注入前缀带进库）
  const p = mkDb(join(TMP, 'f1.db'))
  const db = new DatabaseSync(p)
  db.prepare("UPDATE repo_facts SET user_note=NULL WHERE repo_id=1").run()
  db.prepare('DELETE FROM repo_tags').run()
  const csv2 = T.toCsv([Object.assign({}, base, { user_note: '=1+1', tags: ['=evil'] })])
  const plan = CI.planImport(db, csv2)
  const noteFill = plan.fills.find((f) => f.field === 'user_note')
  const tagFill = plan.fills.find((f) => f.field === 'tags')
  ok(!!noteFill && noteFill.incoming === '=1+1', 'F1 round-trip note restored without guard prefix (got ' + JSON.stringify(noteFill && noteFill.incoming) + ')')
  ok(!!tagFill && tagFill.incoming.length === 1 && tagFill.incoming[0] === '=evil', 'F1 round-trip tag restored without guard prefix (got ' + JSON.stringify(tagFill && tagFill.incoming) + ')')
  db.close()
}

// ── G1 前端/后端无 HTML 注入与动态执行面 ──
{
  const files = ['client.js', 'lib/index.mjs', 'lib/edit.mjs', 'lib/tags.mjs', 'lib/csv_import.mjs', 'lib/borrow_core.mjs', 'lib/remind.mjs']
  for (const f of files) {
    const s = readFileSync(join(HERE, '..', f), 'utf8')
    ok(!/dangerouslySetInnerHTML|\.innerHTML\s*=|\.outerHTML\s*=|\beval\s*\(|new Function\s*\(|document\.write\s*\(/.test(s), 'G1 no HTML/script sink in ' + f)
  }
}

try { rmSync(TMP, { recursive: true, force: true }) } catch (_) {}
console.log('== D8-43 REDTEAM V14 ' + pass + '/' + (pass + fail) + ' ==')
if (fail) process.exitCode = 1
