/**
 * v0.4.21 方案 11 第一批：CSV 二次导入（导出带 repo_id → 预览 → 每条冲突自己选 → 单事务+审计+写前备份 → 7 天内整批撤销）。
 * 全临时库 / 假路由，不联网不碰真库。
 *
 * 覆盖：
 *  A. 解析与预览：引号/转义/注释/BOM/CRLF、repo_id 优先、full_name 兜底、空值不动、__CLEAR__、非法行、预览一行不写
 *  B. 写入：缺选择拒收、跳过/覆盖/保留两者、备份失败不写、幂等、审计 op=import、标签并集上限、常规撤销不碰导入行
 *  C. 整批撤销：7 天内恢复、超 7 天拒、撤销两次拒、之后被改过的字段跳过
 *  D. 路由：preview / apply / undo 往返、写前备份文件生成且只留 3 份、错误码 400
 *  E. 界面与契约：toCsv 带 repo_id + `|`、导入弹窗四选一（无默认）、FEATURE_CONTRACT 登记
 */
import { EventEmitter } from 'node:events'
import { readFileSync, existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'

const HERE = dirname(fileURLToPath(import.meta.url))
const TMP = mkdtempSync(join(tmpdir(), 'd8imp-'))
process.env.D8_STAR_DIR = TMP
const { schemaPath } = await import(pathToFileURL(join(HERE, 'paths.mjs')).href)
const SCHEMA = readFileSync(schemaPath(), 'utf8')
const CI = await import(pathToFileURL(join(HERE, '..', 'lib', 'csv_import.mjs')).href)
const EDIT = await import(pathToFileURL(join(HERE, '..', 'lib', 'edit.mjs')).href)
const { apply } = await import(pathToFileURL(join(HERE, '..', 'lib', 'index.mjs')).href)
const SRC = readFileSync(join(HERE, '..', 'client.js'), 'utf8')

let pass = 0, fail = 0
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m) } }
const eq = (a, b, m) => ok(a === b, m + '（期望 ' + JSON.stringify(b) + ' 实际 ' + JSON.stringify(a) + '）')
const has = (s, sub, m) => ok(String(s == null ? '' : s).includes(sub), m + '：缺 ' + JSON.stringify(sub))

function newDb(name) {
  const p = join(TMP, name)
  if (existsSync(p)) { for (const x of [p, p + '-wal', p + '-shm']) { try { require_unlink(x) } catch (_) {} } }
  const db = new DatabaseSync(p)
  db.exec(SCHEMA)
  seed(db)
  return { db, path: p }
}
import { unlinkSync } from 'node:fs'
function require_unlink(p) { try { unlinkSync(p) } catch (_) {} }

function seed(db) {
  const rf = db.prepare("INSERT INTO repo_facts(repo_id,full_name,category,value_level,source,revision_hash,description,user_note,starred) VALUES(?,?,?,?,?,?,?,?,1)")
  rf.run(1, 'a/one', '工具', 'high', 'gh', 'h1', 'one desc', '旧备注')
  rf.run(2, 'b/two', '待评定', 'undecided', 'gh', 'h2', 'two desc', null)
  rf.run(3, 'c/three', '学习', 'low', 'gh', 'h3', null, 'keep me')
  db.prepare("INSERT INTO repo_reviews(repo_id,review,review_status) VALUES(1,NULL,'confirmed'),(2,NULL,'pending'),(3,NULL,'pending')").run()
  db.prepare("INSERT INTO repo_tags(repo_id,tag,source) VALUES(3,'x','user'),(3,'y','user')").run()
}

const AUDIT_N = (db) => db.prepare('SELECT COUNT(*) AS n FROM panel_edit_audit').get().n
const TAGS_OF = (db, rid) => db.prepare('SELECT tag,source FROM repo_tags WHERE repo_id=? ORDER BY tag').all(rid)

// ── A. 解析与预览 ──
{
  // 解析：BOM、注释、引号内逗号/换行、"" 转义、CRLF
  const text = '\uFEFF# 这是注释行\r\nrepo_id,full_name,user_note\r\n1,"a/one","第一行\r\n第二行，带逗号 ""引号"""\r\n'
  const p = CI.parseCsv(text)
  ok(p.ok === true, 'A1 解析成功')
  eq(p.rows.length, 1, 'A2 注释行不算数据')
  eq(p.rows[0].values.repo_id, '1', 'A3 repo_id 读出')
  eq(p.rows[0].values.user_note, '第一行\r\n第二行，带逗号 "引号"', 'A4 引号/换行/转义还原')
  const bad = CI.parseCsv('repo_id,full_name\n1,"没闭合\n')
  ok(bad.ok === false && /引号没闭合/.test(bad.error), 'A5 引号没闭合 → 整文件拒收：' + bad.error)
  const noKey = CI.parseCsv('category,tags\n工具,a|b\n')
  ok(noKey.ok === false && /缺 repo_id 和 full_name/.test(noKey.error), 'A6 缺定位列 → 拒收')
  const empty = CI.parseCsv('   \n')
  ok(empty.ok === false, 'A7 空文件拒收')

  // 预览：一行不写
  const { db, path } = newDb('a.db')
  const csv = [
    'repo_id,full_name,category,value_level,status,tags,stars,language,description,user_note,unknown_col',
    '1,a/one,学习,mid,confirmed,go|web,999,Go,desc,"新""备注",zzz',
    '2,b/two,工具,low,confirmed,agent framework|mcp,,,,,',
    '3,c/three,,,,,,,,,',
    '9,ghost/repo,工具,,,,,,,,',
  ].join('\n')
  const plan = CI.planImport(db, csv)
  eq(plan.summary.total, 4, 'A8 总行数 4')
  eq(plan.summary.matched, 3, 'A9 对上 3 个仓库')
  eq(plan.summary.unchanged_rows, 1, 'A10 没变化 1 行（repo 3 空值不动）')
  eq(plan.summary.unmatched, 1, 'A11 未匹配 1 行（repo 9）')
  eq(plan.summary.invalid, 0, 'A12 无非法行')
  // repo1：分类/价值级/备注是冲突（库里已有值且不同）；状态相同；标签库里空 → 补空
  const ck = plan.conflicts.map((c) => c.key).sort()
  eq(JSON.stringify(ck), JSON.stringify(['1:category', '1:user_note', '1:value_level']), 'A13 冲突只有 3 项（状态相同不算、标签补空不算）')
  const noteC = plan.conflicts.find((c) => c.key === '1:user_note')
  ok(noteC.current === '旧备注' && noteC.incoming === '新"备注' && noteC.mergeable === true, 'A14 备注冲突带库里/文件值与可合并标记')
  ok(plan.conflicts.find((c) => c.key === '1:category').mergeable === false, 'A15 分类不可「保留两者」')
  eq(plan.summary.conflict_repos, 1, 'A16 冲突涉及 1 个仓')
  // 补空：repo1 标签 1 项 + repo2 分类/价值级/状态/标签 4 项 = 5
  eq(plan.summary.fill_fields, 5, 'A17 直接补空 5 项')
  const fillTags2 = plan.fills.find((f) => f.repo_id === 2 && f.field === 'tags')
  eq(JSON.stringify(fillTags2.incoming), JSON.stringify(['agent framework', 'mcp']), 'A18 标签按 | 切，带空格的标签完整保留')
  eq(AUDIT_N(db), 0, 'A19 预览一行不写（审计 0 条）')
  eq(db.prepare('SELECT category FROM repo_facts WHERE repo_id=1').get().category, '工具', 'A20 预览不改库')
  db.close()

  // full_name 兜底（不分大小写）；空格分隔标签也认；__CLEAR__ 清空；非法行逐条报原因
  const d2 = newDb('a2.db')
  const p2 = CI.planImport(d2.db, 'full_name,category,tags,user_note\nA/ONE,学习,go web,__CLEAR__\n')
  ok(p2.summary.matched === 1, 'A21 没有 repo_id 时按 full_name 兜底（大小写不敏感）')
  ok(p2.fills.some((f) => f.repo_id === 1 && f.field === 'tags' && JSON.stringify(f.incoming) === JSON.stringify(['go', 'web'])), 'A22 标签用空格分隔也认（库里没标签 → 直接补空）')
  ok(p2.conflicts.some((c) => c.key === '1:user_note' && c.incoming === null), 'A23 __CLEAR__ → 备注清空（null）')
  const p3 = CI.planImport(d2.db, 'repo_id,category,value_level,status,tags\n1,不存在,超神,maybe,a|b|c|d|e|f|g|h|i\n2,工具,,,a|b\n,工具,,,\n0,工具,,,\n')
  ok(p3.summary.invalid === 3, 'A24 非法行 3 条（坏分类/坏枚举/标签太多、缺定位、repo_id 非正整数）')
  const r1 = p3.invalid.find((x) => x.line === 2)
  ok(r1 && /分类不认识/.test(r1.reason) && /价值级不认识/.test(r1.reason) && /评定状态不认识/.test(r1.reason) && /标签太多/.test(r1.reason), 'A25 同一行多个问题一次列全：' + (r1 && r1.reason))
  const r2 = p3.invalid.find((x) => x.line === 4)
  ok(r2 && /缺 repo_id 和 full_name/.test(r2.reason), 'A26 空定位行报「缺 repo_id 和 full_name」')
  const r0 = p3.invalid.find((x) => x.line === 5)
  ok(r0 && /repo_id 不是正整数/.test(r0.reason), 'A26b repo_id=0 报「不是正整数」：' + (r0 && r0.reason))
  ok(p3.fills.some((f) => f.repo_id === 2 && f.field === 'category'), 'A27 坏行不影响其他行')
  d2.db.close()
}

// ── B. 写入 ──
{
  const { db } = newDb('b.db')
  const csv = 'repo_id,full_name,category,value_level,status,tags,user_note\n1,a/one,学习,mid,confirmed,go|web,新备注\n2,b/two,工具,low,confirmed,agent framework|mcp,\n'
  // 缺选择 → 整批拒
  let err = null
  try { CI.applyImport(db, { csv, decisions: { '1:category': 'skip' } }) } catch (e) { err = e }
  ok(err && err.code === 2 && /冲突没选/.test(err.message), 'B1 有冲突没选 → 400 整批拒：' + (err && err.message))
  eq(AUDIT_N(db), 0, 'B2 拒收时零写入')

  // 跳过 / 覆盖 / 保留两者
  let backupCalled = 0
  const res = CI.applyImport(db, {
    csv,
    decisions: { '1:category': 'skip', '1:value_level': 'overwrite', '1:user_note': 'merge' },
    actor: '导入测试',
    backup: () => { backupCalled++; return { ok: true, path: 'x.bak' } },
  })
  ok(res.ok === true && res.noop === false, 'B3 导入成功')
  eq(backupCalled, 1, 'B4 写前备份被调用一次')
  eq(res.changed_rows, 2, 'B5 改了 2 个仓')
  eq(res.changed_fields, 7, 'B6 共写 7 项字段（补空 5 + 覆盖 1 + 合并 1）')
  eq(res.skipped_conflicts, 1, 'B7 跳过 1 项冲突')
  ok(typeof res.batch_id === 'string' && res.batch_id.length > 4, 'B8 返回 batch_id')
  const r1 = db.prepare('SELECT category,value_level,user_note FROM repo_facts WHERE repo_id=1').get()
  eq(r1.category, '工具', 'B9 选跳过 → 分类保持库里值')
  eq(r1.value_level, 'mid', 'B10 选覆盖 → 价值级被改成文件值')
  ok(r1.user_note.indexOf('旧备注') === 0 && r1.user_note.indexOf('--- ') > 0 && /新备注$/.test(r1.user_note), 'B11 选保留两者 → 旧备注 + 日期分隔线 + 新备注：' + JSON.stringify(r1.user_note))
  const t1 = TAGS_OF(db, 1)
  eq(JSON.stringify(t1.map((x) => x.tag)), JSON.stringify(['go', 'web']), 'B12 补空标签写入')
  ok(t1.every((x) => x.source === 'import'), 'B13 导入标签 source=import')
  const r2 = db.prepare('SELECT category,value_level FROM repo_facts WHERE repo_id=2').get()
  ok(r2.category === '工具' && r2.value_level === 'low', 'B14 补空字段写入')
  eq(db.prepare('SELECT review_status FROM repo_reviews WHERE repo_id=2').get().review_status, 'confirmed', 'B15 补空状态写入')
  eq(JSON.stringify(TAGS_OF(db, 2).map((x) => x.tag)), JSON.stringify(['agent framework', 'mcp']), 'B16 空格标签写全')
  eq(AUDIT_N(db), 7, 'B17 7 条审计 op=import')
  const aud = db.prepare("SELECT * FROM panel_edit_audit WHERE op='import' AND repo_id=1 AND field='user_note'").get()
  ok(aud && aud.batch_id === res.batch_id && aud.actor === '导入测试' && /旧备注/.test(aud.before_json) && /新备注/.test(aud.after_json), 'B18 审计带 before/after 快照、batch_id、actor')
  db.close()

  // 备份失败 → 整批不写
  const d2 = newDb('b2.db')
  let e2 = null
  try { CI.applyImport(d2.db, { csv: 'repo_id,category\n2,工具\n', decisions: {}, backup: () => ({ ok: false, error: '磁盘满' }) }) } catch (e) { e2 = e }
  ok(e2 && e2.code === 3 && /备份失败/.test(e2.message), 'B19 备份失败 → 拒写：' + (e2 && e2.message))
  eq(d2.db.prepare('SELECT category FROM repo_facts WHERE repo_id=2').get().category, '待评定', 'B20 备份失败时库不变')
  eq(AUDIT_N(d2.db), 0, 'B21 备份失败时无审计')
  // 幂等：同一文件再导 → 0 变更、不再备份、不写审计
  let bk = 0
  const one = CI.applyImport(d2.db, { csv: 'repo_id,category\n2,工具\n', decisions: {}, backup: () => { bk++; return { ok: true } } })
  ok(one.changed_rows === 1 && bk === 1, 'B22 首次导入改 1 个仓')
  const two = CI.applyImport(d2.db, { csv: 'repo_id,category\n2,工具\n', decisions: {}, backup: () => { bk++; return { ok: true } } })
  ok(two.noop === true && two.batch_id === null && bk === 1, 'B23 同一文件再导 → 0 变更（幂等，不备份）')
  eq(AUDIT_N(d2.db), 1, 'B24 幂等不新增审计')
  // 标签并集上限 8：库里 6 个 + 文件 4 个（含 2 个新的）→ 并集截到 8
  const d3 = newDb('b3.db')
  d3.db.prepare("DELETE FROM repo_tags WHERE repo_id=3").run()
  for (const t of ['t1', 't2', 't3', 't4', 't5', 't6']) d3.db.prepare("INSERT INTO repo_tags(repo_id,tag,source) VALUES(3,?,'user')").run(t)
  const m = CI.applyImport(d3.db, { csv: 'repo_id,tags\n3,t6|t7|t8|t9\n', decisions: { '3:tags': 'merge' }, backup: () => ({ ok: true }) })
  eq(JSON.stringify(TAGS_OF(d3.db, 3).map((x) => x.tag)), JSON.stringify(['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8']), 'B25 保留两者 = 并集且 ≤8（多的截掉）')
  // __CLEAR__ 覆盖：标签清空 / 备注清空
  CI.applyImport(d3.db, { csv: 'repo_id,tags,user_note\n3,__CLEAR__,__CLEAR__\n', decisions: { '3:tags': 'overwrite', '3:user_note': 'overwrite' }, backup: () => ({ ok: true }) })
  eq(TAGS_OF(d3.db, 3).length, 0, 'B26 __CLEAR__ 覆盖 → 标签清空')
  eq(d3.db.prepare('SELECT user_note FROM repo_facts WHERE repo_id=3').get().user_note, null, 'B27 __CLEAR__ 覆盖 → 备注清空')
  d3.db.close()

  // 常规撤销不碰导入行
  const d4 = newDb('b4.db')
  const imp = CI.applyImport(d4.db, { csv: 'repo_id,category\n2,工具\n', decisions: {}, backup: () => ({ ok: true }) })
  eq(EDIT.lastUndoable(d4.db), null, 'B28 导入之后 lastUndoable 为空（导入整批走 /import/undo）')
  const impRow = d4.db.prepare("SELECT id FROM panel_edit_audit WHERE op='import' LIMIT 1").get()
  let e3 = null
  try { EDIT.undo(d4.db, { audit_id: impRow.id }) } catch (e) { e3 = e }
  ok(e3 && /CSV 导入/.test(e3.message), 'B29 常规撤销指定导入审计行 → 明确拒绝：' + (e3 && e3.message))
  // 导入后再做一次普通修改：普通撤销能正常撤那一次，且之后整批撤销会跳过被改过的字段
  EDIT.setField(d4.db, { repo_id: 2, field: 'category', value: 'MCP' })
  ok(EDIT.lastUndoable(d4.db) && EDIT.lastUndoable(d4.db).op === 'category', 'B30 导入后的普通修改仍可正常撤销')
  d4.db.close()
}

// ── C. 整批撤销 ──
{
  const { db } = newDb('c.db')
  const csv = 'repo_id,full_name,category,value_level,tags,user_note\n1,a/one,学习,mid,go|web,新备注\n2,b/two,工具,low,agent framework,\n'
  const res = CI.applyImport(db, { csv, decisions: { '1:category': 'overwrite', '1:value_level': 'overwrite', '1:user_note': 'overwrite', '1:tags': 'overwrite', '2:tags': 'overwrite' }, backup: () => ({ ok: true }) })
  const u = CI.undoImport(db, { batch_id: res.batch_id, actor: '撤销测试' })
  eq(u.count, 7, 'C1 撤销恢复 7 项')
  const r1 = db.prepare('SELECT category,value_level,user_note FROM repo_facts WHERE repo_id=1').get()
  ok(r1.category === '工具' && r1.value_level === 'high' && r1.user_note === '旧备注', 'C2 备注/分类/价值级恢复原值：' + JSON.stringify(r1))
  eq(TAGS_OF(db, 1).length, 0, 'C3 标签恢复为空')
  eq(TAGS_OF(db, 2).length, 0, 'C4 repo2 标签恢复为空')
  eq(db.prepare('SELECT review_status FROM repo_reviews WHERE repo_id=1').get().review_status, 'confirmed', 'C5 未改的字段保持原样')
  ok(db.prepare("SELECT COUNT(*) AS n FROM panel_edit_audit WHERE op='import_undo' AND batch_id=?").get(res.batch_id).n === 7, 'C6 撤销本身留 import_undo 审计')
  let e1 = null
  try { CI.undoImport(db, { batch_id: res.batch_id }) } catch (e) { e1 = e }
  ok(e1 && /已经撤销过/.test(e1.message), 'C7 同一批不能撤销两次：' + (e1 && e1.message))
  let e2 = null
  try { CI.undoImport(db, { batch_id: 'nope' }) } catch (e) { e2 = e }
  ok(e2 && e2.code === 1, 'C8 不存在的 batch_id → 404')
  db.close()

  // 超 7 天 → 拒
  const d2 = newDb('c2.db')
  const r2 = CI.applyImport(d2.db, { csv: 'repo_id,category\n2,工具\n', decisions: {}, backup: () => ({ ok: true }) })
  d2.db.prepare("UPDATE panel_edit_audit SET ts=datetime('now','-8 days') WHERE batch_id=?").run(r2.batch_id)
  let e3 = null
  try { CI.undoImport(d2.db, { batch_id: r2.batch_id }) } catch (e) { e3 = e }
  ok(e3 && e3.code === 4 && /超过 7 天/.test(e3.message), 'C9 超过 7 天不能整批撤销：' + (e3 && e3.message))
  eq(d2.db.prepare('SELECT category FROM repo_facts WHERE repo_id=2').get().category, '工具', 'C10 超窗撤销被拒后库不变')
  d2.db.close()

  // 之后同字段又被改过 → 跳过该字段，其他照撤
  const d3 = newDb('c3.db')
  const r3 = CI.applyImport(d3.db, { csv: 'repo_id,category,value_level\n2,工具,low\n', decisions: {}, backup: () => ({ ok: true }) })
  EDIT.setField(d3.db, { repo_id: 2, field: 'value', value: 'high' })
  const u3 = CI.undoImport(d3.db, { batch_id: r3.batch_id })
  ok(u3.count === 1 && u3.skipped.length === 1 && u3.skipped[0].field === 'value_level', 'C11 之后被改过的字段跳过并报告：' + JSON.stringify(u3.skipped))
  eq(d3.db.prepare('SELECT category,value_level FROM repo_facts WHERE repo_id=2').get().category, '待评定', 'C12 没被改过的字段照常恢复')
  eq(d3.db.prepare('SELECT value_level FROM repo_facts WHERE repo_id=2').get().value_level, 'high', 'C13 被改过的字段保持后来的值（不覆盖）')
  d3.db.close()
}

// ── D. 路由往返 + 写前备份 ──
function mkReq(method, body) { const r = new EventEmitter(); r.method = method; setImmediate(() => { if (body !== undefined) r.emit('data', Buffer.from(JSON.stringify(body))); r.emit('end') }); return r }
function mkRes() { return { status: 0, body: '', writeHead(s) { this.status = s; return this }, end(s) { this.body = s == null ? '' : String(s) } } }
{
  const dbPath = join(TMP, 'route.db')
  const db0 = new DatabaseSync(dbPath); db0.exec(SCHEMA); seed(db0); db0.close()
  // 预置 3 份旧备份 → 导入后再备份应只留最近 3 份（旧的最先被删）
  for (const s of ['20260101-000001', '20260101-000002', '20260101-000003']) writeFileSync(join(TMP, 'route.db.bak-' + s), 'old')
  const routes = new Map()
  const server = { register({ path, handler }) { routes.set(path, handler); return () => {} } }
  const disp = apply({ get: (n) => (n === 'webServer' ? server : null) }, { dbPath })
  async function post(p, body) {
    const h = routes.get(p); if (!h) throw new Error('route missing ' + p)
    const res = mkRes(); await h(mkReq('POST', body), res)
    let json = null; try { json = res.body ? JSON.parse(res.body) : null } catch (_) {}
    return { status: res.status, json }
  }
  const csv = 'repo_id,category,user_note\n1,学习,新备注\n2,工具,\n'
  const pv = await post('/dsh-star-curator/import/preview', { csv })
  ok(pv.status === 200 && pv.json.ok === true && pv.json.summary.conflict_fields === 2 && pv.json.summary.fill_fields === 1, 'D1 预览路由：冲突 2 + 补空 1：' + JSON.stringify(pv.json && pv.json.summary))
  const bad = await post('/dsh-star-curator/import/preview', { csv: 'repo_id,user_note\n1,"没闭合\n' })
  ok(bad.status === 400 && /引号没闭合/.test(bad.json.error), 'D2 坏 CSV → 400 带原因')
  const miss = await post('/dsh-star-curator/import/apply', { csv, decisions: {} })
  ok(miss.status === 400 && /冲突没选/.test(miss.json.error), 'D3 冲突没选 → 400')
  const ap = await post('/dsh-star-curator/import/apply', { csv, decisions: { '1:category': 'overwrite', '1:user_note': 'overwrite' } })
  ok(ap.status === 200 && ap.json.ok === true && ap.json.changed_rows === 2 && ap.json.batch_id, 'D4 应用路由成功：' + JSON.stringify(ap.json && { r: ap.json.changed_rows, f: ap.json.changed_fields }))
  ok(ap.json.backup && ap.json.backup.ok === true && /route\.db\.bak-/.test(ap.json.backup.path), 'D5 返回写前备份路径')
  ok(existsSync(ap.json.backup.path), 'D6 备份文件真的生成了')
  const baks = readdirSync(TMP).filter((f) => f.startsWith('route.db.bak-') && !/-(shm|wal)$/i.test(f))
  eq(baks.length, 3, 'D7 备份只留最近 3 份（旧的被清掉）')
  ok(baks.every((f) => f > '20260101-000003'), 'D8 留下的是最新的 3 份')
  const un = await post('/dsh-star-curator/import/undo', { batch_id: ap.json.batch_id })
  ok(un.status === 200 && un.json.ok === true && un.json.count === 3, 'D9 撤销路由恢复 3 项：' + JSON.stringify(un.json && { c: un.json.count }))
  const un2 = await post('/dsh-star-curator/import/undo', { batch_id: ap.json.batch_id })
  ok(un2.status === 400 && /已经撤销过/.test(un2.json.error), 'D10 二次撤销 → 400')
  const un3 = await post('/dsh-star-curator/import/undo', { batch_id: 'nope' })
  ok(un3.status === 404, 'D11 未知批次 → 404')
  try { disp && disp() } catch (_) {}
}

// ── E. 界面与契约 ──
{
  ok(/var head = \['repo_id', 'full_name', 'category'/.test(SRC), 'E1 导出表头第一列是 repo_id')
  ok(/\.join\('\|'\)/.test(SRC), 'E2 导出标签用 | 分隔')
  ok(SRC.includes("'导入 CSV'") && SRC.includes('function ImportDialog(props)'), 'E3 工具栏有「导入 CSV」按钮 + 弹窗组件')
  ok(SRC.includes('/dsh-star-curator/import/preview') && SRC.includes('/dsh-star-curator/import/apply') && SRC.includes('/dsh-star-curator/import/undo'), 'E4 前端调用三条导入路由')
  ok(SRC.includes('每条都要你选一个（没有默认）') && SRC.includes('全部跳过') && SRC.includes('全部覆盖') && SRC.includes('全部保留两者'), 'E5 弹窗：每条必选 + 全部应用三键')
  ok(!/冲突.*默认跳过|默认动作.*跳过/.test(SRC), 'E6 代码里不再有「冲突默认跳过」')
  ok(SRC.includes("id: 'stars.import'") && SRC.includes("front: 'ImportDialog'") && SRC.includes("test: 'd8-31-import-check'"), 'E7 契约登记 stars.import')
  ok(!SRC.includes('refresh_owned_repos.py'), 'E8 陈旧文案 refresh_owned_repos.py 已从界面清掉（B6）')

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
    useEffect() {}, useId() { return 'uid' },
    Component: class { constructor(p) { this.props = p || {} } setState() {} },
  }
  let cfg = null
  globalThis.window = { __ModuleLoader__: { load(c) { cfg = c } } }
  globalThis.document = { createElement: () => ({ setAttribute() {}, appendChild() {}, textContent: '' }), head: { appendChild() {} } }
  try {
    await import(pathToFileURL(join(HERE, '..', 'client.js')).href)
    const T = cfg.factory((n) => { if (n === 'react') return ReactStub; throw new Error('unexpected ' + n) }).__test
    ok(typeof T.ImportDialog === 'function', 'E9 __test 暴露 ImportDialog')
    ok(T.frontRegistry().ImportDialog === T.ImportDialog, 'E10 运行时自检注册表含 ImportDialog')
    ok(T.selfCheck().length === 0, 'E11 自检无缺失')
    const textOf = (node, acc = []) => {
      if (node == null) return acc
      if (typeof node === 'string' || typeof node === 'number') { acc.push(String(node)); return acc }
      if (Array.isArray(node)) { node.forEach((n) => textOf(n, acc)); return acc }
      ;(node.children || []).forEach((n) => textOf(n, acc))
      return acc
    }
    const findBtn = (node, label, acc = []) => {
      if (!node || typeof node !== 'object') return acc
      if (Array.isArray(node)) { node.forEach((n) => findBtn(n, label, acc)); return acc }
      if (node.type && node.type.name === 'Button' && textOf(node).join('').includes(label)) acc.push(node)
      ;(node.children || []).forEach((n) => findBtn(n, label, acc))
      return acc
    }
    const base = {
      stage: 'preview',
      decisions: {},
      plan: {
        summary: { total: 1, matched: 1, fill_fields: 0, conflict_fields: 1, conflict_repos: 1, unchanged_rows: 0, unmatched: 0, invalid: 0 },
        conflicts: [{ key: '1:user_note', repo_id: 1, full_name: 'a/one', field: 'user_note', label: '备注', current: '旧备注', incoming: '新备注', mergeable: true }],
        unmatched: [], invalid: [],
      },
    }
    const noop = { onClose() {}, onDecide() {}, onDecideAll() {}, onApply() {}, onUndo() {} }
    const d0 = T.ImportDialog(Object.assign({}, noop, { imp: base }))
    const t0 = textOf(d0).join('|')
    ok(/跳过/.test(t0) && /覆盖/.test(t0) && /保留两者/.test(t0) && /全部跳过/.test(t0) && /全部覆盖/.test(t0) && /全部保留两者/.test(t0), 'E12 冲突弹窗有四选一与全部应用：' + t0.slice(0, 200))
    ok(/每条都要你选一个（没有默认）/.test(t0) && /还有 1 项冲突没选/.test(t0), 'E13 没选时提示并显示还差几项')
    ok(/库里：旧备注/.test(t0) && /文件：新备注/.test(t0), 'E14 每条冲突展示库里值 vs 文件值')
    const startBtn0 = findBtn(d0, '开始导入')[0]
    ok(startBtn0 && startBtn0.props.disabled === true, 'E15 冲突没选完时「开始导入」不可点')
    const d1 = T.ImportDialog(Object.assign({}, noop, { imp: Object.assign({}, base, { decisions: { '1:user_note': 'overwrite' } }) }))
    const startBtn1 = findBtn(d1, '开始导入')[0]
    ok(startBtn1 && startBtn1.props.disabled === false, 'E16 全部选完后「开始导入」可点')
    const d2 = T.ImportDialog(Object.assign({}, noop, { imp: { stage: 'result', result: { changed_rows: 2, changed_fields: 3, skipped_conflicts: 0, batch_id: 'ib1' } } }))
    const t2 = textOf(d2).join('|')
    ok(/已写入：2 个仓库、3 项字段/.test(t2) && /撤销本次导入/.test(t2) && /7 天内/.test(t2), 'E17 结果页带计数与撤销按钮：' + t2.slice(0, 160))
  } catch (e) {
    fail++; console.log('  FAIL: E client.js 载入/渲染 ::', String((e && e.message) || e))
  }
}

console.log((fail ? 'FAIL' : 'PASS') + ' d8-31-import-check ' + pass + '/' + (pass + fail))
process.exit(fail ? 1 : 0)
