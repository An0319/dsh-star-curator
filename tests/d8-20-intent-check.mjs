/**
 * D8-20-2 验收：意图字段 intent（「我打算拿它做什么」）
 *   node tests/d8-20-intent-check.mjs [--holdout] [--json]
 *
 * 为什么单独一格：129 条备注全是「做什么：…」这种客观描述，没有一行写"我为什么要收它"。
 * 没有意图就没有判断依据，复核永远推不动。所以这一格补的不是"又一个字段"，是判断的落点。
 */
import { DatabaseSync } from 'node:sqlite'
import { readFileSync, mkdtempSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { schemaSql } from './paths.mjs'
import { setField, undo, lastUndoable, INTENT_MAX } from '../lib/edit.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const holdout = process.argv.includes('--holdout')
const jsonOut = process.argv.includes('--json')
const store = []
function check(name, fn) {
  try { fn(); store.push({ name, ok: true }) } catch (e) { store.push({ name, ok: false, error: (e && e.message) || String(e) }) }
}
function eq(a, b, l) { if (a !== b) throw new Error((l || 'value') + ': 期望 ' + JSON.stringify(b) + '，实际 ' + JSON.stringify(a)) }
function ok(v, l) { if (!v) throw new Error(l || '断言失败') }
function has(s, frag, l) { if (!String(s == null ? '' : s).includes(frag)) throw new Error((l || 'text') + ': 缺 ' + JSON.stringify(frag) + '，实际 ' + JSON.stringify(s)) }

function __undoOnce(db) {
  const t = lastUndoable(db)
  if (!t) throw new Error('没有可撤销的写')
  return undo(db, { audit_id: t.id })
}

function mkDb() {
  const dir = mkdtempSync(join(tmpdir(), 'd8-intent-'))
  const p = join(dir, 'l.db')
  const db = new DatabaseSync(p)
  db.exec(schemaSql())
  db.exec("INSERT INTO repo_facts(repo_id,full_name) VALUES(1,'a/one'),(2,'a/two')")
  return { db, path: p }
}

function main() {
  // —— A. 结构：列在、版本在
  check('schema 有 intent 列', () => {
    const { db } = mkDb()
    const cols = db.prepare('PRAGMA table_info(repo_facts)').all().map((r) => r.name)
    ok(cols.includes('intent'), '缺 intent 列：' + cols.join(','))
    db.close()
  })
  check('schema_version = 14（v14 加 focus；v0.4.21 起底座 v13）', () => {
    const { db } = mkDb()
    eq(db.prepare('SELECT version FROM schema_version').get().version, 14)
    db.close()
  })
  {
    const pyPath = join(HERE, '..', '..', 'D8 星策', 'migrate.py')
    if (existsSync(pyPath)) {
      check('migrate.py 已登记 v9→v10→v11→v12→v13→v14 且 REQUIRED_VERSION=14', () => {
        const py = readFileSync(pyPath, 'utf8')
        has(py, 'MIGRATIONS[9]')
        has(py, "ADD COLUMN intent TEXT")
        has(py, 'REQUIRED_VERSION = 14')
        has(py, 'MIGRATIONS[10] = _m10_to_11')
        has(py, 'MIGRATIONS[11] = _m11_to_12')
        has(py, 'MIGRATIONS[12] = _m12_to_13')
        has(py, 'ADD COLUMN archived INTEGER NOT NULL DEFAULT 0')
        has(py, 'MIGRATIONS[13] = _m13_to_14')
        has(py, 'ADD COLUMN focus INTEGER NOT NULL DEFAULT 0')
      })
    } else {
      console.log('SKIP migrate.py 已登记 v9→v10→v11（工作区脚本 migrate.py 不在本仓）')
    }
  }

  // —— B. 写：能存、能清、超长拒绝
  check('写入意图', () => {
    const { db } = mkDb()
    setField(db, { repo_id: 1, field: 'intent', value: 'OmniNexus 的检索层' })
    eq(db.prepare('SELECT intent FROM repo_facts WHERE repo_id=1').get().intent, 'OmniNexus 的检索层')
    db.close()
  })
  check('清空意图 → NULL（不是空串）', () => {
    const { db } = mkDb()
    setField(db, { repo_id: 1, field: 'intent', value: 'x' })
    setField(db, { repo_id: 1, field: 'intent', value: '   ' })
    eq(db.prepare('SELECT intent FROM repo_facts WHERE repo_id=1').get().intent, null)
    db.close()
  })
  check('超过 ' + INTENT_MAX + ' 字被拒（code 2）', () => {
    const { db } = mkDb()
    let threw = null
    try { setField(db, { repo_id: 1, field: 'intent', value: 'x'.repeat(INTENT_MAX + 1) }) } catch (e) { threw = e }
    ok(threw, '超长没被拒')
    eq(threw.code, 2)
    db.close()
  })
  check('控制字符被清掉（不给界面塞换行）', () => {
    const { db } = mkDb()
    setField(db, { repo_id: 1, field: 'intent', value: '用在\n检索\t层' })
    const v = db.prepare('SELECT intent FROM repo_facts WHERE repo_id=1').get().intent
    ok(!/[\n\t]/.test(v), '控制字符残留：' + JSON.stringify(v))
    db.close()
  })

  // —— C. 可撤销（走 7-A 审计，填错能撤）
  check('意图可撤销：撤销后回到上一条值', () => {
    const { db } = mkDb()
    setField(db, { repo_id: 2, field: 'intent', value: '第一版' })
    setField(db, { repo_id: 2, field: 'intent', value: '第二版' })
    __undoOnce(db)
    eq(db.prepare('SELECT intent FROM repo_facts WHERE repo_id=2').get().intent, '第一版')
    db.close()
  })
  check('撤销留审计行（before/after 都在）', () => {
    const { db } = mkDb()
    setField(db, { repo_id: 2, field: 'intent', value: '甲' })
    setField(db, { repo_id: 2, field: 'intent', value: '乙' })
    __undoOnce(db)
    const rows = db.prepare("SELECT op,field,before_json,after_json FROM panel_edit_audit ORDER BY id").all()
    ok(rows.some((r) => r.op === 'undo'), '没有 undo 审计行')
    ok(rows.some((r) => r.op === 'intent' && r.after_json === '"乙"'), '意图写入未入审计')
    db.close()
  })
  check('不影响备注与分类（三列各走各的）', () => {
    const { db } = mkDb()
    setField(db, { repo_id: 1, field: 'note', value: '备注内容' })
    setField(db, { repo_id: 1, field: 'intent', value: '意图内容' })
    setField(db, { repo_id: 1, field: 'category', value: '工具' })
    const r = db.prepare('SELECT user_note,category,intent FROM repo_facts WHERE repo_id=1').get()
    eq(r.user_note, '备注内容')
    eq(r.category, '工具')
    eq(r.intent, '意图内容')
    db.close()
  })

  // —— D. 契约接线
  check('宿主有 /intent 路由', () => {
    const src = readFileSync(join(HERE, '..', 'lib', 'index.mjs'), 'utf8')
    has(src, '/dsh-star-curator/intent')
  })
  check('/list 的查询带 intent（界面才拿得到）', () => {
    const src = readFileSync(join(HERE, '..', 'lib', 'index.mjs'), 'utf8')
    has(src, 'user_note,intent')
  })
  check('旧库降级路径保留（无 intent 列也能开）', () => {
    const src = readFileSync(join(HERE, '..', 'lib', 'index.mjs'), 'utf8')
    has(src, '{ intent: null }')
  })
  check('前端有输入上限 30（与后端一致）', () => {
    const src = readFileSync(join(HERE, '..', 'client.js'), 'utf8')
    has(src, 'maxLength: 30')
  })
  check('刷新只写客观字段，不碰 intent（回归）', () => {
    const src = readFileSync(join(HERE, '..', 'lib', 'star_fetch.mjs'), 'utf8')
    ok(!/UPDATE repo_facts SET[\s\S]{0,200}intent/.test(src), '刷新语句里出现了 intent，会覆盖人工意图')
  })

  // —— E. holdout：极端形状
  if (holdout) {
    check('HO：UTF-8 中文边界（30 个汉字刚好收下）', () => {
      const { db } = mkDb()
      const v = '用'.repeat(INTENT_MAX)
      setField(db, { repo_id: 1, field: 'intent', value: v })
      eq(db.prepare('SELECT intent FROM repo_facts WHERE repo_id=1').get().intent, v)
      db.close()
    })
    check('HO：不可见字符（零宽空格）不塞进库', () => {
      const { db } = mkDb()
      setField(db, { repo_id: 1, field: 'intent', value: '\u200b\u200b' })
      const v = db.prepare('SELECT intent FROM repo_facts WHERE repo_id=1').get().intent
      ok(v == null || v.trim() === '', '零宽字符被当成内容存了：' + JSON.stringify(v))
      db.close()
    })
  }

  const failed = store.filter((x) => !x.ok)
  const passed = store.length - failed.length
  if (jsonOut) console.log(JSON.stringify({ total: store.length, passed, failed: failed.length, store }, null, 2))
  else {
    for (const x of store) console.log((x.ok ? '  ok   ' : '  FAIL ') + x.name + (x.ok ? '' : ' → ' + x.error))
    console.log('\n== D8-20-2 意图字段 · ' + (holdout ? 'HOLDOUT ' : 'DEV ') + passed + '/' + store.length + ' 通过 ==')
    if (failed.length) console.log('失败项：\n' + failed.map((f) => ' - ' + f.name + ' → ' + f.error).join('\n'))
  }
  process.exit(failed.length ? 1 : 0)
}

main()
