// D3 + M1/M2/M5/M7/M8/M9①② 机器验收（全临时库/临时目录，不碰真库）
// node tests/d8-25-d3-check.mjs
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { readPanelData, apply, resolveDbPath, stateRootOf } from '../lib/index.mjs'
import * as DIA from '../lib/dialectic.mjs'
import * as SF from '../lib/star_fetch.mjs'
import * as EDIT from '../lib/edit.mjs'
import * as SEAL from '../lib/secret_seal.mjs'
import { schemaPath } from './paths.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const TMP = mkdtempSync(join(tmpdir(), 'dsh-star-d3-'))
let pass = 0, fail = 0
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m) } }
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
const mkDb = (p) => { const db = new DatabaseSync(p); db.exec(readFileSync(schemaPath(), 'utf8')); return db }

// ── M5：待处理卡片带 repo_id；pendingKeySet 按 repo_id / full_name 对齐 ──
{
  const rows = [
    { repo_id: 101, full_name: 'a/one', category: '工具', value_level: 'mid', stargazers_count: 10, description: 'x', topics: '[]', pushed_at: '2026-12-20T00:00:00Z' },
    { repo_id: 202, full_name: 'b/two', category: '工具', value_level: 'low', stargazers_count: 2, description: '', topics: '[]', pushed_at: '2026-01-01T00:00:00Z' },
  ]
  const cards = DIA.buildCards(rows, {}, '2026-12-26T00:00:00Z', 5)
  ok(cards.length === 2 && cards[0].repo_id === 101 && cards[1].repo_id === 202, 'buildCards carries repo_id (got ' + JSON.stringify(cards.map((c) => c.repo_id)) + ')')
  ok(cards.every((c) => c.full_name && c.verdict), 'buildCards keeps full_name/verdict')
}

// ── 客户端纯函数：pendingKeySet / isTypingTarget / writeJson（假 React 载入 client.js）──
{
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
  let cfg = null
  globalThis.window = { __ModuleLoader__: { load(c) { cfg = c } } }
  globalThis.document = { createElement: () => ({ setAttribute() {}, appendChild() {}, textContent: '' }), head: { appendChild() {} } }
  await import(pathToFileURL(join(HERE, '..', 'client.js')).href)
  const T = cfg.factory((n) => { if (n === 'react') return React; throw new Error('unexpected require ' + n) }).__test

  // M5
  const facts = [{ repo_id: 101, full_name: 'a/one' }, { repo_id: 202, full_name: 'b/two' }]
  const m1 = T.pendingKeySet(facts, [{ repo_id: 101, full_name: 'a/one' }])
  ok(m1[101] === true && !m1[202], 'pendingKeySet maps repo_id cards')
  const m2 = T.pendingKeySet(facts, [{ full_name: 'b/two', verdict: 'watch' }])
  ok(m2[202] === true && Object.keys(m2).length === 1, 'pendingKeySet falls back to full_name when repo_id missing')
  const m3 = T.pendingKeySet(facts, [{ repo_id: 999, full_name: 'ghost/x' }])
  ok(Object.keys(m3).length === 0, 'pendingKeySet ignores cards not in facts')
  ok(T.pendingKeySet(facts, [{ repo_id: 101 }, { repo_id: 101 }])[101] === true && Object.keys(T.pendingKeySet(facts, [{ repo_id: 101 }, { repo_id: 101 }])).length === 1, 'pendingKeySet dedupes')

  // M9①
  ok(T.isTypingTarget({ tagName: 'INPUT' }) === true && T.isTypingTarget({ tagName: 'TEXTAREA' }) === true, 'isTypingTarget INPUT/TEXTAREA')
  ok(T.isTypingTarget({ tagName: 'BUTTON' }) === true && T.isTypingTarget({ tagName: 'SELECT' }) === true, 'isTypingTarget BUTTON/SELECT (Enter must not hijack controls)')
  ok(T.isTypingTarget({ tagName: 'DIV' }) === false && T.isTypingTarget(null) === false, 'isTypingTarget plain elements false')
  ok(T.isTypingTarget({ tagName: 'DIV', isContentEditable: true }) === true, 'isTypingTarget contentEditable true')

  // M9②：写失败必须抛后端错误
  const origFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({ error: '库被锁住了' }) })
    let err = null
    try { await T.writeJson('/x', { a: 1 }) } catch (e) { err = e }
    ok(!!err && /库被锁住了/.test(err.message), 'writeJson throws backend error on !ok: ' + (err && err.message))
    globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => { throw new Error('no body') } })
    err = null
    try { await T.writeJson('/x', {}) } catch (e) { err = e }
    ok(!!err && /503/.test(err.message), 'writeJson throws status when body not json: ' + (err && err.message))
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, id: 7 }) })
    const j = await T.writeJson('/x', {})
    ok(j && j.id === 7, 'writeJson returns json on ok')
  } finally { globalThis.fetch = origFetch }
  const SRC = readFileSync(join(HERE, '..', 'client.js'), 'utf8')
  ok(!/const act = async[\s\S]{0,200}?await fetch\(/.test(SRC) && !/const note = async[\s\S]{0,200}?await fetch\(/.test(SRC) && !/const cat = async[\s\S]{0,200}?await fetch\(/.test(SRC), 'act/note/cat no longer bypass r.ok via bare fetch')
  ok(/isTyping\(el\) \{ return isTypingTarget\(el\) \}/.test(SRC), 'keyboard handler uses isTypingTarget (BUTTON/SELECT excluded)')
}

// ── M1：取消星标写审计（同事务）+ 审计写不成整批回滚（fail-closed）──
{
  const dbPath = join(TMP, 'm1.db')
  const db = mkDb(dbPath)
  db.prepare("INSERT INTO repo_facts(repo_id,full_name,category,value_level,source,revision_hash,starred) VALUES(1,'a/keep','工具','undecided','gh','h',1)").run()
  db.prepare("INSERT INTO repo_facts(repo_id,full_name,category,value_level,source,revision_hash,starred) VALUES(2,'b/gone','工具','undecided','gh','h',1)").run()
  db.close()
  const con = new DatabaseSync(dbPath)
  const r = SF.markUnstarred(con, [1], '2026-12-26T05:00:00Z')
  ok(r.ok === true && r.unstarred === 1 && r.ids[0] === 2, 'markUnstarred marks 1')
  const row = con.prepare("SELECT starred, unstared_at FROM repo_facts WHERE repo_id=2").get()
  ok(row.starred === 0 && row.unstared_at === '2026-12-26T05:00:00Z', 'starred=0 with unstared_at')
  const au = con.prepare("SELECT id,field,repo_id,value,op,batch_id,before_json,after_json FROM panel_edit_audit WHERE op='unstar'").all()
  ok(au.length === 1 && au[0].repo_id === 2 && au[0].field === 'starred' && au[0].before_json === '1' && au[0].after_json === '0', 'unstar audit row written in same tx: ' + JSON.stringify(au))
  ok(!!au[0].batch_id && String(au[0].batch_id).startsWith('u'), 'unstar audit carries batch id')
  // 撤销入口不能撤 unstar，默认撤销也不能挑到它
  let undoErr = null
  try { EDIT.undo(con, { audit_id: au[0].id }) } catch (e) { undoErr = e }
  ok(!!undoErr && undoErr.code === 2 && /不能从面板撤销/.test(undoErr.message), 'undo rejects unstar audit: ' + (undoErr && undoErr.message))
  con.close()

  // fail-closed：审计写不进去 → 整批回滚，starred 保持 1
  const dbPath2 = join(TMP, 'm1b.db')
  const db2 = mkDb(dbPath2)
  db2.prepare("INSERT INTO repo_facts(repo_id,full_name,category,value_level,source,revision_hash,starred) VALUES(3,'c/gone','工具','undecided','gh','h',1)").run()
  db2.exec("CREATE TRIGGER block_audit BEFORE INSERT ON panel_edit_audit BEGIN SELECT RAISE(ABORT,'audit blocked'); END;")
  db2.close()
  const con2 = new DatabaseSync(dbPath2)
  const r2 = SF.markUnstarred(con2, [], '2026-12-26T05:01:00Z')
  ok(r2.ok === false && r2.unstarred === 0, 'markUnstarred fails when audit insert blocked: ' + JSON.stringify(r2))
  const still = con2.prepare('SELECT starred FROM repo_facts WHERE repo_id=3').get()
  ok(still.starred === 1, 'fail-closed rollback keeps starred=1 (got ' + still.starred + ')')
  con2.close()

  // reconcileAnon 同走审计
  const dbPath3 = join(TMP, 'm1c.db')
  const db3 = mkDb(dbPath3)
  db3.prepare("INSERT INTO repo_facts(repo_id,full_name,category,value_level,source,revision_hash,starred) VALUES(4,'d/gone','工具','undecided','gh','h',1)").run()
  db3.close()
  const con3 = new DatabaseSync(dbPath3)
  const fakeFetch = async () => ({ ok: true, status: 200, json: async () => ({ private: false }) })
  const r3 = await SF.reconcileAnon(con3, [], { fetchImpl: fakeFetch, takenAt: '2026-12-26T05:02:00Z', limit: 5 })
  ok(r3.ok === true && r3.unstarred === 1, 'reconcileAnon marks 1')
  const au3 = con3.prepare("SELECT COUNT(*) AS n FROM panel_edit_audit WHERE op='unstar' AND repo_id=4").get()
  ok(au3.n === 1, 'reconcileAnon writes unstar audit')
  con3.close()
}

// ── M2：指定 audit_id 也过 24h 窗口与「之后同字段有新改动」检查 ──
{
  const dbPath = join(TMP, 'm2.db')
  const db = mkDb(dbPath)
  db.prepare("INSERT INTO repo_facts(repo_id,full_name,category,value_level,source,revision_hash) VALUES(10,'e/ten','工具','undecided','gh','h')").run()
  db.close()
  const con = new DatabaseSync(dbPath)
  EDIT.setField(con, { repo_id: 10, field: 'category', value: '学习', actor: 't' })
  const first = con.prepare('SELECT id FROM panel_edit_audit ORDER BY id DESC LIMIT 1').get()
  // 24h 内可撤
  const u1 = EDIT.undo(con, { audit_id: first.id, actor: 't' })
  ok(u1.ok === true && con.prepare('SELECT category FROM repo_facts WHERE repo_id=10').get().category === '工具', 'undo within window works')
  // 造一条 25 小时前的旧审计，指定 audit_id 也必须拒
  EDIT.setField(con, { repo_id: 10, field: 'category', value: '工具', actor: 't' })
  const second = con.prepare('SELECT id FROM panel_edit_audit ORDER BY id DESC LIMIT 1').get()
  con.prepare("UPDATE panel_edit_audit SET ts=datetime('now','-25 hours') WHERE id=?").run(second.id)
  let e1 = null
  try { EDIT.undo(con, { audit_id: second.id }) } catch (e) { e1 = e }
  ok(!!e1 && e1.code === 4 && /撤销窗口/.test(e1.message), 'undo by audit_id rejects beyond 24h window: ' + (e1 && e1.message))
  ok(con.prepare('SELECT category FROM repo_facts WHERE repo_id=10').get().category === '工具', 'rejected old undo leaves data untouched')
  // 之后同字段又被改过 → 拒
  EDIT.setField(con, { repo_id: 10, field: 'category', value: '插件', actor: 't' })
  const third = con.prepare('SELECT id FROM panel_edit_audit ORDER BY id DESC LIMIT 1').get()
  EDIT.setField(con, { repo_id: 10, field: 'category', value: 'MCP', actor: 't' })
  let e2 = null
  try { EDIT.undo(con, { audit_id: third.id }) } catch (e) { e2 = e }
  ok(!!e2 && e2.code === 4 && /又有新改动/.test(e2.message), 'undo rejects when same field edited later: ' + (e2 && e2.message))
  ok(con.prepare('SELECT category FROM repo_facts WHERE repo_id=10').get().category === 'MCP', 'later edit preserved')
  // 不同字段的后续改动不阻塞
  EDIT.setField(con, { repo_id: 10, field: 'note', value: 'n1', actor: 't' })
  const noteAudit = con.prepare('SELECT id FROM panel_edit_audit ORDER BY id DESC LIMIT 1').get()
  EDIT.setField(con, { repo_id: 10, field: 'value', value: 'high', actor: 't' })
  const u2 = EDIT.undo(con, { audit_id: noteAudit.id })
  ok(u2.ok === true && con.prepare('SELECT user_note FROM repo_facts WHERE repo_id=10').get().user_note === null, 'undo note unaffected by later value edit')
  con.close()
}

// ── M7：缺库自动按 schema 建空库；已存在库一字节不动；状态根派生 vault ──
{
  const newPath = join(TMP, 'fresh-root', 'd8-star', 'star_ledger.db')
  ok(!existsSync(newPath), 'precondition: db missing')
  const vm = readPanelData(newPath)
  ok(existsSync(newPath), 'M7 ensureDb creates missing db')
  ok(vm.schema === 11 && vm.total === 0 && Array.isArray(vm.groups), 'fresh db has schema 11 and 0 repos: schema=' + vm.schema + ' total=' + vm.total)
  const before = sha(newPath)
  const vm2 = readPanelData(newPath)
  ok(sha(newPath) === before && vm2.total === 0, 'existing db untouched by second read')
  ok(stateRootOf(newPath) === dirname(newPath), 'M8 stateRootOf = dirname(resolveDbPath)')
  ok(SEAL.defaultVaultPath() === join(dirname(newPath), 'secret.vault'), 'M8 vault path derived from state root: ' + SEAL.defaultVaultPath())
  ok(resolveDbPath(newPath) === newPath, 'explicit db path wins')
}

// ── README 口径对齐（D3）──
{
  const README = readFileSync(join(HERE, '..', 'README.md'), 'utf8')
  ok(/schema\s*\*\*v11\*\*/.test(README), 'README says schema v11')
  ok(!/schema\s*\*\*v9\*\*/.test(README), 'README no longer says v9')
  ok(!/15 套件/.test(README), 'README no longer claims 15 suites')
  const RUNALL = readFileSync(join(HERE, 'run-all.mjs'), 'utf8')
  const suiteCount = (RUNALL.match(/^  \['/gm) || []).length
  ok(new RegExp(suiteCount + ' 套件').test(README), 'README suite count aligned to ' + suiteCount)
  ok(/migrate\.py/.test(README) && /根目录/.test(README), 'README documents migrate.py in package')
  ok(!/四个可调项/.test(README), 'README no longer claims four editable knobs')
}

try { rmSync(TMP, { recursive: true, force: true }) } catch (_) {}
console.log((fail ? 'FAIL' : 'PASS') + ' d8-25-d3-check ' + pass + '/' + (pass + fail))
process.exit(fail ? 1 : 0)
