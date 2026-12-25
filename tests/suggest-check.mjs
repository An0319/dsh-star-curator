/**
 * D8-11-4 红队测试：lib/suggest.mjs（同事务双写、四态、服务端校验）。
 * 使用临时 SQLite 库；不联网。
 *   node tests/suggest-check.mjs            # DEV
 *   node tests/suggest-check.mjs --holdout  # HOLDOUT
 */
import { DatabaseSync } from 'node:sqlite'
import { readFileSync, rmSync, mkdtempSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { schemaSql } from './paths.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCHEMA = schemaSql()
const SUG = await import(pathToFileURL(join(HERE, '..', 'lib', 'suggest.mjs')).href)

const dev = []
const ho = []
function check(store, name, cond, detail = '') { store.push({ name, ok: !!cond, detail }) }

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'd8114-'))
  const p = join(dir, 't.db')
  const db = new DatabaseSync(p)
  db.exec(SCHEMA)
  db.prepare('INSERT INTO repo_facts(repo_id,full_name) VALUES(?,?)').run(1, 'a/one')
  db.prepare('INSERT INTO repo_facts(repo_id,full_name) VALUES(?,?)').run(2, 'b/two')
  return { db, cleanup: () => { try { db.close() } catch (_) {} try { rmSync(dir, { recursive: true, force: true }) } catch (_) {} } }
}
const auditCount = (db) => db.prepare('SELECT COUNT(*) c FROM unstar_audit').get().c
const statusOf = (db, id) => db.prepare('SELECT status FROM unstar_suggestions WHERE id=?').get(id).status

function devTest() {
  const { db, cleanup } = freshDb()
  try {
    const r = SUG.open(db, 'a/one', '已过时')
    check(dev, 'open -> proposed', r.status === 'proposed' && r.id > 0, JSON.stringify(r))
    check(dev, 'audit written on open', auditCount(db) === 1)
    // duplicate open rejected, no extra audit
    let dup = null
    try { SUG.open(db, 'a/one', 'again') } catch (e) { dup = e }
    check(dev, 'duplicate open rejected code3', dup && dup.code === 3, dup && dup.message)
    check(dev, 'dup did not add audit', auditCount(db) === 1)
    const ag = SUG.act(db, { id: r.id }, 'agree')
    check(dev, 'agree -> agreed', ag.status === 'agreed' && statusOf(db, r.id) === 'agreed')
    const po = SUG.act(db, { id: r.id }, 'postpone')
    check(dev, 'postpone -> postponed', po.status === 'postponed')
    const ke = SUG.act(db, { id: r.id }, 'keep')
    check(dev, 'keep -> kept', ke.status === 'kept')
    check(dev, 'audit count 4', auditCount(db) === 4, 'got ' + auditCount(db))
    // act on resolved
    let res = null
    try { SUG.act(db, { id: r.id }, 'agree') } catch (e) { res = e }
    check(dev, 'act on resolved rejected code4', res && res.code === 4)
    // invalid repo
    let bad = null
    try { SUG.open(db, 'bad..name', 'x') } catch (e) { bad = e }
    check(dev, 'invalid repo name rejected', bad && bad.code === 2)
    // empty reason
    let er = null
    try { SUG.open(db, 'b/two', '  ') } catch (e) { er = e }
    check(dev, 'empty reason rejected', er && er.code === 2)
    // sanitized reason
    const sx = SUG.open(db, 'b/two', '坏\u0000\u001b[31m说明' + 'x'.repeat(800))
    check(dev, 'reason sanitized/bounded', !sx.reason.includes('\u0000') && !sx.reason.includes('\u001b') && sx.reason.length <= 500, 'len ' + sx.reason.length)
    // list
    const all = SUG.list(db)
    check(dev, 'list returns 2', all.length === 2)
    // constants parity
    check(dev, 'status constants 5', SUG.STATUSES.length === 5 && SUG.OPEN_STATUSES.length === 3)
  } finally { cleanup() }
}

function hoTest() {
  const { db, cleanup } = freshDb()
  try {
    // withdraw a non-existent
    let nf = null
    try { SUG.act(db, { fullName: 'a/one' }, 'withdraw') } catch (e) { nf = e }
    check(ho, 'withdraw none -> code1', nf && nf.code === 1)
    // open -> withdraw -> reopen
    const r = SUG.open(db, 'a/one', 'r1')
    SUG.act(db, { id: r.id }, 'withdraw')
    check(ho, 'withdraw -> kept', statusOf(db, r.id) === 'kept')
    const r2 = SUG.open(db, 'a/one', 'r2')
    check(ho, 'reopen after kept ok', r2.status === 'proposed' && r2.id !== r.id)
    // unknown action rejected without write
    const before = auditCount(db)
    let ua = null
    try { SUG.act(db, { id: r2.id }, 'bogus') } catch (e) { ua = e }
    check(ho, 'unknown action code2 no write', ua && ua.code === 2 && auditCount(db) === before)
    // transaction atomicity: duplicate insert rejected leaves counts unchanged
    const c1 = db.prepare('SELECT COUNT(*) c FROM unstar_suggestions').get().c
    let dup = null
    try { SUG.open(db, 'a/one', 'again') } catch (e) { dup = e }
    check(ho, 'dup leaves row count unchanged', dup && dup.code === 3 && db.prepare('SELECT COUNT(*) c FROM unstar_suggestions').get().c === c1)
    // act by repo name on open (b not opened -> none)
    let nr = null
    try { SUG.act(db, { fullName: 'b/two' }, 'agree') } catch (e) { nr = e }
    check(ho, 'act by repo with no open -> code1', nr && nr.code === 1)
  } finally { cleanup() }
}

function report(store, title) {
  const ok = store.filter((x) => x.ok).length
  console.log(`== ${title} ${ok}/${store.length} ==`)
  for (const x of store) if (!x.ok) console.log('  FAIL:', x.name, '|', x.detail)
  return ok === store.length
}

if (process.argv.includes('--holdout')) { hoTest(); process.exit(report(ho, 'HOLDOUT') ? 0 : 1) }
devTest(); process.exit(report(dev, 'DEV') ? 0 : 1)
